import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startGuiServer } from "../../gui/api/api-server.js";
import { isFail } from "../../lib/model/result-types.js";
import { removeSeedDirs, seedProject } from "./seed-tui.js";
import { HANDOFF_PATH, type Handoff } from "./handoff.js";

// Its own `tsx` process rather than Playwright's global setup: seeding drives
// a real pty, which Playwright's loader cannot host.

// No git scan cache: tests commit and then read straight back.
process.env["EPIQ_CACHE_MS"] = "0";
// The tests connect repos from local paths; a real server refuses them.
process.env["EPIQ_ALLOW_LOCAL_REPOS"] = "1";
// The suite never asks npm or GitHub what is new; a test that wants an update
// stands in for the server's answer.
process.env["EPIQ_NO_UPDATE_CHECK"] = "1";

const servers: Array<{ close: () => void }> = [];

// The server reports epiq.localhost; the loopback address is what a browser can
// be relied on to resolve.
const serve = async (repoRoot: string): Promise<string> => {
	const result = await startGuiServer({ repoRoot, boardId: "" });
	if (isFail(result)) throw new Error(result.message);

	const address = result.value.server.address();
	if (!address || typeof address === "string") {
		throw new Error("Unable to resolve GUI server address");
	}

	servers.push(result.value.server);

	return `http://127.0.0.1:${address.port}`;
};

const tempDirs: string[] = [];
let ready = false;

// Installed before seeding starts: a runner can stop this process at any
// point, and a stop mid-seed must remove what seeding has made so far too.
const shutdown = () => {
	for (const server of servers) server.close();
	try {
		fs.rmSync(HANDOFF_PATH, { force: true, maxRetries: 3 });
	} catch {
		// ENOTEMPTY etc; the path is small and will be cleaned up next run.
	}
	// The seeded repo and its global dir: nothing else removes them.
	removeSeedDirs();
	for (const dir of tempDirs) {
		try {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
		} catch {
			// ENOTEMPTY etc; the temp dir will be cleaned up next run.
		}
	}
	process.exit(ready ? 0 : 1);
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// Started by global-setup.ts with a stdin pipe that is never written to. It
// closes when that process exits, however it exits, so a server whose runner
// is gone shuts down instead of living on under init.
if (process.env["EPIQ_GUI_E2E_EXIT_ON_STDIN_CLOSE"]) {
	process.stdin.on("close", shutdown);
	process.stdin.resume();
}

const main = async () => {
	const repoRoot = await seedProject();
	const bareRepoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "epiq-gui-bare-"));
	tempDirs.push(bareRepoRoot);

	const handoff: Handoff = {
		baseUrl: await serve(repoRoot),
		repoRoot,
		bareUrl: await serve(bareRepoRoot),
		bareRepoRoot,
		// Set by `seedProject`, which points it at a temp directory of its own.
		globalDir: process.env["EPIQ_GLOBAL_DIR"]!,
	};

	// Boots the repo now: the first test's 10s timeout is too short under full load.
	await fetch(`${handoff.baseUrl}/api/state`);

	fs.writeFileSync(HANDOFF_PATH, JSON.stringify(handoff));
	ready = true;
};

main().catch((error: unknown) => {
	console.error(error);
	shutdown();
});
