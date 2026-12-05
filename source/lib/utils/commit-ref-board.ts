import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {getStateBranch, ORIGIN} from '../../git/git-constants.js';
import {getStateBranchRoot} from '../../git/git-storage.js';
import {execGitAllowFail, readGitBlobsBatch} from '../../git/git-utils.js';
import {loadMergedEvents} from '../board/board-log.js';
import {isFail} from '../model/result-types.js';
import {getEventsDirPath} from '../storage/paths.js';
import {checkCommitRef, refToken} from './commit-ref.js';
import {NODE_REF_LENGTH} from './node-ref.js';

/**
 * The `commit-msg` ref check, short of reading the message file: where the
 * board's node ids come from, and what to say when none can be read.
 *
 * Fails closed: a subject that starts with a full ref-shaped token is refused
 * unless a board says the ticket exists. The board is read from the state
 * worktree, then straight from the state branch in git, so a missing worktree
 * does not switch the check off.
 */

// Every action that introduces a node. A ref names a node, so these are the
// only payloads whose `id` can be behind one.
const NODE_ACTIONS = new Set([
	'init.workspace',
	'add.workspace',
	'add.board',
	'add.swimlane',
	'add.issue',
	'add.field',
]);

/** One place the board was looked for, and what was found there. */
export type BoardSource = {where: string; ids: string[]; note: string};

export type BoardReaders = {
	/** The checked-out state worktree. */
	fromWorktree: (repoRoot: string) => BoardSource;
	/** The state branch's refs, local first, read without a checkout. */
	fromGit: (repoRoot: string) => Promise<BoardSource[]>;
};

export type CommitMsgVerdict = {code: 0 | 1; stderr: string};

const idsOf = (events: Array<{action: string; payload: unknown}>): string[] =>
	events.flatMap(event => {
		if (!NODE_ACTIONS.has(event.action)) return [];

		// Every action in NODE_ACTIONS carries an `id`, but the payload union
		// spans actions that do not, so the narrowing has to happen here.
		const {id} = event.payload as {id?: unknown};

		return typeof id === 'string' ? [id] : [];
	});

const readEvents = (root: string): {ids: string[]; note: string} => {
	const events = loadMergedEvents(root);
	if (isFail(events)) return {ids: [], note: `unreadable: ${events.message}`};

	const ids = idsOf(events.value);

	return {ids, note: ids.length > 0 ? `${ids.length} nodes` : 'no events'};
};

export const readWorktreeBoard = (repoRoot: string): BoardSource => {
	const root = getStateBranchRoot({repoRoot});
	if (isFail(root)) {
		return {
			where: 'state worktree',
			ids: [],
			note: `unresolvable: ${root.message}`,
		};
	}

	const where = `state worktree ${root.value}`;
	if (!fs.existsSync(root.value)) return {where, ids: [], note: 'missing'};

	return {where, ...readEvents(root.value)};
};

// `.epiq/events`, as git names it inside the state branch's tree.
const EVENTS_TREE_PATH = path
	.relative('/', getEventsDirPath('/'))
	.split(path.sep)
	.join('/');

// One ref's event logs, copied into a temp dir that is always removed, and
// read with the same loader as a worktree. Local objects only: a commit hook
// must not wait on the network.
const readRefBoard = async (
	repoRoot: string,
	ref: string,
): Promise<BoardSource> => {
	const where = ref;

	const listed = await execGitAllowFail({
		cwd: repoRoot,
		args: ['ls-tree', '-r', '-z', '--full-tree', ref, '--', EVENTS_TREE_PATH],
	});
	if (listed.exitCode !== 0) return {where, ids: [], note: 'missing'};

	// `<mode> <type> <hash>\t<path>`, NUL-separated.
	const blobs = listed.stdout.split('\0').flatMap(line => {
		const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);

		return match ? [{hash: match[1]!, file: match[2]!}] : [];
	});
	if (blobs.length === 0) return {where, ids: [], note: 'no events'};

	const contents = await readGitBlobsBatch(
		blobs.map(blob => blob.hash),
		repoRoot,
	);
	if (isFail(contents)) {
		return {where, ids: [], note: `unreadable: ${contents.message}`};
	}

	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epiq-commit-ref-'));
	try {
		for (const {hash, file} of blobs) {
			// A tree path is relative and never climbs, but this writes to disk.
			const target = path.resolve(tmp, file);
			if (!target.startsWith(tmp + path.sep)) continue;

			fs.mkdirSync(path.dirname(target), {recursive: true});
			fs.writeFileSync(target, contents.value.get(hash) ?? '');
		}

		return {where, ...readEvents(tmp)};
	} finally {
		fs.rmSync(tmp, {recursive: true, force: true});
	}
};

