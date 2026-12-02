#!/usr/bin/env bash
# One phase of a dispatch fire on the maintainer's machine. birdbrain-dispatch.ts beside this
# file is a T3 Code durable workflow that runs each phase as one step, in the order
# .github/workflows/dispatch.yml runs its steps (ADR-0026): identity, pregate, toolchain,
# ledger, credential, cycle-start, cycle-check until the cycle ends, postcheck, and finish
# when the run ends.
#
# Phases share no shell state, because the workflow can run each in a new process after a
# server restart. What one phase leaves for a later one is a file in the run directory.
#
# Usage: phase.sh <phase>
# Env: RUN_ID (required: the workflow's run id, used as the run directory's name),
#      MODE (report, the default, or cycle), TARGET_ISSUE (optional issue number),
#      JOB_STATUS (finish only: success, failure or cancelled),
#      DISPATCH_STATE_DIR (default $XDG_STATE_HOME/birdbrain-dispatch),
#      BIRDBRAIN_AGENT_ENV_FILE, CLAUDE_BIN, DISPATCH_CLAUDE_TOKEN_FILE (default
#      claude-token beside the machine identity file),
#      DISPATCH_MODEL, DISPATCH_EFFORT, DISPATCH_TIMEOUT_MINUTES (default 110),
#      DISPATCH_KEEP_DAYS (default 7), DISPATCH_STOP_SECONDS (default 90: how long finish
#      waits after SIGTERM before it sends SIGKILL), GITHUB_REPOSITORY (default
#      thebristolsound/birdbrain), DISPATCH_CLONE_URL (default that repository on GitHub).
# The cycle and the setup of its clone run in sandbox.sh. The setup script is the clone's, before
# any cycle has run in it. This file and the steps it calls come from its own checkout, which a
# sandbox sees read-only at /steps or not at all. The steps that read what the cycle left, the
# scrub and the friction notes, run in a sandbox of their own that holds only its plain files.
# Stdout: one line, the phase's result. pregate prints `run` or `idle: <reason>`, and
#         cycle-check prints `running` while the cycle has not ended.
# Exit: 0 when the phase passed; 2 on a usage error; 1 otherwise, with the reason as the last
#       line of stderr and as a `Failed:` line in the run directory's summary.md.
set -euo pipefail

phase="${1:-}"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo"
steps=.github/scripts/dispatch
sandbox="$repo/scripts/dispatch-workflow/sandbox.sh"
# The same steps where the sandbox sees them.
boxed_steps="/steps/$steps"
# shellcheck source=.github/scripts/dispatch/lib.sh
. "$steps/lib.sh"

: "${RUN_ID:?RUN_ID is not set}"
[[ "$RUN_ID" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "RUN_ID '$RUN_ID' is not a file name" >&2; exit 2; }
mode="${MODE:-report}"
case "$mode" in
  report | cycle) ;;
  *) echo "MODE must be report or cycle, not '$mode'" >&2; exit 2 ;;
esac
target="${TARGET_ISSUE:-}"
[ -z "$target" ] || [[ "$target" =~ ^[0-9]+$ ]] || { echo "TARGET_ISSUE takes an issue number" >&2; exit 2; }
# seq prints nothing for another value, and finish would then kill without waiting.
stop_seconds="${DISPATCH_STOP_SECONDS:-90}"
[[ "$stop_seconds" =~ ^[0-9]+$ ]] || { echo "DISPATCH_STOP_SECONDS takes a whole number of seconds" >&2; exit 2; }

state="${DISPATCH_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/birdbrain-dispatch}"
run_dir="$state/runs/$RUN_ID"
mkdir -p "$run_dir"
summary="$run_dir/summary.md"
ledger="$state/ledger.jsonl"
pid_file="$run_dir/cycle.pid"
exit_file="$run_dir/cycle.exit"
# The cycle's clone. After a cycle has launched, everything in it is the cycle's to choose, so
# nothing outside the sandbox runs a script or a git command there or follows a link in it.
work="$run_dir/box/work"
timeout_minutes="${DISPATCH_TIMEOUT_MINUTES:-110}"
# How long after cycle.launched a launch with no process yet is not read as a cycle that ended.
settle_seconds=10
# Every later step measures from the first phase of the run, so a phase that runs twice
# keeps the first start.
[ -s "$run_dir/started" ] || date -u +%FT%TZ > "$run_dir/started"
[ -s "$run_dir/mode" ] || echo "$mode" > "$run_dir/mode"
export GITHUB_STEP_SUMMARY="$summary" TARGET_ISSUE="$target" DISPATCH_LOCAL_LEDGER="$ledger"
# What this run's writes on GitHub name it by; its cleanup undoes no other.
export DISPATCH_RUN_ID="$RUN_ID"
# Public comments carry it, so it names the run and not the machine.
export RUN_URL="local dispatch run $RUN_ID"

