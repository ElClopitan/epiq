import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {stripGitHookEnv} from '../setup/git-hook-env.js';
import type {FullConfig} from '@playwright/test';
import {handoffPathFor} from './handoff.js';

const READY_TIMEOUT_MS = 120_000;
const POLL_MS = 250;
const STOP_GRACE_MS = 10_000;

// One server per worker: each seeds its own repo and writes its own handoff,
// so workers never share state and files can run side by side.
const serve = (handoffPath: string) => {
	fs.rmSync(handoffPath, {force: true});

	const child = spawn('npx', ['tsx', 'source/test/e2e-gui/serve.ts'], {
		// stdin is a pipe nobody writes to: serve.ts exits when it closes, so the
		// server goes when this process does, even if teardown never runs.
		// Inherited stderr: seeding drives a real TUI through a pty, and when
		// it fails the reason only exists in that output.
		stdio: ['pipe', 'ignore', 'inherit'],
		// Its own process group. `npx` does not pass SIGTERM on to tsx, and tsx
		// runs the server in a child of its own, so signalling `child` alone
		// leaves both of those behind, reparented to init and still holding our
		// stderr. Signalling the group reaches all of them.
		detached: process.platform !== 'win32',
		// Running from source, so the server has to look for the GUI bundle in
		// dist/gui rather than beside its own module.
		env: {
			...process.env,
			IS_LOCAL: 'true',
			EPIQ_GUI_E2E_HANDOFF: handoffPath,
			EPIQ_GUI_E2E_EXIT_ON_STDIN_CLOSE: '1',
		},
	});

	let exited: number | null = null;
	child.on('exit', code => (exited = code ?? 0));

	const signal = (name: NodeJS.Signals) => {
		try {
			if (process.platform === 'win32' || child.pid === undefined) {
				child.kill(name);
			} else {
				process.kill(-child.pid, name);
			}
		} catch {
			// The group is already gone.
		}
	};

	// Whether anything in the group is still running, not just `npx`.
	const alive = () => {
		if (process.platform === 'win32' || child.pid === undefined) {
			return exited === null;
		}

		try {
			process.kill(-child.pid, 0);
			return true;
		} catch {
			return false;
		}
	};

	return {
		ready: () => fs.existsSync(handoffPath),
		exited: () => exited,
		kill: () => signal('SIGTERM'),
		forceKill: () => signal('SIGKILL'),
		alive,
	};
};

type Server = ReturnType<typeof serve>;

// SIGTERM lets serve.ts close its servers and delete its temp repos; whatever
// is still up after the grace period is killed outright.
const stopAll = async (servers: Server[]) => {
	for (const server of servers) server.kill();

	const deadline = Date.now() + STOP_GRACE_MS;
	while (servers.some(server => server.alive()) && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, POLL_MS));
	}

	for (const server of servers) if (server.alive()) server.forceKill();
};

const globalSetup = async (config: FullConfig) => {
	// Under `git push` this runs from a hook, so git has exported GIT_DIR and
	// friends. The server seeds by driving a real TUI, which would then aim its
	// git at the developer's repository instead of its temp one.
	stripGitHookEnv();

	const servers = Array.from({length: config.workers}, (_, index) =>
		serve(handoffPathFor(index)),
	);

	const deadline = Date.now() + READY_TIMEOUT_MS;

	while (!servers.every(server => server.ready())) {
		const exited = servers.find(server => server.exited() !== null);

		if (exited) {
			await stopAll(servers);
			throw new Error(
				`GUI test server exited early with code ${exited.exited()}`,
			);
		}

		if (Date.now() > deadline) {
			await stopAll(servers);
			throw new Error('Timed out seeding the GUI test servers');
		}

		await new Promise(resolve => setTimeout(resolve, POLL_MS));
	}

	return async () => {
		await stopAll(servers);
	};
};

export default globalSetup;
