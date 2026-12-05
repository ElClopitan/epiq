#!/usr/bin/env sh
# 'run test ... &' starts our job runner's "test" job in the background; the
# & is meant. shellcheck 0.12 reads it as test(1) and a typo for && (SC2265),
# and only a file-wide directive silences that.
# shellcheck disable=SC2265

# Fork-only (ElClopitan/epiq): the fast pre-push gate. Upstream's full gate,
# source/scripts/pre-push.sh, runs about 3000 tests in about 20 minutes on the
# 8 GB Orin, and a gate that slow gets skipped. This one checks only what the
# push changes:
#
#   - prettier --check and eslint --quiet on the changed .ts/.tsx files;
#   - tsc --noEmit on the whole project (`npm run build`; about 30 s);
#   - tsc --noEmit on the GUI client (`npm run build:gui:types`; about 15 s),
#     when the push adds, changes or deletes a file the client build reads
#     (source/gui/client/, which the root tsconfig excludes, the shared
#     source/lib/ and source/version.ts, package.json, the lockfile, or a root
#     tsconfig as a precaution), or has no base;
#   - the unit tests related to the changed files (`vitest related`), which
#     is every test that imports one of them, directly or not.
#
# No docker e2e, collaboration or GUI browser suites, and no build:npm. Those
# stay in `npm run gate:full` (or `EPIQ_GATE=full git push`), and reviewers
# run the suites for the area they review.
#
# Usage: the hook's own arguments and stdin (`<remote> <url>`, then one
# `<local ref> <local sha> <remote ref> <remote sha>` line per ref).
#
# The base of each pushed ref is the remote's sha when this clone has it, else
# its merge-base with <remote>/main (fork/main, origin/main as fallbacks).
# With no stdin (a hand run), the base is the merge-base of HEAD and that main,
# and the diff includes uncommitted changes and new untracked files (but not
# .claude/settings.local.json). When no base can be found, a short smoke list
# of unit tests runs instead (see `smoke` below).
#
# Every check reads the working tree, so a real push must push HEAD from a
# clean tree: the gate refuses when a pushed sha is not HEAD, or when tracked
# files have uncommitted changes. Only a hand run includes the working tree.
# A real push also refuses untracked code and JSON files, because tsc and
# vitest read them. File lists are split on whitespace: a path with a space
# splits into pieces that then fail prettier. That fails closed, and the repo
# has no such paths.

# One gate run at a time on this machine (fork-only): a second run waits for
# the first. See gate-lock.sh for EPIQ_GATE_LOCK and EPIQ_GATE_LOCK_TIMEOUT.
# shellcheck source=source/scripts/gate-lock.sh
. "$(dirname "$0")/gate-lock.sh"
gate_lock || exit 1

set -u
# File lists and the --exclude globs below are split on purpose; never expand
# them as patterns here.
set -f

BLUE='\033[0;34m'
GREEN='\033[0;32m'
RED='\033[0;31m'
NC='\033[0m'

remote=${1:-fork}
zero=0000000000000000000000000000000000000000

log_dir=$(mktemp -d)
trap 'rm -rf "$log_dir"' EXIT
changed=$log_dir/changed.txt
: >"$changed"
# Every path the push touches, deletions and both sides of renames included:
# a deleted file can break the files that import it.
touched=$log_dir/touched.txt
: >"$touched"

# Core parsing, event folding and persistence: the code nearly every command
# goes through, in files that finish in seconds. Only used when the push has
# no base to diff against (a new clone without <remote>/main, say).
smoke='source/test/command-parser.test.ts source/test/event-load.test.ts source/test/event-materialize.test.ts source/test/event-persist.test.ts source/test/filter.test.ts'

main_ref() {
	for ref in "refs/remotes/$remote/main" refs/remotes/fork/main refs/remotes/origin/main; do
		if git rev-parse -q --verify "$ref^{commit}" >/dev/null; then
			echo "$ref"
			return 0
		fi
	done
	return 1
}

no_base=0
pushed=0
while read -r local_ref local_sha _remote_ref remote_sha; do
	[ -n "${local_sha:-}" ] || continue
	# Deleting a remote ref pushes no code.
	[ "$local_sha" = "$zero" ] && continue
	pushed=1
	if [ "$(git rev-parse -q --verify "$local_sha^{commit}")" != "$(git rev-parse HEAD)" ]; then
		echo "pre-push-fast: pushing $(git rev-parse --short "$local_sha") but HEAD is $(git rev-parse --short HEAD); check it out first (the gate tests the working tree)" >&2
		exit 1
	fi
	# The base to diff against: the remote's sha, else the merge-base with main.
	if [ "$remote_sha" != "$zero" ] && git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then
		base=$remote_sha
		how='remote sha'
	elif main=$(main_ref) && base=$(git merge-base "$local_sha" "$main"); then
		how="merge-base with $main"
	else
		echo "pre-push-fast: $local_ref has no base"
		no_base=1
		continue
	fi
	echo "pre-push-fast: $local_ref base $(git rev-parse --short "$base") ($how)"
	git -c core.quotePath=false diff --name-only --diff-filter=ACMR "$base" "$local_sha" >>"$changed"
	git -c core.quotePath=false diff --name-only --no-renames "$base" "$local_sha" >>"$touched"
done

if [ $pushed -eq 1 ] && ! git diff --quiet HEAD --; then
	echo "pre-push-fast: uncommitted changes to tracked files; commit or stash them first" >&2
	exit 1
fi

