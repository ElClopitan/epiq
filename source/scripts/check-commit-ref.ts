/**
 * `commit-msg` hook: refuse a commit whose subject starts with a broken ticket
 * ref, or that stages a project file from another project.
 *
 * Fails closed on a ref: a subject that starts with a full ref-shaped token
 * is refused unless the board, read from the state worktree or straight from
 * the state branch in git, has that ticket. An error while checking such a
 * subject refuses too. A subject with no ref needs no board, and an error on
 * one still lets the commit through.
 */
import fs from 'node:fs';
import {getStateBranch} from '../git/git-constants.js';
import {getStateBranchRoot} from '../git/git-storage.js';
import {isFail} from '../lib/model/result-types.js';
import {
	describeIdentityMismatch,
	findStagedIdentityDrift,
	STATE_IDENTITY_PATH,
} from '../lib/project-setup/project-identity.js';
import {resolveClosestEpiqProjectRoot} from '../lib/storage/paths.js';
import {refToken} from '../lib/utils/commit-ref.js';
import {checkCommitMsg} from '../lib/utils/commit-ref-board.js';

const allow = (): never => process.exit(0);

// A staged project file whose id is not the state branch's. The branch's
// identity comes from git, not from the staged file.
const refuseIdentityDrift = async (): Promise<void> => {
	const repoRoot = resolveClosestEpiqProjectRoot(process.cwd());
	if (isFail(repoRoot)) return;

	const stateBranch = getStateBranch(repoRoot.value);
	if (isFail(stateBranch)) return;

	const stateBranchRoot = getStateBranchRoot({repoRoot: repoRoot.value});

	const drift = await findStagedIdentityDrift({
		repoRoot: repoRoot.value,
		stateBranch: stateBranch.value,
		stateBranchRoot: isFail(stateBranchRoot) ? null : stateBranchRoot.value,
	});
	if (isFail(drift) || drift.value === null) return;

	process.stderr.write(
		`\nCommit refused: ${STATE_IDENTITY_PATH} would point this checkout at another project.\n\n${describeIdentityMismatch(
			{...drift.value, stateBranch: stateBranch.value},
		)}\n\n--no-verify skips this check.\n\n`,
	);
	process.exit(1);
};

const readSubject = (): string | null => {
	const messagePath = process.argv[2];
	if (!messagePath || !fs.existsSync(messagePath)) return null;

	return fs.readFileSync(messagePath, 'utf8').split('\n')[0] ?? '';
};

// Set once the subject is known to start with a ref: from then on an error
// refuses the commit instead of allowing it.
let refd: string | null = null;

const main = async () => {
	const subject = readSubject();
	refd = subject === null ? null : refToken(subject);

	await refuseIdentityDrift();

	if (subject === null) return allow();

	const repoRoot = resolveClosestEpiqProjectRoot(process.cwd());
	const verdict = await checkCommitMsg({
		subject,
		repoRoot: isFail(repoRoot) ? null : repoRoot.value,
	});

	process.stderr.write(verdict.stderr);
	process.exit(verdict.code);
};

try {
	await main();
} catch (error) {
	if (refd === null) allow();

	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(
		`\nCommit refused: "${refd}" looks like a ticket ref, but checking it failed: ${message}\n\nCommit without a ref, or fix it. --no-verify skips this check.\n\n`,
	);
	process.exit(1);
}
