# shellcheck shell=sh

# Fork-only (ElClopitan/epiq): one gate run at a time on this machine.
#
# Sourced at the top of every gate entry point (pre-push.sh, which
# `npm run gate:full` runs, and pre-push-fast.sh), then `gate_lock || exit 1`.
# Two gates side by side (two agents pushing, say) fight for the cores, and the
# container and browser suites then flake or time out. So a second run waits
# for the first, printing who holds the lock and then how long it waited.
#
#   EPIQ_GATE_LOCK          the lock file, machine-wide by default
#                           (/tmp/epiq-gate.lock: the same for every worktree
#                           and session); <lock>.info names the holder
#   EPIQ_GATE_LOCK_TIMEOUT  seconds to wait (default 3600); then the run fails
#                           rather than running unlocked
#   EPIQ_GATE_LOCK_HELD     set by gate_lock to the holder's pid, so a gate
#                           started inside a gate (gate:full by hand, then a
#                           push from a test, say) runs without waiting on itself.
#                           It skips the lock only while that pid is alive and is
#                           the owner named on the first line of <lock>.info; any
#                           other pid (stale, or another process's) is ignored
#                           and the run takes the lock as usual
#
# Without flock (macOS, git-bash) the run warns and goes ahead unlocked.
#
# The flock fd belongs to a small keeper process, not to the gate's shell: the
# shell's children (npm, vitest, servers a test starts and leaves behind) would
# inherit it, and one long-lived leftover would hold the lock for good. The
# keeper is double-forked, so the gate's own `wait` never waits for it. It
# holds the lock while the gate's shell lives and lets go within a second of it
# exiting, however it exits: normally, on a signal, or on kill -9. Don't kill
# the keeper (pkill -f gate-lock, say): that frees the lock while the gate still
# runs and leaves <lock>.info stale. Kill the gate's shell; the keeper follows
# within a second.

gate_lock() {
	# Only the real holder may skip: the keeper writes its owner's pid as the
	# first line of <lock>.info once it has the lock.
	if [ -n "${EPIQ_GATE_LOCK_HELD:-}" ] && kill -0 "$EPIQ_GATE_LOCK_HELD" 2>/dev/null; then
		gate_lock_owner=
		{ read -r gate_lock_owner; } 2>/dev/null <"${EPIQ_GATE_LOCK:-/tmp/epiq-gate.lock}.info" || :
		if [ "$gate_lock_owner" = "$EPIQ_GATE_LOCK_HELD" ]; then
			return 0
		fi
	fi

	if ! command -v flock >/dev/null 2>&1; then
		echo "gate: warning: flock not found, so this run is not locked against other gate runs on this machine." >&2
		return 0
	fi

	gate_lock_file=${EPIQ_GATE_LOCK:-/tmp/epiq-gate.lock}
	gate_lock_timeout=${EPIQ_GATE_LOCK_TIMEOUT:-3600}
	case $gate_lock_timeout in
	'' | *[!0-9]*)
		echo "gate: EPIQ_GATE_LOCK_TIMEOUT must be a whole number of seconds, not '$gate_lock_timeout'." >&2
		return 1
		;;
	esac

	gate_lock_state=$(mktemp) || return 1

	# $1 lock file, $2 timeout, $3 state file, $4 the gate shell's pid. The state
	# file reads "wait" while another run holds the lock, then "ok" or "timeout".
	# shellcheck disable=SC2016 # expanded by the keeper's own sh, not here
	gate_lock_keeper='
		lock=$1 timeout=$2 state=$3 owner=$4
		# The gate died before it got the lock (kill -9, SIGTERM), so it never
		# removes its state files: do it here.
		gone() {
			rm -f "$state" "$state.pid"
			exit 0
		}
		[ -e "$lock" ] || (umask 000 && : >>"$lock")
		exec 9<"$lock" || exit 1
		if ! flock -n 9; then
			echo wait >"$state"
			deadline=$(($(date +%s) + timeout))
			until flock -w 1 9; do
				kill -0 "$owner" 2>/dev/null || gone
				if [ "$(date +%s)" -ge "$deadline" ]; then
					echo timeout >"$state"
					exit 1
				fi
			done
		fi
		kill -0 "$owner" 2>/dev/null || gone
		printf "%s\n%s\n%s\n" "$owner" "$(date +%H:%M)" "$PWD" >"$lock.info" 2>/dev/null
		echo ok >"$state"
		while kill -0 "$owner" 2>/dev/null; do sleep 1; done
		rm -f "$lock.info" 2>/dev/null
	'
	(
		sh -c "$gate_lock_keeper" gate-lock "$gate_lock_file" "$gate_lock_timeout" "$gate_lock_state" "$$" </dev/null >/dev/null 2>&1 &
		echo $! >"$gate_lock_state.pid"
	)
	gate_lock_keeper_pid=$(cat "$gate_lock_state.pid")

	gate_lock_started=$(date +%s)
	gate_lock_waiting=0
	while :; do
		gate_lock_status=$(cat "$gate_lock_state")
		case $gate_lock_status in
		ok)
			break
			;;
		timeout)
			echo "gate: gave up after ${gate_lock_timeout}s waiting for another gate run ($gate_lock_file); not running unlocked. Set EPIQ_GATE_LOCK_TIMEOUT to wait longer." >&2
			rm -f "$gate_lock_state" "$gate_lock_state.pid"
			return 1
			;;
		wait)
			if [ "$gate_lock_waiting" -eq 0 ]; then
				gate_lock_waiting=1
				gate_lock_holder='holder unknown'
				if { read -r gate_lock_pid && read -r gate_lock_at && read -r gate_lock_dir; } 2>/dev/null <"$gate_lock_file.info"; then
					gate_lock_holder="pid $gate_lock_pid, started $gate_lock_at, $gate_lock_dir"
				fi
				echo "gate: waiting for another gate run ($gate_lock_holder)" >&2
			fi
			;;
		esac
		# The keeper only ever exits early on an error: once it holds the lock it
		# stays until this shell exits.
		if ! kill -0 "$gate_lock_keeper_pid" 2>/dev/null; then
			# It may have written "timeout" (or "ok") and exited since the read
			# above: go round once more and let the case report that.
			case $(cat "$gate_lock_state") in
			ok | timeout) continue ;;
			esac
			echo "gate: could not take the gate lock $gate_lock_file; not running unlocked." >&2
			rm -f "$gate_lock_state" "$gate_lock_state.pid"
			return 1
		fi
		sleep 0.2
	done
	rm -f "$gate_lock_state" "$gate_lock_state.pid"

	if [ "$gate_lock_waiting" -eq 1 ]; then
		echo "gate: waited $(($(date +%s) - gate_lock_started))s for the other gate run" >&2
	fi

	EPIQ_GATE_LOCK_HELD=$$
	export EPIQ_GATE_LOCK_HELD
}