# Stdout carries only the result line the workflow journals.
note() {
  echo "$*" >> "$summary"
  echo "$*" >&2
}
fail() {
  echo "Failed: $*" >> "$summary"
  echo "$*" >&2
  exit 1
}

# The server that runs the workflow has not run mise's hook, so the repository's Node pin
# loses to whatever Node that process had (scripts/setup-worktree.sh has the history).
if command -v mise > /dev/null 2>&1; then
  eval "$(mise env -s bash 2> /dev/null || true)"
fi
# The server's own GitHub and Claude credentials named here, and any mise sets, reach no phase:
# each loads the one it uses, and neither a login nor a gateway of the server's stands in for the
# host's token in the probe. The server's other variables, other Claude settings among them,
# still reach the steps that run outside the sandbox, the probe included.
unset GH_TOKEN GITHUB_TOKEN CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN \
  ANTHROPIC_BASE_URL
# The only `claude` the step scripts see, once the toolchain phase has written it.
[ ! -d "$run_dir/bin" ] || export PATH="$run_dir/bin:$PATH"

# The token `claude setup-token` made for this host. The login the maintainer's own CLI holds is
# not used: the cycle would hold it, and could renew it out from under the CLI.
load_claude_token() {
  local file
  file="${DISPATCH_CLAUDE_TOKEN_FILE:-$(dirname "${BIRDBRAIN_AGENT_ENV_FILE:-$HOME/.config/birdbrain-agent/env}")/claude-token}"
  [ -s "$file" ] || fail "no Claude token for the cycle: run claude setup-token and save the token as $file, mode 600"
  CLAUDE_CODE_OAUTH_TOKEN="$(cat "$file")"
  export CLAUDE_CODE_OAUTH_TOKEN
}
# Runs a command in the sandbox whose folders are in $1: the run's own directory for the cycle.
sandboxed() {
  SANDBOX_CLAUDE_BIN="$(cat "$run_dir/claude-bin" 2> /dev/null || true)" bash "$sandbox" "$@"
}

# The machine identity for a phase that reads or writes GitHub (ADR-0027). The file is
# sourced, never exported: the token reaches only this phase's own processes, as GH_TOKEN.
# Commit authorship goes through GIT_* variables because this checkout's git config is the
# maintainer's and every worktree shares it.
load_identity() {
  local env_file login id
  [ -s "$run_dir/identity" ] || fail "the identity phase has not passed for run $RUN_ID"
  env_file="${BIRDBRAIN_AGENT_ENV_FILE:-$HOME/.config/birdbrain-agent/env}"
  [ -r "$env_file" ] || fail "machine identity file $env_file is missing (ADR-0027)"
  # shellcheck disable=SC1090
  . "$env_file"
  IFS=$'\t' read -r login id < "$run_dir/identity"
  export GH_TOKEN="${BIRDBRAIN_AGENT_GH_TOKEN:?}" LOGIN="$login"
  STARTED="$(cat "$run_dir/started")"
  export STARTED
  export GIT_AUTHOR_NAME="$login" GIT_COMMITTER_NAME="$login"
  export GIT_AUTHOR_EMAIL="${id}+${login}@users.noreply.github.com"
  export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
}

# ADR-0027 rule 4 has the maintainer's credentials push, and a full cycle here would push as
# the machine account. Until an amendment covers this host, only report runs start.
refuse_cycle() {
  [ "$mode" != cycle ] || fail "cycle mode is off on this host until ADR-0027 rule 4 is amended to cover it; only report mode runs"
}

# True when this phase can read the process table: its own stat line and environment, and
# the boot id. Where it cannot, finding no process of a cycle says nothing about the cycle.
proc_readable() {
  cat "/proc/$$/stat" "/proc/$$/environ" /proc/sys/kernel/random/boot_id > /dev/null 2>&1
}
no_proc="this phase cannot read /proc, so it cannot tell whether a cycle is running"

# The ids of the running processes in session $1. cycle-start launches the cycle in a session
# of its own, and `timeout` moves itself and the cycle into a second process group there, so
# the launcher's process group alone does not hold the cycle.
session_pids() {
  local stat line state sid
  for stat in /proc/[0-9]*/stat; do
    { read -r line < "$stat"; } 2> /dev/null || continue
    # After the command name, which can hold spaces: state, parent, process group, session.
    read -r state _ _ sid _ <<< "${line##*) }"
    [ "$state" = Z ] || [ "$sid" != "$1" ] || echo "${stat//[!0-9]/}"
  done
}