export const readGitBoards = async (
	repoRoot: string,
): Promise<BoardSource[]> => {
	const stateBranch = getStateBranch(repoRoot);
	if (isFail(stateBranch)) {
		return [
			{
				where: 'state branch',
				ids: [],
				note: `unresolvable: ${stateBranch.message}`,
			},
		];
	}

	const refs = [
		`refs/heads/${stateBranch.value}`,
		`refs/remotes/${ORIGIN}/${stateBranch.value}`,
	];
	const sources: BoardSource[] = [];
	for (const ref of refs) {
		const source = await readRefBoard(repoRoot, ref);
		sources.push(source);
		// The local branch is what the worktree would hold; the remote one only
		// stands in for it.
		if (source.ids.length > 0) break;
	}

	return sources;
};

export const defaultReaders: BoardReaders = {
	fromWorktree: readWorktreeBoard,
	fromGit: readGitBoards,
};

const refused = (reason: string): CommitMsgVerdict => ({
	code: 1,
	stderr: `\nCommit refused: ${reason}\n\nCommit without a ref, or fix it. --no-verify skips this check.\n\n`,
});

/** The refusal when checking a subject that starts with `token` threw. */
export const refusedOnError = (
	token: string,
	error: unknown,
): CommitMsgVerdict => {
	const message = error instanceof Error ? error.message : String(error);

	return refused(
		`"${token}" looks like a ticket ref, but checking it failed: ${message}`,
	);
};

const describeTried = (sources: BoardSource[]): string =>
	sources.map(source => `  - ${source.where}: ${source.note}`).join('\n');

const unreadBoard = (
	token: string,
	repoRoot: string,
	sources: BoardSource[],
): CommitMsgVerdict =>
	refused(
		`"${token}" looks like a ticket ref, but no board could be read to check it.\n\n` +
			`Looked in:\n${describeTried(sources)}\n\n` +
			`Restore the state worktree: run \`epiq\` in ${repoRoot} (or any epiq ` +
			`MCP tool on this project); loading the project re-creates it. If the ` +
			`state branch is missing too, \`git fetch ${ORIGIN}\` first.`,
	);

/**
 * The verdict on one subject. Never throws: an error while checking a subject
 * that starts with a ref refuses the commit, and one on any other subject
 * allows it.
 */
export const checkCommitMsg = async ({
	subject,
	repoRoot,
	readers = defaultReaders,
}: {
	subject: string;
	/** The epiq project root, or null outside a project. */
	repoRoot: string | null;
	readers?: BoardReaders;
}): Promise<CommitMsgVerdict> => {
	const token = refToken(subject);

	// No ref, nothing to look up: no board access at all.
	if (token === null) return {code: 0, stderr: ''};

	// Not an epiq project: there is no board a ref could name.
	if (repoRoot === null) return {code: 0, stderr: ''};

	try {
		const sources: BoardSource[] = [];

		const worktree = readers.fromWorktree(repoRoot);
		sources.push(worktree);

		let ids = worktree.ids;

		// A refusal from the worktree is checked against git too: the worktree
		// may be behind the branch.
		const fromWorktree = ids.length > 0 ? checkCommitRef(subject, ids) : null;
		if (fromWorktree?.ok) return {code: 0, stderr: ''};

		const fromGit = await readers.fromGit(repoRoot);
		sources.push(...fromGit);
		ids = [...ids, ...fromGit.flatMap(source => source.ids)];

		if (ids.length === 0) {
			// Only a full ref is evidence enough to block on: a shorter token is
			// as likely a word as a truncated ref.
			if (token.length !== NODE_REF_LENGTH) {
				return {
					code: 0,
					stderr: `commit-msg: no board could be read; "${token}" not checked\n`,
				};
			}

			return unreadBoard(token, repoRoot, sources);
		}

		const verdict = checkCommitRef(subject, ids);
		if (verdict.ok) return {code: 0, stderr: ''};

		return refused(
			`the subject starts with a broken ticket ref.\n\n${verdict.reason}`,
		);
	} catch (error) {
		return refusedOnError(token, error);
	}
};