# Untracked files tsc, vitest, prettier or eslint would read. Claude Code
# writes .claude/settings.local.json (untracked; .claude/ is not ignored
# because it holds a tracked skill); none of them read it. Expanded unquoted:
# `set -f` above keeps the shell from globbing the patterns, so git gets them.
code_pathspecs='*.ts *.tsx *.mts *.cts *.js *.mjs *.cjs *.jsx *.json :(exclude).claude/settings.local.json'

if [ $pushed -eq 1 ]; then
	# shellcheck disable=SC2086 # word splitting is the pathspec list
	untracked=$(git ls-files --others --exclude-standard -- $code_pathspecs)
	if [ -n "$untracked" ]; then
		echo "pre-push-fast: untracked files the checks would read; add, stash (-u) or remove them first:" >&2
		echo "$untracked" >&2
		exit 1
	fi
fi

if [ $pushed -eq 0 ]; then
	# A hand run, or a push of deletions only: check HEAD and the working tree.
	if main=$(main_ref) && base=$(git merge-base HEAD "$main"); then
		git -c core.quotePath=false diff --name-only --diff-filter=ACMR "$base" >>"$changed"
		git -c core.quotePath=false diff --name-only --no-renames "$base" >>"$touched"
		# Every untracked path routes the checks (conservative); only code and
		# JSON count as changed files, as on a real push.
		git -c core.quotePath=false ls-files --others --exclude-standard -- ':(exclude).claude/settings.local.json' >>"$touched"
		# shellcheck disable=SC2086 # word splitting is the pathspec list
		git -c core.quotePath=false ls-files --others --exclude-standard -- $code_pathspecs >>"$changed"
		echo "pre-push-fast: base $(git rev-parse --short "$base") ($main merge-base)"
	else
		no_base=1
	fi
fi

sort -u "$changed" -o "$changed"
# Only files that still exist: a later commit in the range may have removed one.
code=$(grep -E '\.(ts|tsx|mts|cts|js|mjs|cjs|jsx)$' "$changed" | while read -r f; do [ -f "$f" ] && echo "$f"; done)
ts=$(echo "$code" | grep -E '\.(ts|tsx)$')
# e2e, collab and GUI tests need docker or a browser; they belong to gate:full.
unit=$(echo "$code" | grep -vE '^source/test/(e2e|e2e-collab|e2e-gui)/')

echo "${BLUE}Fast pre-push gate: $(wc -l <"$changed" | tr -d ' ') changed file(s). Full suites: npm run gate:full${NC}"

run() {
	name=$1
	shift
	"$@" >"$log_dir/$name.log" 2>&1
	echo $? >"$log_dir/$name.rc"
}

skip() {
	echo "$2" >"$log_dir/$1.log"
	echo 0 >"$log_dir/$1.rc"
}

if [ -n "$ts" ]; then
	# shellcheck disable=SC2086 # word splitting is the file list
	run prettier npx prettier --check $ts &
	# shellcheck disable=SC2086 # word splitting is the file list
	run lint npx eslint --quiet --no-warn-ignored $ts &
else
	skip prettier 'no changed .ts/.tsx files'
	skip lint 'no changed .ts/.tsx files'
fi

run typecheck npm run build &

# The root tsconfig excludes source/gui; the client has its own tsconfig. It
# also reads source/lib/, source/version.ts and the installed @types (`tsc
# --listFilesOnly -p source/gui/client/tsconfig.json` lists them), so edits
# there can break it too. The client tsconfig does not extend a root
# tsconfig*.json; those are in the pattern only as a precaution. With no base
# the lists are empty, so check anyway.
gui_inputs='^(source/gui/client/|source/lib/|source/version\.ts$|package(-lock)?\.json$|tsconfig[^/]*\.json$)'
if [ $no_base -eq 1 ] || grep -qE "$gui_inputs" "$touched"; then
	run guitypes npm run build:gui:types &
else
	skip guitypes 'no changed files the GUI client build reads'
fi

vitest_exclude='--exclude source/test/e2e/** --exclude source/test/e2e-collab/** --exclude source/test/e2e-gui/**'
if [ $no_base -eq 1 ]; then
	echo "pre-push-fast: no base to diff against; running the smoke list"
	# shellcheck disable=SC2086 # word splitting is the exclude flags and file list
	run test npx vitest run $vitest_exclude $smoke &
elif [ -n "$unit" ]; then
	# `related` takes the file list itself, so package.json and lockfile edits
	# (which vitest's --changed treats as "rerun everything") do not turn the
	# fast gate into the full unit suite. Dependency bumps: run gate:full.
	# shellcheck disable=SC2086 # word splitting is the exclude flags and file list
	run test npx vitest related --run --passWithNoTests $vitest_exclude $unit &
else
	skip test 'no changed source files; no unit tests to run'
fi

wait

failed=0
for name in prettier lint typecheck guitypes test; do
	echo "--- $name ---"
	cat "$log_dir/$name.log"
	[ "$(cat "$log_dir/$name.rc")" -eq 0 ] || failed=1
done

# --passWithNoTests keeps that a pass, but say so: nothing tested the change.
if grep -q 'No test files found' "$log_dir/test.log"; then
	echo "pre-push-fast: no unit test imports the changed files; only prettier/eslint/tsc checked them"
fi

if [ $failed -ne 0 ]; then
	echo "${RED}Fast pre-push checks failed.${NC}"
	exit 1
fi

echo "${GREEN}Fast pre-push checks passed.${NC}"
