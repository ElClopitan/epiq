import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {z} from 'zod';
import {
	ACTOR_ID_ENV,
	ACTOR_NAME_ENV,
	isValidUserName,
	runAsActor,
} from '../lib/config/actor-env.js';
import {failed, isFail, Result, succeeded} from '../lib/model/result-types.js';
import {getGlobalConfigDir} from '../lib/storage/global-config-dir.js';
import {createMcpServer} from './server.js';

export const MCP_HTTP_PATH = '/mcp';
export const TOKENS_FILE_NAME = 'mcp-tokens.json';

// Long enough that guessing one over the network is hopeless:
// `openssl rand -hex 32` gives 64.
const MIN_TOKEN_LENGTH = 32;

// The largest tool input is a description of 20k characters; a body past
// this is not a tool call.
const MAX_BODY_BYTES = 1024 * 1024;

const TokensFileSchema = z.object({
	tokens: z.record(z.string(), z.string()),
});

export const getDefaultTokensPath = (): string =>
	path.join(getGlobalConfigDir(), TOKENS_FILE_NAME);

const digestOf = (token: string): string =>
	crypto.createHash('sha256').update(token).digest('hex');

// Keyed by digest, so looking a token up compares no secret byte by byte.
type TokenNames = Map<string, string>;

export const readTokensFile = (tokensPath: string): Result<TokenNames> => {
	let raw: string;
	let mode: number;

	try {
		mode = fs.statSync(tokensPath).mode;
		raw = fs.readFileSync(tokensPath, 'utf8');
	} catch {
		return failed(
			`Unable to read the token file ${tokensPath}. Create it as {"tokens": {"<token>": "<name>"}}, readable by you alone.`,
		);
	}

	// Whoever reads the file can write as anyone in it. Windows has no such bits.
	if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
		return failed(
			`The token file ${tokensPath} is readable by others; run chmod 600 on it`,
		);
	}

	let json: unknown;

	try {
		json = JSON.parse(raw);
	} catch {
		return failed(`The token file ${tokensPath} is not JSON`);
	}

	const parsed = TokensFileSchema.safeParse(json);

	if (!parsed.success) {
		return failed(
			`The token file ${tokensPath} must be {"tokens": {"<token>": "<name>"}}`,
		);
	}

	const names: TokenNames = new Map();

	// Never the token itself in a message: it may end up in a log.
	for (const [token, name] of Object.entries(parsed.data.tokens)) {
		if (token.length < MIN_TOKEN_LENGTH || /\s/.test(token)) {
			return failed(
				`The token for ${name} in ${tokensPath} must be at least ${MIN_TOKEN_LENGTH} characters without spaces`,
			);
		}

		if (!isValidUserName(name)) {
			return failed(`A token in ${tokensPath} has an invalid name`);
		}

		names.set(digestOf(token), name.trim());
	}

	if (names.size === 0) {
		return failed(`The token file ${tokensPath} has no tokens`);
	}

	return succeeded('Read tokens', names);
};

const bearerTokenOf = (request: http.IncomingMessage): string | null => {
	const match = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '');
	return match?.[1] ?? null;
};

const rejectWith = (
	response: http.ServerResponse,
	status: number,
	message: string,
	headers: http.OutgoingHttpHeaders = {},
) => {
	// The request body may be unread: without this the socket would be kept
	// alive with the rest of it still to come.
	response.writeHead(status, {
		'content-type': 'application/json',
		connection: 'close',
		...headers,
	});
	response.end(
		JSON.stringify({jsonrpc: '2.0', error: {code: -32000, message}, id: null}),
	);
};

const readJsonBody = async (
	request: http.IncomingMessage,
): Promise<Result<unknown>> => {
	const chunks: Buffer[] = [];
	let size = 0;

	for await (const chunk of request) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY_BYTES) return failed('Request body too large');
		chunks.push(chunk as Buffer);
	}

	try {
		return succeeded('Read body', JSON.parse(Buffer.concat(chunks).toString()));
	} catch {
		return failed('Request body is not JSON');
	}
};

