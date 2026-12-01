#!/usr/bin/env bash
# Run one command of a local dispatch run where the maintainer's account is not in reach. The
# cycle reads public comments and runs with permission prompts off, so whatever its user can
# read, a comment can ask it for.
#
# The command sees the system's programs, the few tools named below, and three folders of its
# run: box/work (its clone), box/home and tmp. The maintainer's home folder, the desktop session, the
# keyring, SSH keys and agents, other checkouts and every local socket are not there. Its
# network holds only the proxy in egress-proxy.mjs. Its processes end when this script does.
#
# Usage: sandbox.sh <run directory> <command> [argument...]
# Env: only the variables in `pass` below reach the command.
# Exit: the command's status, or 1 with a reason when the sandbox cannot start.
set -euo pipefail

die() {
  echo "sandbox: $*" >&2
  exit 1
}

run_dir="$(realpath "${1:?run directory}")"
shift
[ $# -gt 0 ] || die "no command"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for tool in bwrap socat node; do
  command -v "$tool" > /dev/null 2>&1 || die "$tool is not on PATH"
done
# One bind for work and home, so that pnpm can link from its store in home into work.
box="$run_dir/box"
# An earlier command of this run may have put a link here, and a folder made through it would
# be outside the box.
for dir in work home; do
  [ ! -L "$box/$dir" ] || die "$box/$dir is a link"
done
mkdir -p "$box/work" "$box/home" "$run_dir/tmp" "$run_dir/net"

# A launcher that picks an account or checks for updates is not the tool: the binary is.
tool_path() {
  local found=""
  ! command -v mise > /dev/null 2>&1 || found="$(mise which "$1" 2> /dev/null || true)"
  [ -n "$found" ] || found="$(command -v "$1" 2> /dev/null || true)"
  [ -z "$found" ] || realpath "$found"
}
binds=()
path=""
# Binds the folder that holds tool $1 at /tools/$1, when it is outside the system's folders.
add_tool() {
  local name=$1 file=$2
  [ -n "$file" ] && [ -x "$file" ] || die "no $name to run in the sandbox"
  case "$file" in
    /usr/*) return 0 ;;
  esac
  # Node's folder also holds corepack and npm, in lib beside bin.
  if [ "$name" = node ]; then
    binds+=(--ro-bind "$(dirname "$(dirname "$file")")" /tools/node)
    path+="/tools/node/bin:"
  else
    binds+=(--ro-bind "$file" "/tools/$name/$name")
    path+="/tools/$name:"
  fi
}
add_tool node "$(tool_path node)"
add_tool gh "$(tool_path gh)"
for optional in vale jq; do
  file="$(tool_path "$optional")"
  [ -z "$file" ] || add_tool "$optional" "$file"
done
[ -z "${SANDBOX_CLAUDE_BIN:-}" ] || add_tool claude "$(realpath "$SANDBOX_CLAUDE_BIN")"

socket="$run_dir/net/egress.sock"
rm -f "$socket"
exec {keep}> >(exec node "$here/egress-proxy.mjs" "$socket" 2>> "$run_dir/net/refused.log")
for _ in $(seq 1 100); do
  [ ! -S "$socket" ] || break
  sleep 0.1
done
[ -S "$socket" ] || die "the egress proxy did not start"

pass=" GH_TOKEN BIRDBRAIN_AGENT_GH_LOGIN BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES CLAUDE_CODE_OAUTH_TOKEN GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL DISPATCH_HOST DISPATCH_RUN_DIR DISPATCH_RUN_ID DISPATCH_MODEL DISPATCH_EFFORT GITHUB_SHA GITHUB_STEP_SUMMARY RUN_URL RUN_ID STARTED LOGIN TARGET_ISSUE JOB_STATUS "
while IFS= read -r name; do
  case "$pass" in
    *" $name "*) ;;
    *) unset "$name" 2> /dev/null || die "could not drop $name from the environment" ;;
  esac
done < <(compgen -e)
[ -z "${GITHUB_STEP_SUMMARY:-}" ] || export GITHUB_STEP_SUMMARY=/box/work/.dispatch/summary.md
export HOME=/box/home USER=dispatch LOGNAME=dispatch LANG=C.UTF-8 SHELL=/bin/bash TMPDIR=/tmp
export PATH="/box/home/bin:$path/usr/bin:/bin"
export GIT_CONFIG_GLOBAL=/box/home/.gitconfig GIT_TERMINAL_PROMPT=0
export HTTPS_PROXY=http://127.0.0.1:3128 HTTP_PROXY=http://127.0.0.1:3128
export https_proxy="$HTTPS_PROXY" http_proxy="$HTTP_PROXY" NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1
# Not NODE_USE_ENV_PROXY, which doubles the start of every Node process: a test that starts
# hundreds then runs past its limit. A command that needs it sets it.
export ELECTRON_GET_USE_PROXY=1 GLOBAL_AGENT_HTTPS_PROXY="$HTTPS_PROXY"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# mise has no tools in this home, and would try to install them.
mask=()
[ ! -e /usr/bin/mise ] || mask=(--ro-bind /dev/null /usr/bin/mise)
links=()
for dir in bin sbin lib lib64; do
  if [ -L "/$dir" ]; then
    links+=(--symlink "$(readlink "/$dir")" "/$dir")
  elif [ -d "/$dir" ]; then
    links+=(--ro-bind "/$dir" "/$dir")
  fi
done

# Exported functions are not variables, and bash would take one ahead of a program.
while IFS= read -r name; do export -nf "${name?}"; done < <(declare -Fx | sed 's/.* //')

set +e
# Nothing the caller has open reaches the command: an open folder is a way past every bind.
(
  for fd in /proc/self/fd/*; do
    fd="${fd##*/}"
    [ "$fd" -le 2 ] || eval "exec $fd>&-"
  done
  # shellcheck disable=SC2016 # the inner shell expands its own arguments
  exec /usr/bin/bwrap \
    --unshare-user --unshare-all --disable-userns --die-with-parent --new-session --cap-drop ALL --hostname dispatch \
    --ro-bind /usr /usr "${mask[@]}" "${links[@]}" --ro-bind /etc /etc \
    --proc /proc --dev /dev --tmpfs /dev/shm --tmpfs /run --dir /var \
    --bind "$box" /box --bind "$run_dir/tmp" /tmp \
    --ro-bind "$socket" /run/egress.sock "${binds[@]}" --chdir /box/work \
    -- /bin/bash -c 'socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/egress.sock 2> /dev/null & exec "$@"' _ "$@"
)
status=$?
exec {keep}>&-
exit "$status"
