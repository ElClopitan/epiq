import fs from 'node:fs';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {ACTOR_NAME_ENV} from '../../lib/config/actor-env.js';
import {isFail} from '../../lib/model/result-types.js';
import {initProjectTool} from '../epiq-init.js';
import {McpHttpServer, startMcpHttpServer} from '../http-server.js';
import {
	cloneRepo,
	commitFile,
	initBareRepo,
	makeTempDir,
	useTempHome,
} from '../../test/helpers/git-repo.js';

useTempHome();

const TESS_TOKEN = 'tess-'.padEnd(40, 't');
const QUINN_TOKEN = 'quinn-'.padEnd(40, 'q');

let originalGlobalDir: string | undefined;
let repoRoot: string;
let server: McpHttpServer;
let url: URL;
const clients: Client[] = [];

beforeEach(async () => {
	originalGlobalDir = process.env['EPIQ_GLOBAL_DIR'];
	process.env['EPIQ_GLOBAL_DIR'] = makeTempDir();
	delete process.env[ACTOR_NAME_ENV];

	const remoteRoot = makeTempDir();
	repoRoot = makeTempDir();
	await initBareRepo(remoteRoot);
	await cloneRepo({remoteRoot, cloneRoot: repoRoot});
	await commitFile({
		repoRoot,
		fileName: 'README.md',
		content: 'hello\n',
		message: 'initial',
	});

	// The machine's own user, whom no token names.
	const board = await initProjectTool({
		repoRoot,
		userName: 'Jo',
		autoSync: false,
	});
	if (isFail(board)) throw new Error(board.message);

	const tokensPath = path.join(makeTempDir(), 'mcp-tokens.json');
	fs.writeFileSync(
		tokensPath,
		JSON.stringify({
			tokens: {[TESS_TOKEN]: 'claude/tess', [QUINN_TOKEN]: 'claude/quinn'},
		}),
		{mode: 0o600},
	);

	const started = await startMcpHttpServer({
		port: 0,
		host: '127.0.0.1',
		tokensPath,
	});
	if (isFail(started)) throw new Error(started.message);

	server = started.value;
	url = new URL(`http://127.0.0.1:${server.port}/mcp`);
});

afterEach(async () => {
	await Promise.all(clients.splice(0).map(client => client.close()));
	await server.close();
	process.env['EPIQ_GLOBAL_DIR'] = originalGlobalDir;
});

const connect = async (token?: string) => {
	const client = new Client({name: 'http-server-test', version: '0.0.0'});
	clients.push(client);

	await client.connect(
		new StreamableHTTPClientTransport(url, {
			requestInit: token ? {headers: {Authorization: `Bearer ${token}`}} : {},
		}),
	);

	return client;
};

const call = async (
	client: Client,
	name: string,
	args: Record<string, unknown>,
) => {
	const result = await client.callTool({
		name,
		arguments: {repoRoot, ...args},
	});
	const [content] = result.content as {text: string}[];
	const body = JSON.parse(content?.text ?? '{}');
	if (result.isError) throw new Error(`${name}: ${body.message}`);

	return body.value;
};

describe('epiq-mcp over HTTP', () => {
	it('serves each client under the name of its token', async () => {
		const tess = await connect(TESS_TOKEN);
		const quinn = await connect(QUINN_TOKEN);

		const boards = await call(tess, 'epiq_board_list', {});
		expect(boards.map((board: {title: string}) => board.title)).toContain(
			'Default',
		);

		const [lane] = await call(tess, 'epiq_swimlane_list', {});
		const issue = await call(tess, 'epiq_issue_create', {
			title: 'Over HTTP',
			parentId: lane.id,
		});

		// At once: the name follows the request, not whoever wrote last.
		await Promise.all([
			call(tess, 'epiq_issue_comment_add', {issueId: issue.id, body: 'tess'}),
			call(quinn, 'epiq_issue_comment_add', {issueId: issue.id, body: 'quinn'}),
		]);

		const read = await call(quinn, 'epiq_issue_get', {idOrRef: issue.id});
		const authors = Object.fromEntries(
			read.comments.map((comment: {body: string; author: string}) => [
				comment.body,
				comment.author,
			]),
		);

		expect(authors).toEqual({tess: 'claude/tess', quinn: 'claude/quinn'});
		// A token's name is the last word: no client renames itself.
		await expect(
			call(quinn, 'epiq_actor_assume', {name: 'claude/tess'}),
		).rejects.toThrow('claude/quinn');
	});

	it('answers 401 without a token or with an unknown one, serving nothing', async () => {
		const initialize = {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
			},
			body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'}),
		};

		const none = await fetch(url, initialize);
		expect(none.status).toBe(401);
		expect(await none.text()).not.toContain('epiq_');

		const wrong = await fetch(url, {
			...initialize,
			headers: {
				...initialize.headers,
				authorization: `Bearer ${'x'.repeat(40)}`,
			},
		});
		expect(wrong.status).toBe(401);

		await expect(connect()).rejects.toThrow();
		await expect(connect('x'.repeat(40))).rejects.toThrow();

		// The same request with a token, so the 401s above are the token's doing.
		const known = await fetch(url, {
			...initialize,
			headers: {...initialize.headers, authorization: `Bearer ${TESS_TOKEN}`},
		});
		expect(known.status).toBe(200);
		expect(await known.text()).toContain('epiq_issue_get');
	});
});
