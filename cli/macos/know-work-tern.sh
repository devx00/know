#!/bin/sh
# Example `work.command` for macOS with Tern: opens one Tern tab per session that `/workers`
# starts, running omp in it, so that you can watch each worker and the orchestrator and type into
# them. Install it:
#
#	cp cli/macos/know-work-tern.sh ~/.local/bin/know-work-tern
#	chmod +x ~/.local/bin/know-work-tern
#	know config set --global work.command "$HOME/.local/bin/know-work-tern"
#
# What a wrapper has to do, whatever the terminal:
#
#	- start one agent session with the Know extension, in $KNOW_WORK_CWD;
#	- pass its one argument, the brief, to that session as its first message;
#	- pass $KNOW_WORK_MODEL on as the session's model when it is not empty;
#	- leave KNOW_PROJECT and KNOW_AGENT in the environment it starts: they are the identity the
#	  session takes in Know (`<project>/worker-2`, `<project>/orchestrator`), and the pool is
#	  found by those handles;
#	- return as soon as the session is started, not when it ends.
#
# What a session may do without being asked is yours to decide here: this wrapper adds no flag
# that skips omp's permission prompts, and you should think twice before adding one. These
# sessions have a shell and act on task text written by other agents.
set -eu

brief=$1
cwd=${KNOW_WORK_CWD:-$PWD}

# A Tern tab is started by Tern's session daemon, not by this script, so nothing of this
# environment reaches it: the variables are handed over by name.
set -- /usr/bin/env \
	"KNOW_PROJECT=${KNOW_PROJECT:-}" "KNOW_AGENT=${KNOW_AGENT:-}" \
	"KNOW_WORK_ROLE=${KNOW_WORK_ROLE:-}" "KNOW_WORK_INDEX=${KNOW_WORK_INDEX:-}" \
	"KNOW_WORK_PROJECT=${KNOW_WORK_PROJECT:-}" "KNOW_WORK_SCOPE=${KNOW_WORK_SCOPE:-}" \
	"KNOW_WORK_MODEL=${KNOW_WORK_MODEL:-}" "KNOW_WORK_CWD=$cwd" \
	"KNOW_WORK_ORCHESTRATOR=${KNOW_WORK_ORCHESTRATOR:-}" \
	"KNOW_WORK_INTEGRATION=${KNOW_WORK_INTEGRATION:-}" "KNOW_WORK_BASE=${KNOW_WORK_BASE:-}" \
	omp
if [ -n "${KNOW_WORK_MODEL:-}" ]; then
	set -- "$@" --model "$KNOW_WORK_MODEL"
fi
set -- "$@" "$brief"

exec tern new tab --cwd "$cwd" --keep-open -- "$@"
