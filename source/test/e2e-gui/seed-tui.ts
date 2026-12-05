import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execSync} from 'node:child_process';
import pty from 'node-pty';

// A minimal pty driver: the vitest helper's @xterm/headless import only resolves under vitest.

const ANSI = /\x1B\[[0-9;?]*[ -/]*[@-~]|\x1B[@-Z\\-_]/g;

export type SeedTui = {
	cwd: string;
	input: (value: string) => void;
	waitFor: (text: string, timeoutMs?: number) => Promise<void>;
	// Drops everything seen so far, so a `waitFor` after it can only be
	// satisfied by a frame drawn from here on.
	forget: () => void;
	destroy: () => void;
};

// What every seed so far has left behind, so a process that stops at any
// point, even mid-seed, can remove it.
const leftovers: Array<() => void> = [];

const rmWithRetry = (p: string, opts: {recursive: boolean; force: boolean}) => {
	let attempt = 0;
	while (true) {
		try {
			fs.rmSync(p, opts);
			return;
		} catch (e) {
			attempt++;
			if (attempt >= 3) throw e;
		}
	}
};

// Stops any seed TUI still running and removes the temp dirs seeds made.
export const removeSeedDirs = () => {
	for (const remove of leftovers.splice(0)) remove();
};

export const startSeedTui = (): SeedTui => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'epiq-gui-e2e-'));
	leftovers.push(() => {
		try {
			rmWithRetry(cwd, {recursive: true, force: true});
		} catch {
			/* ENOTEMPTY etc */
		}
	});
	// Outside the repo, or the global dir itself becomes an uncommitted change
	// and `:init` refuses. HOME is left alone: git still needs ~/.gitconfig.
	const globalDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'epiq-gui-e2e-global-'),
	);
	leftovers.push(() => {
		try {
			rmWithRetry(globalDir, {recursive: true, force: true});
		} catch {
			/* ENOTEMPTY etc */
		}
	});
	const cliPath = path.resolve(process.cwd(), 'dist/index.js');

	// The in-process GUI server reads this too, so it must be on our own env.
	process.env['EPIQ_GLOBAL_DIR'] = globalDir;

	let output = '';

	// Ink renders only the final frame under CI, so the CI variables are stripped.
	const env = {...process.env};
	delete env['CI'];
	delete env['GITHUB_ACTIONS'];

	const child = pty.spawn(process.execPath, [cliPath], {
		name: 'xterm-color',
		cols: 200,
		rows: 50,
		cwd,
		env: {
			...env,
			EPIQ_GLOBAL_DIR: globalDir,
			TERM: 'xterm-256color',
		} as Record<string, string>,
	});

	child.onData(data => {
		output += data.replace(ANSI, '');
	});

	const destroy = () => {
		try {
			child.write('\x03');
			child.kill();
		} catch {
			// already gone
		}
	};

	// First, so the TUI stops writing into its dirs before they go.
	leftovers.unshift(destroy);

	return {
		cwd,
		input: value => child.write(value),
		waitFor: async (text, timeoutMs = 30_000) => {
			const deadline = Date.now() + timeoutMs;

			while (!output.includes(text)) {
				if (Date.now() > deadline) {
					throw new Error(
						`Timed out waiting for ${JSON.stringify(text)}.\n` +
							`Last 1200 chars:\n${output.slice(-1200)}`,
					);
				}

				await new Promise(resolve => setTimeout(resolve, 50));
			}
		},
		forget: () => {
			output = '';
		},
		destroy,
	};
};

const seed = async (tui: SeedTui): Promise<void> => {
	// ENTER is a separate write after the prompt asks for it, or it is dropped.
	const pause = () => new Promise(resolve => setTimeout(resolve, 200));

	/**
	 * Clears the prefilled command line, then types a command. Backspace, not
	 * escape: a lone escape merges with the next key into an alt keypress.
	 */
	const command = async (value: string) => {
		tui.input('\x7f'.repeat(60));
		await pause();
		tui.input(value);
		await tui.waitFor('<ENTER> to confirm');
		tui.input('\r');
	};

	await tui.waitFor('the name others see on the board');
	// The slash is deliberate: file names cannot hold one, so a name read off a file differs.
	await command(':config username claude/tester');

	await tui.waitFor('Auto sync keeps the board current');
	// Off: an autosync tick mid-test would change state no assertion asked for.
	await command(':config autoSync off');

	await tui.waitFor('This folder is not an epiq project yet.');

	execSync('git init', {cwd: tui.cwd, stdio: 'ignore'});
	await tui.waitFor('This folder is not an epiq project yet.');

	// ENTER must arrive as its own write, or it is handled before the command
	// is committed and the confirm is dropped.
	await command(':init');

	// Declined: a claimed address would change every test's commit track.
	await tui.waitFor('Claim the git addresses');
	await command(':config emails none');

	await tui.waitFor('Default');

	// A second board, so the switcher has somewhere to switch to.
	await command(':new board QA');
	// The typed command already shows "QA", so forget the buffer before waiting.
	tui.forget();
	await tui.waitFor('QA');
};

// The seeded repo; its dirs stay until `removeSeedDirs`. A seed that throws
// removes them first, since its caller never learns where they are.
export const seedProject = async (): Promise<string> => {
	const tui = startSeedTui();

	try {
		await seed(tui);
	} catch (error) {
		removeSeedDirs();
		throw error;
	}

	tui.destroy();

	return tui.cwd;
};
