import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {withoutRepositoryOverrides} from '../git/git-utils.js';
import {isFail} from '../lib/model/result-types.js';
import {initProject} from '../lib/project-setup/init-project.js';
import {BoardReaders, checkCommitMsg} from '../lib/utils/commit-ref-board.js';
import {
	cloneRepo,
	commitFile,
	globalDirFor,
	initBareRepo,
	makeTempDir,
	onMachine,
	useTempHome,
	writeProjectFile,
} from './helpers/git-repo.js';

// The hook runs this script as its own process, so the tests do too: its
// stderr and exit code are what a committer sees.
const SCRIPT = fileURLToPath(
	new URL('../scripts/check-commit-ref.ts', import.meta.url),
);
const TSX = fileURLToPath(
	new URL('../../node_modules/.bin/tsx', import.meta.url),
);

const UNREAD = /looks like a ticket ref, but no board could be read/;

useTempHome();

const user = {userId: '01HZZZZZZZZZZZZZZZZZZZZZZZ', userName: 'Jo'};

const plainRepo = async (): Promise<string> => {
	const remoteRoot = makeTempDir();
	const repoRoot = makeTempDir();

	await initBareRepo(remoteRoot);
	await cloneRepo({remoteRoot, cloneRoot: repoRoot});
	await commitFile({
		repoRoot,
		fileName: 'README.md',
		content: 'hello\n',
		message: 'initial',
	});

	return repoRoot;
};

const initialised = async () => {
	const repoRoot = await plainRepo();
	const result = await onMachine(repoRoot, () =>
		initProject({cwd: repoRoot, user}),
	);
	if (isFail(result)) throw new Error(result.message);

	return result.value;
};

// The last seven characters of a node id are its ref.
const refOf = (id: string): string => id.slice(-7);

const workspaceRef = (
	events: ReadonlyArray<{action: string; payload: unknown}>,
): string => {
	const workspace = events.find(event => event.action === 'init.workspace');
	const {id} = workspace!.payload as {id: string};

	return refOf(id);
};

const git = (repoRoot: string, ...args: string[]): string =>
	execFileSync('git', args, {
		cwd: repoRoot,
		encoding: 'utf8',
		env: withoutRepositoryOverrides(process.env),
	});

// What zz-orin hit (KDB85S6): the state branch is there, its worktree is not.
const loseWorktree = (stateBranchRoot: string): void => {
	fs.rmSync(stateBranchRoot, {recursive: true, force: true});
};

// No board anywhere: no worktree, and no state branch, local or remote.
const loseBoard = (
	repoRoot: string,
	stateBranchRoot: string,
	stateBranch: string,
): void => {
	loseWorktree(stateBranchRoot);
	git(repoRoot, 'worktree', 'prune');
	for (const ref of [
		`refs/heads/${stateBranch}`,
		`refs/remotes/origin/${stateBranch}`,
	]) {
		if (git(repoRoot, 'for-each-ref', ref).trim()) {
			git(repoRoot, 'update-ref', '-d', ref);
		}
	}
};

const runHook = (repoRoot: string, subject: string) =>
	new Promise<{code: number | null; stderr: string}>((resolve, reject) => {
		const messagePath = path.join(makeTempDir(), 'COMMIT_EDITMSG');
		fs.writeFileSync(messagePath, `${subject}\n`);

		// No GIT_* from a hook this suite may itself be running under.
		const env = Object.fromEntries(
			Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
		);
		const child = spawn(TSX, [SCRIPT, messagePath], {
			cwd: repoRoot,
			env: {...env, EPIQ_GLOBAL_DIR: globalDirFor(repoRoot)},
		});
		let stderr = '';
		child.stderr.on('data', chunk => (stderr += chunk));
		child.on('error', reject);
		child.on('close', code => resolve({code, stderr}));
	});

