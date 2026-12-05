import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {isFail} from '../lib/model/result-types.js';
import {initProject} from '../lib/project-setup/init-project.js';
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

const WARNING = /^commit-msg: no board events found at .+; ref check skipped$/m;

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
	// What zz-orin hit: the state branch is there, its worktree is not, so the
	// board reads as empty and every ref used to pass without a word.
	it('warns, and still allows the commit, when the state branch has no readable events', async () => {
		const {repoRoot, stateBranchRoot} = await initialised();
		fs.rmSync(stateBranchRoot, {recursive: true, force: true});

		const {code, stderr} = await runHook(repoRoot, 'ZZZZZZZ test');

		expect(stderr).toMatch(WARNING);
		expect(stderr).toContain(stateBranchRoot);
		expect(stderr).not.toContain('Commit refused');
		expect(code).toBe(0);
	}, 60_000);

	it('checks refs against the board without a warning when it has events', async () => {
		const {repoRoot, defaultEvents} = await initialised();
		const workspace = defaultEvents.find(
			event => event.action === 'init.workspace',
		);
		const {id} = workspace!.payload as {id: string};

		const good = await runHook(repoRoot, `${refOf(id)} do a thing`);
		expect(good.stderr).not.toMatch(WARNING);
		expect(good.code).toBe(0);

		const bad = await runHook(repoRoot, 'ZZZZZZZ test');
		expect(bad.stderr).not.toMatch(WARNING);
		expect(bad.stderr).toContain('Commit refused');
		expect(bad.stderr).toContain('matches no ticket');
		expect(bad.code).toBe(1);
	}, 60_000);

	// No board to have lost: nothing to warn about.
	it('stays quiet when the project has no state branch', async () => {
		const repoRoot = await plainRepo();
		writeProjectFile(repoRoot);

		const {code, stderr} = await runHook(repoRoot, 'ZZZZZZZ test');

		expect(stderr).toBe('');
		expect(code).toBe(0);
	}, 60_000);

	it('stays quiet outside an epiq project', async () => {
		const repoRoot = await plainRepo();

		const {code, stderr} = await runHook(repoRoot, 'ZZZZZZZ test');

		expect(stderr).toBe('');
		expect(code).toBe(0);
	}, 60_000);
});