# When the process whose /proc stat line is $1 started, in clock ticks since boot: the 22nd
# field, the 20th after the command name.
start_time() {
  # shellcheck disable=SC2086 # split into fields
  set -- ${1##*) }
  echo "${20:-}"
}

# The running processes of the session cycle-start made for the run in directory $1, read
# whether or not its launcher has written an exit status. `timeout` stops waiting when its
# own child ends, so a cycle past its limit can leave processes behind an exit status of 124.
# The boot id and the launcher's start time tell that session from one another program was
# later given the same number: prints nothing for a record of an earlier boot, and nothing
# while the number is held by a process that started at another time. The launcher itself
# counts while it runs with the recorded start time, whatever its session: between its fork
# and its setsid call it is still in the session of the phase that forked it.
recorded_session_pids() {
  local pid boot start line state
  [ -s "$1/cycle.pid" ] || return 0
  read -r pid boot _ start < "$1/cycle.pid"
  [ "$boot" = "$(cat /proc/sys/kernel/random/boot_id)" ] || return 0
  if [ -n "$start" ] && { read -r line < "/proc/$pid/stat"; } 2> /dev/null; then
    [ "$(start_time "$line")" = "$start" ] || return 0
    read -r state _ <<< "${line##*) }"
    [ "$state" = Z ] || echo "$pid"
  fi
  session_pids "$pid"
}

# The running processes that were started with DISPATCH_RUN_DIR naming run directory $1: the
# launcher, timeout, sandbox.sh, its proxy and bwrap. Inside the sandbox the variable is a short
# name, so no process of the cycle itself is found this way. They are in a process namespace that ends
# with the outer bwrap, and that bwrap ends with sandbox.sh.
marked_pids() {
  grep -lzxFs -- "DISPATCH_RUN_DIR=$1" /proc/[0-9]*/environ 2> /dev/null \
    | sed -E 's|^/proc/([0-9]+)/environ$|\1|' || true
}

# The running processes of the cycle that the run in directory $1 launched, found both ways.
cycle_pids() {
  {
    recorded_session_pids "$1"
    marked_pids "$1"
  } | sort -un
}

# How many seconds ago the run in directory $1 wrote cycle.launched.
launch_age() {
  echo $(($(date +%s) - $(stat -c %Y "$1/cycle.launched")))
}

# True while a launch may not show yet: cycle.launched is written before the launcher is
# forked, and the launcher carries the run's environment only once it has started setsid. A
# launcher that has written its exit status got past that.
launch_unsettled() {
  [ -e "$1/cycle.launched" ] && [ ! -e "$1/cycle.gone" ] && [ ! -s "$1/cycle.exit" ] \
    && [ "$(launch_age "$1")" -lt "$settle_seconds" ]
}

# True while the cycle of the run in directory $1 has a running process. cycle.launched, not
# cycle.pid, says there may be a cycle: it is written before the launch, and cycle.pid after
# it. Once a settled launch has no process, cycle.gone records that and later calls look no
# further: an empty session gains no member, and its number can go to another program. One
# empty read of a launch that has not settled is not recorded.
cycle_alive() {
  [ -e "$1/cycle.launched" ] && [ ! -e "$1/cycle.gone" ] || return 1
  if [ -n "$(cycle_pids "$1")" ]; then return 0; fi
  if [ -s "$1/cycle.exit" ] || [ "$(launch_age "$1")" -ge "$settle_seconds" ]; then
    : > "$1/cycle.gone"
  fi
  return 1
}

# The command that ends run $1 by hand. It carries the settings this phase was given, because
# a finish that looked in another state directory would pass and leave the run as it is.
finish_by_hand() {
  local name=$1 settings
  settings="$(printf 'RUN_ID=%q DISPATCH_STATE_DIR=%q' "$name" "$state")"
  if [ -s "$state/runs/$name/mode" ]; then
    settings+="$(printf ' MODE=%q' "$(cat "$state/runs/$name/mode")")"
  fi
  if [ -n "${BIRDBRAIN_AGENT_ENV_FILE:-}" ]; then
    settings+="$(printf ' BIRDBRAIN_AGENT_ENV_FILE=%q' "$BIRDBRAIN_AGENT_ENV_FILE")"
  fi
  printf '%s bash %q finish' "$settings" "$repo/scripts/dispatch-workflow/phase.sh"
}

# Fails while another run that launched a cycle has not ended its finish phase.
refuse_beside_another() {
  local other name by_hand
  for other in "$state"/runs/*/; do
    other="${other%/}"
    [ "$other" != "$run_dir" ] || continue
    name="$(basename "$other")"
    by_hand="If that run's finish phase never ran, run it: $(finish_by_hand "$name")"
    if cycle_alive "$other"; then
      fail "run $name still has a cycle running; this fire does not start a second one. $by_hand"
    fi
    if [ -e "$other/cycle.launched" ] && [ ! -e "$other/status" ]; then
      fail "run $name launched a cycle and its finish phase has not ended; this fire does not start a cycle beside it. $by_hand"
    fi
  done
}

# Waits until no other phase is launching or ending a run, and keeps others waiting until this
# phase ends. What says whether a run has a cycle is read and written under it.
take_launch_lock() {
  exec 9> "$state/launch.lock"
  flock 9
}

# Sends signal $1 to every running process of the cycle of the run in directory $2.
signal_cycle() {
  local -a pids
  mapfile -t pids < <(cycle_pids "$2")
  [ "${#pids[@]}" -eq 0 ] || kill "-$1" "${pids[@]}" 2> /dev/null || true
}

case "$phase" in
  identity)
    refuse_cycle
    # The spend cap counts this host's cycles only where the pre-gate reads the ledger, and
    # the cycle is told which host it runs on only where run.sh knows of one. A checkout
    # without those must not fire.
    grep -q DISPATCH_LOCAL_LEDGER "$steps/pregate.sh" "$steps/cap.sh" 2> /dev/null \
      || fail "this checkout's pre-gate does not read DISPATCH_LOCAL_LEDGER, so its spend cap would not count this host's cycles"
    grep -q DISPATCH_HOST "$steps/run.sh" \
      || fail "this checkout's run.sh does not read DISPATCH_HOST, so the cycle would be told it runs on GitHub Actions"

    env_file="${BIRDBRAIN_AGENT_ENV_FILE:-$HOME/.config/birdbrain-agent/env}"
    if [ ! -r "$env_file" ]; then
      fail "machine identity file $env_file is missing (ADR-0027); scripts/setup-agent-github-account.sh provisions it"
    fi
    # shellcheck disable=SC1090
    . "$env_file"
    token="${BIRDBRAIN_AGENT_GH_TOKEN:-}"
    expected="${BIRDBRAIN_AGENT_GH_LOGIN:-}"
    expires="${BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES:-}"
    if [ -z "$token" ] || [ -z "$expected" ] || [ -z "$expires" ]; then
      fail "$env_file must set BIRDBRAIN_AGENT_GH_TOKEN, BIRDBRAIN_AGENT_GH_LOGIN and BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES"
    fi
    if [[ "$expires" < "$(date -u +%F)" ]]; then
      fail "machine token expired on $expires; rotate it with scripts/setup-agent-github-account.sh"
    fi
    if ! who="$(GH_TOKEN="$token" gh api user --jq '"\(.login)\t\(.id)"' 2> "$run_dir/identity.err")"; then
      fail "GitHub rejected the machine token: $(grep -v '^$' "$run_dir/identity.err" | tail -n 1)"
    fi
    login="${who%%$'\t'*}"
    id="${who#*$'\t'}"
    if [ "$login" != "$expected" ]; then
      fail "machine token resolves to '$login', expected '$expected'"
    fi
    if [ "$login" = "$MAINTAINER" ]; then
      fail "machine token resolves to the maintainer; ADR-0027 forbids dispatch under that identity"
    fi
    printf '%s\t%s\n' "$login" "$id" > "$run_dir/identity"
    result="Identity: $login (id $id), token expires $expires, run started $(cat "$run_dir/started")"
    note "$result"
    echo "$result"
    ;;

  pregate)
    load_identity
    gate_out="$run_dir/gate.out"
    : > "$gate_out"
    # An empty ledger says this machine has started no cycle, which no phase can know: a
    # ledger that is absent may have been deleted, or the state directory may have moved. So
    # no phase starts one, and whoever installs the host does (birdbrain-dispatch.ts).
    [ -f "$ledger" ] \
      || fail "the ledger $ledger does not exist, so the spend cap cannot count this machine's cycles. If this machine has started none, create it empty"
    if ! GITHUB_OUTPUT="$gate_out" bash "$steps/pregate.sh" "$mode" > "$run_dir/pregate.log" 2>&1; then
      tail -n 20 "$run_dir/pregate.log" >&2
      fail "pre-gate exited non-zero; see $run_dir/pregate.log"
    fi
    reason="$(sed -n 's/^reason=//p' "$gate_out" | tail -n 1)"
    case "$(sed -n 's/^run=//p' "$gate_out" | tail -n 1)" in
      true) echo run ;;
      false) echo "idle: ${reason:-the pre-gate gave no reason}" ;;
      *) fail "pre-gate exited 0 without a run= decision; see $run_dir/pregate.log" ;;
    esac
    ;;

  toolchain)
    # The workflow's own limit of one run at a time ends when a run is cancelled, while that
    # run's cycle can still be stopping and its finish phase can still be minutes away. So no
    # run gets past here while another that launched a cycle has not ended its finish phase.
    proc_readable || fail "$no_proc; this fire does not start one"
    refuse_beside_another
    want="$(sed -E 's/^v?([0-9]+).*/\1/' .nvmrc)"
    have="$(node --version 2> /dev/null | sed -E 's/^v([0-9]+).*/\1/')"
    if [ -z "$want" ] || [ "$have" != "$want" ]; then
      fail "node ${have:-missing} on PATH; this repository pins Node ${want:-<unreadable .nvmrc>}. Run mise install"
    fi
    # The `claude` on the maintainer's PATH is a launcher that checks for updates first and
    # did not return within 30 seconds on 2026-10-08, so the binary mise installed wins.
    claude_bin="${CLAUDE_BIN:-}"
    if [ -z "$claude_bin" ] && command -v mise > /dev/null 2>&1; then
      claude_bin="$(mise where claude 2> /dev/null || true)"
      [ -z "$claude_bin" ] || claude_bin="$claude_bin/claude"
    fi
    [ -n "$claude_bin" ] || claude_bin="$(command -v claude 2> /dev/null || true)"
    if [ -z "$claude_bin" ] || [ ! -x "$claude_bin" ]; then
      fail "no Claude Code CLI found; set CLAUDE_BIN to the binary"
    fi
    mkdir -p "$run_dir/bin"
    printf '#!/usr/bin/env bash\nexec %q "$@"\n' "$claude_bin" > "$run_dir/bin/claude"
    chmod 0755 "$run_dir/bin/claude"
    printf '%s' "$claude_bin" > "$run_dir/claude-bin"
    claude_version="$("$claude_bin" --version 2> /dev/null < /dev/null | head -n 1 || echo unknown)"

    # As dispatch.yml does, the cycle works in a clone of the published default branch. A local
    # clone would carry this machine's unpublished branches, so it comes from GitHub, with no
    # credential and neither the maintainer's nor the system's git settings file. Settings given
    # in the environment still apply. It counts as made once its commit is
    # recorded: a clone that was cut off already has .git.
    if [ ! -s "$run_dir/base" ] || [ ! -d "$work/.git" ]; then
      rm -rf "$work" "$run_dir/base"
      GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0 \
        git clone --quiet --no-local --branch main "${DISPATCH_CLONE_URL:-https://github.com/${GITHUB_REPOSITORY:-thebristolsound/birdbrain}}" "$work" \
        2> "$run_dir/clone.log" || fail "could not clone the repository; see $run_dir/clone.log"
      { git -C "$work" rev-parse HEAD > "$run_dir/base.new" && mv "$run_dir/base.new" "$run_dir/base"; } \
        || fail "could not record the commit of the clone in $run_dir/base"
      note "Clone: main at $(cut -c1-8 "$run_dir/base")"
    fi
    # The steps and the pre-gate's rules come from this checkout, whatever it is, so say so.
    if [ "$(git rev-parse HEAD)" != "$(cat "$run_dir/base")" ]; then
      note "Checkout: $(git rev-parse --short=8 HEAD) on $(git symbolic-ref --short -q HEAD || echo detached), not the clone's main"
    fi
    if [ -n "$(git status --porcelain --untracked-files=no 2> /dev/null)" ]; then
      note "Checkout has uncommitted changes; the phases run them as they are"
    fi
    # The variable is for corepack's and Electron's downloads, which stay in the box's caches.
    # shellcheck disable=SC2016 # expanded in the sandbox
    sandboxed "$run_dir" bash -c 'export NODE_USE_ENV_PROXY=1 && bash scripts/setup-worktree.sh' \
      > "$run_dir/setup.log" 2>&1 < /dev/null || fail "setup in the sandbox failed; see $run_dir/setup.log"
    result="Toolchain: node $(node --version), claude ${claude_version:-unknown} at $claude_bin, sandboxed"
    note "$result"
    echo "$result"
    ;;

  ledger)
    # The spend cap counts a cycle from the start of its first paid step (CAP_PAID_STEP in
    # pregate.sh). That step is next, so the record goes in now, before anything can fail,
    # and once per run however often this phase runs. No target line reads as null, which
    # the cap counts against every target. The title is CAP_TARGET_TITLE in pregate.sh.
    # A ledger gone since the pre-gate read it is not started again with this one line.
    [ -f "$ledger" ] || fail "the ledger $ledger is gone since the pre-gate read it; the cycle is not recorded and does not run"
    if [ -s "$ledger" ] && jq -e -s --arg run "$RUN_ID" 'any(.[]; .run == $run)' "$ledger" > /dev/null 2>&1; then
      echo "Ledger: run $RUN_ID is already recorded"
      exit 0
    fi
    targets="$(sed -n 's/^::notice title=Dispatch target:://p' "$run_dir/pregate.log" | tail -n 1)"
    jq -n -c --arg at "$(date -u +%FT%TZ)" --arg targets "$targets" --arg mode "$mode" --arg run "$RUN_ID" \
      '{at: $at, targets: (if $targets == "" then null else [$targets | scan("[0-9]+") | tonumber] end),
        mode: $mode, run: $run}' >> "$ledger" \
      || fail "could not record the paid cycle in $ledger"
    echo "Ledger: recorded run $RUN_ID for targets ${targets:-<none named>}"
    ;;

  credential)
    load_claude_token
    export CLAUDE_TOKEN_SOURCE=token
    probe_config="$(mktemp -d "$run_dir/probe.XXXXXX")"
    # An empty config directory, so the maintainer's login cannot pass for the token.
    if ! CLAUDE_CONFIG_DIR="$probe_config" bash .github/scripts/health/claude-token.sh > "$run_dir/probe.log" 2>&1; then
      tail -n 20 "$run_dir/probe.log" >&2
      fail "Claude credential probe failed: $(grep -v '^::' "$run_dir/probe.log" | head -n 1)"
    fi
    rm -rf "$probe_config"
    result="Claude credential: $(tail -n 1 "$run_dir/probe.log")"
    note "$result"
    echo "$result"
    ;;

  cycle-start)
    refuse_cycle
    load_identity
    load_claude_token
    # The lock ends with this phase: the launcher below closes it.
    take_launch_lock
    proc_readable || fail "$no_proc; no cycle is launched"
    if [ -s "$pid_file" ]; then
      echo "Cycle: already launched as session $(cut -d' ' -f1 "$pid_file")"
      exit 0
    fi
    # The spend cap is the pre-gate's decision and this run's line in the ledger. Without
    # both, the cycle is one the cap did not allow or would not count, whoever runs this phase.
    [ "$(sed -n 's/^run=//p' "$run_dir/gate.out" 2> /dev/null | tail -n 1)" = true ] \
      || fail "the pre-gate has not decided that run $RUN_ID runs, so no cycle is launched"
    jq -e -s --arg run "$RUN_ID" 'any(.[]; .run == $run)' "$ledger" > /dev/null 2>&1 \
      || fail "run $RUN_ID has no line in the ledger $ledger, so the spend cap would not count its cycle"
    # The marker goes down before the launch, so a phase that died between the two reads as a
    # cycle that may have started, and a paid cycle is never started twice.
    if [ -e "$run_dir/cycle.launched" ]; then
      fail "an earlier attempt of this run was interrupted while launching the cycle; it is not run again"
    fi
    # A cancelled run's phase can still be working while a later run starts, so the launch
    # takes a second look at the other runs.
    refuse_beside_another
    [ ! -e "$run_dir/status" ] || fail "run $RUN_ID has already ended; it launches no cycle"
    [ -d "$work/.git" ] && [ -s "$run_dir/base" ] \
      || fail "the toolchain phase has not made the clone of run $RUN_ID"
    # The cycle's own home: the trust record that makes the clone's hooks apply, the machine
    # identity the dispatch skill sources, and git's way to the machine token. Written in the
    # sandbox, because the setup that ran there may have left a link in place of any of them.
    # The token itself is in no file: every command of the cycle has it as GH_TOKEN.
    # shellcheck disable=SC2016 # expanded in the sandbox
    BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES="${BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES:-}" sandboxed "$run_dir" bash -c '
      set -eu
      umask 077
      mkdir -p .dispatch "$HOME/.config/birdbrain-agent"
      echo "{\"projects\":{\"/box/work\":{\"hasTrustDialogAccepted\":true}}}" > "$HOME/.claude.json"
      printf "BIRDBRAIN_AGENT_GH_LOGIN=%q\nBIRDBRAIN_AGENT_GH_TOKEN=\"\$GH_TOKEN\"\nBIRDBRAIN_AGENT_GH_TOKEN_EXPIRES=%q\n" \
        "$LOGIN" "$BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES" > "$HOME/.config/birdbrain-agent/env"
      printf "[credential \"https://github.com\"]\n\thelper =\n\thelper = !gh auth git-credential\n" > "$HOME/.gitconfig"
    ' > "$run_dir/home.log" 2>&1 < /dev/null || fail "could not prepare the home of the cycle; see $run_dir/home.log"
    export DISPATCH_HOST=local DISPATCH_RUN_DIR="$run_dir"
    export DISPATCH_MODEL="${DISPATCH_MODEL:-claude-opus-5-5}" DISPATCH_EFFORT="${DISPATCH_EFFORT:-high}"
    : > "$run_dir/cycle.launched"
    # Its own session, and no step waits on it: T3 Code does not stop a step's process when
    # its run is cancelled (birdbrain-dispatch.ts has the observation). The workflow polls
    # cycle-check instead, and finish stops a cycle that is still running.
    # shellcheck disable=SC2016 # the inner shell expands its own arguments
    SANDBOX_CLAUDE_BIN="$(cat "$run_dir/claude-bin" 2> /dev/null || true)" \
      setsid bash -c 'timeout -k 60 "$1" bash "$2" "$4" bash "$5" "$3" > "$4/run.log" 2>&1; echo $? > "$4/cycle.exit"' \
      _ "${timeout_minutes}m" "$sandbox" "$mode" "$run_dir" "$boxed_steps/run.sh" < /dev/null > /dev/null 2>&1 9>&- &
    launcher=$!
    { read -r launcher_stat < "/proc/$launcher/stat"; } 2> /dev/null || launcher_stat=""
    echo "$launcher $(cat /proc/sys/kernel/random/boot_id) $(date +%s) $(start_time "$launcher_stat")" > "$pid_file"
    echo "Cycle: launched as session $launcher"
    ;;

  cycle-check)
    proc_readable || fail "$no_proc; the finish phase will not be able to either"
    if [ ! -s "$pid_file" ]; then
      [ ! -e "$run_dir/cycle.launched" ] \
        || fail "the launch of run $RUN_ID's cycle left no record of its session, so it is not checked; the finish phase stops what it finds of it"
      fail "no cycle was launched for run $RUN_ID"
    fi
    if [ ! -s "$exit_file" ]; then
      if cycle_alive "$run_dir"; then
        read -r _ _ launched _ < "$pid_file"
        if [ "$(date +%s)" -ge $((launched + timeout_minutes * 60 + 180)) ]; then
          fail "the cycle is still running $((timeout_minutes + 3)) minutes after its launch; see $run_dir/run.log"
        fi
        echo running
        exit 0
      fi
      # The exit status is written as the session's launcher ends.
      sleep 1
      [ -s "$exit_file" ] \
        || fail "the cycle's process is gone and left no exit status (a kill or a reboot); it is not run again. See $run_dir/run.log"
    fi
    run_status="$(cat "$exit_file")"
    # An exit status does not say the session is empty: at the limit `timeout` sends one
    # SIGTERM and exits as soon as its own child has.
    left=""
    ! cycle_alive "$run_dir" || left=" and part of it is still running, which the finish phase stops"
    case "$run_status" in
      0) echo "Cycle: finished; see $run_dir/run.log" ;;
      124)
        tail -n 20 "$run_dir/run.log" >&2
        fail "the cycle ran past $timeout_minutes minutes${left:- and was stopped}; see $run_dir/run.log"
        ;;
      *)
        tail -n 20 "$run_dir/run.log" >&2
        fail "the cycle exited $run_status$left; see $run_dir/run.log"
        ;;
    esac
    ;;

  postcheck)
    # Reads GitHub, not the report (ADR-0026), on a cycle that could have written.
    load_identity
    if ! bash "$steps/postcheck.sh" > "$run_dir/postcheck.log" 2>&1; then
      tail -n 20 "$run_dir/postcheck.log" >&2
      fail "post-check found a problem; see $run_dir/postcheck.log"
    fi
    echo "Post-check: passed"
    ;;

  finish)
    # A cancelled run's cycle-start can still be working. It launches before this phase looks
    # for a cycle, or it finds the status this phase wrote and launches none.
    take_launch_lock
    # dispatch.yml's always() steps: cleanup, friction notes, scrub, then the artifact, here a
    # move into the run directory. Once the cycle has ended, each part runs however the others
    # end, and the phase can run again after a failure.
    status="${JOB_STATUS:-failure}"
    code=0
    not_stopped=""
    if [ -e "$run_dir/cycle.launched" ] && ! proc_readable; then
      not_stopped="$no_proc; nothing of run $RUN_ID was stopped"
      echo "Failed: $not_stopped" >> "$summary"
    fi
    # A run cancelled while its cycle was being launched can reach here before the cycle shows.
    while [ -z "$not_stopped" ] && launch_unsettled "$run_dir" && ! cycle_alive "$run_dir"; do
      sleep 1
    done
    if [ -z "$not_stopped" ] && cycle_alive "$run_dir"; then
      note "Stopping the cycle, still running as processes $(cycle_pids "$run_dir" | tr '\n' ' ')"
      signal_cycle TERM "$run_dir"
      for _ in $(seq 1 "$stop_seconds"); do
        cycle_alive "$run_dir" || break
        sleep 1
      done
      if cycle_alive "$run_dir"; then
        note "The cycle did not end within $stop_seconds seconds of SIGTERM; sending SIGKILL"
        signal_cycle KILL "$run_dir"
        # Give the signal a moment to land before the cycle is read again.
        for _ in 1 2 3 4 5; do
          cycle_alive "$run_dir" || break
          sleep 1
        done
      fi
      # A stop is reported only when it was seen.
      if cycle_alive "$run_dir"; then
        not_stopped="the cycle of run $RUN_ID still has running processes after SIGKILL: $(cycle_pids "$run_dir" | tr '\n' ' ')"
        echo "Failed: $not_stopped" >> "$summary"
      fi
    fi
    # A cycle that may be working still owns its claims, its .dispatch and its place: cleanup
    # would undo its writes, and the status would let a second cycle start beside it.
    if [ -n "$not_stopped" ]; then
      echo "Not ended: run $RUN_ID is not cleaned up, and no other run starts a cycle until this passes: $(finish_by_hand "$RUN_ID")" >> "$summary"
      echo "$not_stopped" >&2
      exit 1
    fi
    # What the cycle left is its own. It moves out of the cycle's box before anything else runs,
    # as plain files: a link could name any file here, and a program left in the box's home would
    # run in place of a step's. The cycle set its folders' permissions too, and one it closed
    # would end this phase at the same place every time, so they are opened first. Then the box
    # goes.
    after="$run_dir/after"
    kept="$after/box/work/.dispatch"
    chmod -R u+rwX "$run_dir/box" "$run_dir/tmp" "$after" 2> /dev/null || true
    if [ -e "$run_dir/cycle.launched" ] && [ ! -e "$run_dir/dispatch" ] && [ ! -e "$kept" ]; then
      if [ -L "$work" ] || [ -L "$work/.dispatch" ] || [ ! -d "$work/.dispatch" ]; then
        : > "$run_dir/keep.failed"
      elif ! { mkdir -p "$after/box/work" && mv "$work/.dispatch" "$kept"; }; then
        : > "$run_dir/keep.failed"
      fi
    fi
    # On every attempt: an earlier one may have stopped between the move and the end of this.
    if [ -e "$kept" ] && ! find -P "$kept" ! -type f ! -type d -delete; then
      : > "$run_dir/keep.failed"
    fi
    [ ! -e "$run_dir/keep.failed" ] || rm -rf "$kept" || true
    rm -rf "${run_dir:?}/box" "${run_dir:?}/tmp" || note "Could not remove $run_dir/box"
    if [ -e "$run_dir/keep.failed" ]; then
      note "Failed: the cycle left no .dispatch folder that can be kept, so nothing of it is kept"
      code=1
    fi
    # Only a cycle writes what cleanup.sh undoes, so a run that launched none has nothing to
    # clean, and a cleanup that passed is not run again. It undoes only writes that name this
    # run, so another run's cycle may be working meanwhile, here or on GitHub Actions.
    if [ -s "$run_dir/identity" ] && [ -e "$run_dir/cycle.launched" ]; then
      if [ -e "$run_dir/cleanup.done" ]; then
        :
      elif (load_identity && JOB_STATUS="$status" bash "$steps/cleanup.sh") > "$run_dir/cleanup.log" 2>&1; then
        : > "$run_dir/cleanup.done"
      else
        note "Cleanup step failed; see $run_dir/cleanup.log"
        code=1
      fi
      if [ "$mode" = cycle ] && [ -d "$kept" ] && [ ! -e "$run_dir/keep.failed" ] \
        && [ ! -e "$run_dir/friction.done" ]; then
        if (load_identity && GITHUB_SHA="$(cat "$run_dir/base")" sandboxed "$after" bash "$boxed_steps/friction.sh") > "$run_dir/friction.log" 2>&1; then
          : > "$run_dir/friction.done"
        else
          note "Friction notes step failed; see $run_dir/friction.log"
        fi
      fi
    fi
    if [ -d "$kept" ] && [ ! -e "$run_dir/keep.failed" ]; then
      # The scrub needs no network, so its box has none and needs no proxy to start. What it did
      # not pass on stays where a repeat of this phase scrubs it again.
      if ! (SANDBOX_OFFLINE=1 bash "$sandbox" "$after" bash "$boxed_steps/scrub.sh") \
        > "$run_dir/scrub.log" 2>&1 < /dev/null; then
        note "Failed: the scrub did not pass, see $run_dir/scrub.log; run finish again to keep the cycle's files"
        code=1
      elif mv "$kept" "$run_dir/dispatch"; then
        [ ! -f "$run_dir/dispatch/summary.md" ] || cat "$run_dir/dispatch/summary.md" >> "$summary"
        rm -rf "$after" || true
      else
        note "Failed: could not move the cycle's files to $run_dir/dispatch; run finish again"
        code=1
      fi
    fi
    echo "$status" > "$run_dir/status"
    ln -sfn "runs/$RUN_ID" "$state/latest"
    # A run that launched a cycle and has not ended keeps its record, which is all that holds
    # a second cycle back and all that finds the first one's processes.
    find "$state/runs" -mindepth 1 -maxdepth 1 -type d -mtime +"${DISPATCH_KEEP_DAYS:-7}" \
      -print0 2> /dev/null | while IFS= read -r -d '' old; do
      if [ -e "$old/cycle.launched" ]; then
        [ -e "$old/status" ] || continue
        proc_readable || continue
        ! cycle_alive "$old" || continue
      fi
      rm -rf "$old"
    done || true
    result="Run $RUN_ID ended: $status. Files: $run_dir"
    echo "$result" >> "$summary"
    echo "$result"
    exit "$code"
    ;;

  *)
    echo "Unknown phase '$phase'. Phases: identity pregate toolchain ledger credential cycle-start cycle-check postcheck finish" >&2
    exit 2
    ;;
esac