describe('the commit-msg ref check', () => {
	it('checks refs against the board when the worktree has events', async () => {
		const {repoRoot, defaultEvents} = await initialised();

		const good = await runHook(
			repoRoot,
			`${workspaceRef(defaultEvents)} do a thing`,
		);
		expect(good.stderr).toBe('');
		expect(good.code).toBe(0);

		const bad = await runHook(repoRoot, 'ZZZZZZZ test');
		expect(bad.stderr).toContain('Commit refused');
		expect(bad.stderr).toContain('matches no ticket');
		expect(bad.code).toBe(1);
	}, 60_000);

	it('finds the ticket in the state branch when the worktree is missing', async () => {
		const {repoRoot, stateBranchRoot, defaultEvents} = await initialised();
		loseWorktree(stateBranchRoot);

		const {code, stderr} = await runHook(
			repoRoot,
			`${workspaceRef(defaultEvents)} do a thing`,
		);

		expect(stderr).toBe('');
		expect(code).toBe(0);
	}, 60_000);

	it('refuses a ref the state branch does not have when the worktree is missing', async () => {
		const {repoRoot, stateBranchRoot} = await initialised();
		loseWorktree(stateBranchRoot);

		const {code, stderr} = await runHook(repoRoot, 'ZZZZZZZ test');

		expect(stderr).toContain('Commit refused');
		expect(stderr).toContain('matches no ticket');
		expect(code).toBe(1);
	}, 60_000);

	// Used to warn and allow (TYGJA0E); every made-up ref then passed.
	it('refuses a ref when no board can be read from the worktree or git', async () => {
		const {repoRoot, stateBranchRoot, stateBranch} = await initialised();
		loseBoard(repoRoot, stateBranchRoot, stateBranch);

		const {code, stderr} = await runHook(repoRoot, 'ZZZZZZZ test');

		expect(stderr).toMatch(UNREAD);
		expect(stderr).toContain(stateBranchRoot);
		expect(stderr).toContain(`refs/heads/${stateBranch}`);
		expect(stderr).toContain(`refs/remotes/origin/${stateBranch}`);
		expect(stderr).toContain('run `epiq`');
		expect(code).toBe(1);
	}, 60_000);

	it('refuses a ref in a project whose state branch was never fetched', async () => {
		const repoRoot = await plainRepo();
		writeProjectFile(repoRoot);

		const {code, stderr} = await runHook(repoRoot, 'ZZZZZZZ test');

		expect(stderr).toMatch(UNREAD);
		expect(code).toBe(1);
	}, 60_000);

	it('allows a subject with no ref when no board can be read', async () => {
		const {repoRoot, stateBranchRoot, stateBranch} = await initialised();
		loseBoard(repoRoot, stateBranchRoot, stateBranch);

		const {code, stderr} = await runHook(repoRoot, 'Fix the build');

		expect(stderr).toBe('');
		expect(code).toBe(0);
	}, 60_000);

	// Shorter than a ref: as likely a word as a truncated ref.
	it('allows, with a note, a short ref-shaped word when no board can be read', async () => {
		const {repoRoot, stateBranchRoot, stateBranch} = await initialised();
		loseBoard(repoRoot, stateBranchRoot, stateBranch);

		const {code, stderr} = await runHook(repoRoot, 'Add a thing');

		expect(stderr).toContain('"ADD" not checked');
		expect(code).toBe(0);
	}, 60_000);

	it('stays quiet outside an epiq project', async () => {
		const repoRoot = await plainRepo();

		const {code, stderr} = await runHook(repoRoot, 'ZZZZZZZ test');

		expect(stderr).toBe('');
		expect(code).toBe(0);
	}, 60_000);
});

describe('checkCommitMsg', () => {
	const throwing: BoardReaders = {
		fromWorktree: () => {
			throw new Error('boom');
		},
		fromGit: async () => {
			throw new Error('boom');
		},
	};

	it('refuses a ref when checking it throws', async () => {
		const verdict = await checkCommitMsg({
			subject: 'ZZZZZZZ test',
			repoRoot: '/nowhere',
			readers: throwing,
		});

		expect(verdict.code).toBe(1);
		expect(verdict.stderr).toContain('checking it failed: boom');
	});

	it('refuses a ref when only the git read throws', async () => {
		const verdict = await checkCommitMsg({
			subject: 'ZZZZZZZ test',
			repoRoot: '/nowhere',
			readers: {
				fromWorktree: () => ({where: 'w', ids: [], note: 'missing'}),
				fromGit: throwing.fromGit,
			},
		});

		expect(verdict.code).toBe(1);
		expect(verdict.stderr).toContain('checking it failed: boom');
	});

	it('allows a subject with no ref without reading any board', async () => {
		const verdict = await checkCommitMsg({
			subject: 'Fix the build',
			repoRoot: '/nowhere',
			readers: throwing,
		});

		expect(verdict).toEqual({code: 0, stderr: ''});
	});

	// The token is "ZZZZZZZ:", which is not a ref. This fork's agents write
	// `REF: subject` with refs from another project's board, which this repo's
	// board would refuse, so checking them is left to a separate decision.
	it('does not treat a ref followed by a colon as a ref', async () => {
		const verdict = await checkCommitMsg({
			subject: 'ZZZZZZZ: test',
			repoRoot: '/nowhere',
			readers: throwing,
		});

		expect(verdict).toEqual({code: 0, stderr: ''});
	});

	it('checks a ref the worktree lacks against the state branch', async () => {
		const id = '01HZZZZZZZZZZZZZZZZZABCDEFG';
		const verdict = await checkCommitMsg({
			subject: 'BCDEFG0 x',
			repoRoot: '/nowhere',
			readers: {
				fromWorktree: () => ({where: 'w', ids: [id], note: '1 nodes'}),
				fromGit: async () => [
					{where: 'g', ids: ['01HZZZZZZZZZZZZZZZZZBCDEFG0'], note: '1 nodes'},
				],
			},
		});

		expect(verdict).toEqual({code: 0, stderr: ''});
	});
});
