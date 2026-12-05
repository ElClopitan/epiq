import {type ChildProcess, spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {makeTempDir} from './helpers/git-repo.js';

// The gate entry points run for real, with npm and npx stubbed on PATH: each
// stub logs when it starts and ends, then sleeps. Two runs overlap exactly when
// one run's stubs start before the other's have all ended. Nothing here needs
// the lock helper's internals, so the same file shows the overlap on scripts
// that have no lock.
const SCRIPTS = fileURLToPath(new URL('../scripts/', import.meta.url));
const FULL = path.join(SCRIPTS, 'pre-push.sh');
const FAST = path.join(SCRIPTS, 'pre-push-fast.sh');

// lint, typecheck, unit; build:npm, containers, playwright install and test.
const STEPS = 7;

const hasFlock = spawnSync('sh', ['-c', 'command -v flock']).status === 0;

// $GATE_NESTED makes `npm test` start a whole gate inside this one.
const STUB = `#!/bin/sh
echo "start $(date +%s.%N) $(basename "$0") $*" >>"$GATE_TRACE"
if [ "$1" = test ] && [ -n "\${GATE_NESTED:-}" ]; then
	GATE_NESTED= GATE_TRACE="$GATE_TRACE.nested" sh "$GATE_NESTED" >"$GATE_TRACE.nested.out" 2>&1
	echo $? >"$GATE_TRACE.nested.rc"
fi
sleep "\${GATE_SLEEP:-1}"
echo "end $(date +%s.%N)" >>"$GATE_TRACE"
`;

type Run = {
	child: ChildProcess;
	trace: string;
	done: Promise<{code: number | null; stderr: string}>;
	stderr: () => string;
};

const sandbox = () => {
	const dir = makeTempDir();
	const bin = path.join(dir, 'bin');
	fs.mkdirSync(bin);
	for (const name of ['npm', 'npx']) {
		fs.writeFileSync(path.join(bin, name), STUB, {mode: 0o755});
	}

	const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${bin}:${process.env['PATH'] ?? ''}`,
			EPIQ_GATE_LOCK: path.join(dir, 'gate.lock'),
			...extra,
		};
		// This file runs inside the real gate, whose lock must not leak in.
		if (!('EPIQ_GATE_LOCK_HELD' in extra)) {
			delete env['EPIQ_GATE_LOCK_HELD'];
		}
		if (!('EPIQ_GATE_LOCK_TIMEOUT' in extra)) {
			delete env['EPIQ_GATE_LOCK_TIMEOUT'];
		}

		return env;
	};

	const run = (
		name: string,
		script: string,
		extra: Record<string, string> = {},
	): Run => {
		const trace = path.join(dir, `${name}.trace`);
		fs.writeFileSync(trace, '');
		// Its own process group, so a test can clean up whatever it orphans.
		const child = spawn('sh', [script], {
			cwd: dir,
			detached: true,
			env: env({GATE_TRACE: trace, ...extra}),
			stdio: ['ignore', 'ignore', 'pipe'],
		});
		let stderr = '';
		child.stderr!.on('data', (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const done = new Promise<{code: number | null; stderr: string}>(resolve => {
			child.on('close', code => {
				resolve({code, stderr});
			});
		});

		return {child, trace, done, stderr: () => stderr};
	};

	return {dir, bin, env, run};
};

const times = (trace: string, kind: 'start' | 'end'): number[] =>
	fs
		.readFileSync(trace, 'utf8')
		.split('\n')
		.filter(line => line.startsWith(`${kind} `))
		.map(line => Number(line.split(' ')[1]));

const until = async (what: string, test: () => boolean, ms = 10_000) => {
	const deadline = Date.now() + ms;
	while (!test()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
		await new Promise(resolve => setTimeout(resolve, 50));
	}
};

const killGroup = (run: Run) => {
	try {
		process.kill(-run.child.pid!, 'SIGKILL');
	} catch {
		// Already gone.
	}
};

describe.skipIf(!hasFlock)('gate lock', () => {
	it('makes a second gate run wait until the first has finished', async () => {
		const {run} = sandbox();
		const first = run('first', FULL);
		await until(
			'the first run to start',
			() => times(first.trace, 'start').length > 0,
		);
		const second = run('second', FULL);

		const [a, b] = await Promise.all([first.done, second.done]);

		expect(a.code).toBe(0);
		expect(b.code).toBe(0);
		expect(times(first.trace, 'end')).toHaveLength(STEPS);
		expect(times(second.trace, 'start')).toHaveLength(STEPS);
		// Every step of the first run ends before any step of the second starts.
		const firstEnded = Math.max(...times(first.trace, 'end'));
		const secondStarted = Math.min(...times(second.trace, 'start'));
		expect(secondStarted).toBeGreaterThanOrEqual(firstEnded);
		expect(b.stderr).toMatch(
			/^gate: waiting for another gate run \(pid \d+, started \d\d:\d\d, .+\)$/m,
		);
		expect(b.stderr).toMatch(/^gate: waited \d+s for the other gate run$/m);
	});

	it('lets the waiting run go when the holder is killed with -9', async () => {
		const {run} = sandbox();
		const holder = run('holder', FULL, {GATE_SLEEP: '30'});
		try {
			await until(
				'the holder to start',
				() => times(holder.trace, 'start').length > 0,
			);
			const waiter = run('waiter', FULL, {GATE_SLEEP: '0'});
			await until('the waiter to wait', () =>
				waiter.stderr().includes('gate: waiting for another gate run'),
			);
			expect(times(waiter.trace, 'start')).toHaveLength(0);

			// Only the gate's shell: its steps live on as orphans, still sleeping,
			// and must not keep the lock.
			const killedAt = Date.now();
			process.kill(holder.child.pid!, 'SIGKILL');
			const result = await waiter.done;

			expect(result.code).toBe(0);
			expect(times(waiter.trace, 'start')).toHaveLength(STEPS);
			expect(Date.now() - killedAt).toBeLessThan(10_000);
			// The holder's steps never finished.
			expect(times(holder.trace, 'end')).toHaveLength(0);
		} finally {
			killGroup(holder);
		}
	});

	it('fails, without running, after EPIQ_GATE_LOCK_TIMEOUT', async () => {
		const {run} = sandbox();
		const holder = run('holder', FULL, {GATE_SLEEP: '30'});
		try {
			await until(
				'the holder to start',
				() => times(holder.trace, 'start').length > 0,
			);
			// The fast gate takes the same lock as the full one.
			const late = run('late', FAST, {EPIQ_GATE_LOCK_TIMEOUT: '1'});
			const result = await late.done;

			expect(result.code).not.toBe(0);
			expect(result.stderr).toMatch(
				/^gate: gave up after 1s waiting for another gate run .*not running unlocked/m,
			);
			expect(times(late.trace, 'start')).toHaveLength(0);
		} finally {
			killGroup(holder);
		}
	});

	it('takes the lock when EPIQ_GATE_LOCK_HELD names a live pid that is not the holder', async () => {
		const {run} = sandbox();
		const holder = run('holder', FULL, {GATE_SLEEP: '30'});
		try {
			await until(
				'the holder to start',
				() => times(holder.trace, 'start').length > 0,
			);
			// This test's own pid: alive, but not the gate shell the lock names.
			const foreign = run('foreign', FAST, {
				EPIQ_GATE_LOCK_HELD: String(process.pid),
				EPIQ_GATE_LOCK_TIMEOUT: '1',
			});
			const result = await foreign.done;

			expect(result.code).not.toBe(0);
			expect(result.stderr).toMatch(
				/^gate: gave up after 1s waiting for another gate run .*not running unlocked/m,
			);
			expect(times(foreign.trace, 'start')).toHaveLength(0);
		} finally {
			killGroup(holder);
		}
	});

	it('does not deadlock when a gate starts inside a gate', async () => {
		const {run} = sandbox();
		const outer = run('outer', FULL, {
			GATE_NESTED: FULL,
			GATE_SLEEP: '0',
			EPIQ_GATE_LOCK_TIMEOUT: '5',
		});
		const result = await outer.done;

		expect(result.code).toBe(0);
		expect(fs.readFileSync(`${outer.trace}.nested.rc`, 'utf8').trim()).toBe(
			'0',
		);
		expect(times(`${outer.trace}.nested`, 'start')).toHaveLength(STEPS);
		expect(fs.readFileSync(`${outer.trace}.nested.out`, 'utf8')).not.toContain(
			'gate: waiting',
		);
	});

	it('warns and runs unlocked without flock', async () => {
		const {dir, run} = sandbox();
		// A PATH with the tools the gate and the stubs use, but no flock.
		const tools = path.join(dir, 'tools');
		fs.mkdirSync(tools);
		for (const tool of [
			'sh',
			'cat',
			'date',
			'dirname',
			'basename',
			'mktemp',
			'rm',
			'sleep',
		]) {
			const found = spawnSync('sh', ['-c', `command -v ${tool}`], {
				encoding: 'utf8',
			}).stdout.trim();
			fs.symlinkSync(found, path.join(tools, tool));
		}
		const gate = run('gate', FULL, {
			PATH: `${path.join(dir, 'bin')}:${tools}`,
			GATE_SLEEP: '0',
		});
		const result = await gate.done;

		expect(result.code).toBe(0);
		expect(result.stderr).toContain('gate: warning: flock not found');
		expect(times(gate.trace, 'start')).toHaveLength(STEPS);
	});
});