/**
 * Stateless: every POST gets a server and transport of its own, so there is
 * no session for a restart, a sleeping client or a dropped connection to
 * leave behind, and nothing one client does can wedge another.
 */
const serveMcpRequest = async (
	request: http.IncomingMessage,
	response: http.ServerResponse,
	body: unknown,
) => {
	const server = createMcpServer();
	const transport = new StreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		// One JSON reply per call: no tool streams, and no stream is left open
		// towards a client that went to sleep.
		enableJsonResponse: true,
	});

	response.on('close', () => {
		void transport.close();
		void server.close();
	});

	await server.connect(transport);
	await transport.handleRequest(request, response, body);
};

export type McpHttpServer = {
	port: number;
	close: () => Promise<void>;
};

export const startMcpHttpServer = async (options: {
	port: number;
	host: string;
	tokensPath?: string;
}): Promise<Result<McpHttpServer>> => {
	// A process-wide name would be a second answer to who is writing.
	for (const variable of [ACTOR_NAME_ENV, ACTOR_ID_ENV]) {
		if ((process.env[variable] ?? '').trim()) {
			return failed(
				`${variable} is set, but with --http each client's token names it; unset it`,
			);
		}
	}

	const tokensPath = options.tokensPath ?? getDefaultTokensPath();
	const initial = readTokensFile(tokensPath);
	if (isFail(initial)) return failed(initial.message);

	let names = initial.value;
	let readAt = fs.statSync(tokensPath).mtimeMs;

	// A token added or revoked takes effect without a restart. A file that no
	// longer reads keeps the last good set rather than locking everyone out.
	const currentNames = (): TokenNames => {
		let mtimeMs: number;

		try {
			mtimeMs = fs.statSync(tokensPath).mtimeMs;
		} catch {
			return names;
		}

		if (mtimeMs === readAt) return names;
		readAt = mtimeMs;

		const reread = readTokensFile(tokensPath);

		if (isFail(reread)) {
			console.error(`epiq-mcp: keeping the old tokens. ${reread.message}`);
			return names;
		}

		names = reread.value;
		return names;
	};

	const handle = async (
		request: http.IncomingMessage,
		response: http.ServerResponse,
	) => {
		// Before anything else, so an unauthenticated caller learns nothing.
		const token = bearerTokenOf(request);
		const name = token ? currentNames().get(digestOf(token)) : undefined;

		if (name === undefined) {
			return rejectWith(response, 401, 'Missing or unknown bearer token', {
				'www-authenticate': 'Bearer',
			});
		}

		const {pathname} = new URL(request.url ?? '/', 'http://localhost');

		if (pathname !== MCP_HTTP_PATH) {
			return rejectWith(response, 404, `Not found; MCP is at ${MCP_HTTP_PATH}`);
		}

		// No sessions, so nothing to stream (GET) or end (DELETE).
		if (request.method !== 'POST') {
			return rejectWith(response, 405, 'Method not allowed', {allow: 'POST'});
		}

		const body = await readJsonBody(request);
		if (isFail(body)) return rejectWith(response, 400, body.message);

		await runAsActor(name, () =>
			serveMcpRequest(request, response, body.value),
		);
	};

	const server = http.createServer((request, response) => {
		handle(request, response).catch((error: unknown) => {
			console.error('epiq-mcp: request failed', error);

			if (response.headersSent) response.end();
			else rejectWith(response, 500, 'Internal server error');
		});
	});

	const listening = await new Promise<Result<null>>(resolve => {
		server.once('error', error =>
			resolve(
				failed(
					`Unable to listen on ${options.host}:${options.port}: ${error.message}`,
				),
			),
		);
		server.listen(options.port, options.host, () =>
			resolve(succeeded('Listening', null)),
		);
	});

	if (isFail(listening)) return failed(listening.message);

	return succeeded('Serving MCP over HTTP', {
		port: (server.address() as AddressInfo).port,
		close: () =>
			new Promise<void>(resolve => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	});
};
