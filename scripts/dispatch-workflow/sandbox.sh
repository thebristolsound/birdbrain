#!/usr/bin/env bash
# Run one command of a local dispatch run where the maintainer's account is not in reach. The
# cycle reads public comments and runs with permission prompts off, so whatever its user can
# read, a comment can ask it for.
#
# The command sees the system's programs, the few tools named below, the steps of this checkout
# at /steps, and three folders of its run: box/work (its clone), box/home and tmp. The
# maintainer's home folder, the desktop session and its secret store, SSH keys and agents, other
# checkouts and every local socket but the proxy's are not there. The kernel's own keyrings
# are, as for any process of this account. Its network holds only the proxy in
# egress-proxy.mjs, or nothing at all with SANDBOX_OFFLINE=1. Its processes end when this
# script does.
#
# Usage: sandbox.sh <run directory> <command> [argument...]
# Env: of the caller's variables, only those in `pass` below reach the command, and
#      DISPATCH_RUN_DIR keeps its last part only: the rest is a path of the maintainer's. This
#      script sets the others the command sees, such as HOME, PATH and the proxy's.
#      SANDBOX_CLAUDE_BIN names a Claude binary to bring in, and SANDBOX_OFFLINE=1 starts the
#      command with no network.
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
repo="$(cd "$here/../.." && pwd)"
# One bind for work and home, so that pnpm can link from its store in home into work.
box="$run_dir/box"
# An earlier command of this run may have put a link here, and a folder made through it would
# be outside the box.
for dir in work home; do
  [ ! -L "$box/$dir" ] || die "$box/$dir is a link"
done
mkdir -p "$box/work" "$box/home" "$run_dir/tmp" "$run_dir/net"
# The account and the machine get names of their own. The mount table in /proc still shows where
# the run's folders are on this machine.
printf 'dispatch:x:%s:%s::/box/home:/bin/bash\n' "$(id -u)" "$(id -g)" > "$run_dir/net/passwd"
printf 'dispatch:x:%s:\n' "$(id -g)" > "$run_dir/net/group"
echo dispatch > "$run_dir/net/hostname"
printf '127.0.0.1 localhost dispatch\n::1 localhost\n' > "$run_dir/net/hosts"

# A launcher that picks an account or checks for updates is not the tool: the binary is. mise's
# own shims resolve to mise, which has no tools in the sandbox.
tool_path() {
  local found=""
  ! command -v mise > /dev/null 2>&1 || found="$(mise which "$1" 2> /dev/null || true)"
  [ -n "$found" ] || found="$(command -v "$1" 2> /dev/null || true)"
  [ -n "$found" ] || return 0
  found="$(realpath "$found")"
  [ "${found##*/}" = mise ] || echo "$found"
}
binds=()
path=""
# Puts the one file $2 on the sandbox's PATH as $1. Nothing else of its folder comes with it: a
# folder found from where a program lives could be the maintainer's home.
add_tool() {
  local name=$1 file=$2
  [ -n "$file" ] && [ -x "$file" ] || die "no $name to run in the sandbox"
  case "$file" in
    /usr/*) binds+=(--symlink "$file" "/tools/bin/$name") ;;
    *) binds+=(--ro-bind "$file" "/tools/bin/$name") ;;
  esac
  path="/tools/bin:"
}
bwrap="$(tool_path bwrap)"
node="$(tool_path node)"
[ -n "$bwrap" ] || die "bwrap is not on PATH"
add_tool node "$node"
offline="${SANDBOX_OFFLINE:-}"
if [ -z "$offline" ]; then
  add_tool socat "$(tool_path socat)"
  add_tool gh "$(tool_path gh)"
fi
for optional in vale jq; do
  file="$(tool_path "$optional")"
  [ -z "$file" ] || add_tool "$optional" "$file"
done
[ -z "${SANDBOX_CLAUDE_BIN:-}" ] || add_tool claude "$(realpath "$SANDBOX_CLAUDE_BIN")"
# The package managers Node ships beside itself, each its own folder.
modules="$(dirname "$(dirname "$node")")/lib/node_modules"
[ -f "$modules/corepack/dist/corepack.js" ] || die "no corepack beside $node"
binds+=(--ro-bind "$modules/corepack" /tools/lib/corepack
  --symlink /tools/lib/corepack/dist/corepack.js /tools/bin/corepack
  --symlink /tools/lib/corepack/dist/pnpm.js /tools/bin/pnpm)
if [ -f "$modules/npm/bin/npm-cli.js" ]; then
  binds+=(--ro-bind "$modules/npm" /tools/lib/npm
    --symlink /tools/lib/npm/bin/npm-cli.js /tools/bin/npm --symlink /tools/lib/npm/bin/npx-cli.js /tools/bin/npx)
fi
# The steps of this checkout, read-only.
for dir in .github/scripts .claude/skills/post-comment .claude/skills/post-pr-body; do
  [ ! -d "$repo/$dir" ] || binds+=(--ro-bind "$repo/$dir" "/steps/$dir")
done

# The command runs behind a relay to the proxy, or directly when the box has no network.
run=("$@")
net=()
if [ -z "$offline" ]; then
  socket="$run_dir/net/egress.sock"
  rm -f "$socket"
  exec {keep}> >(exec "$node" "$here/egress-proxy.mjs" "$socket" 2>> "$run_dir/net/refused.log")
  for _ in $(seq 1 100); do
    [ ! -S "$socket" ] || break
    sleep 0.1
  done
  [ -S "$socket" ] || die "the egress proxy did not start"
  net=(--ro-bind "$socket" /run/egress.sock)
  # shellcheck disable=SC2016 # the inner shell expands its own arguments
  run=(/bin/bash -c '/tools/bin/socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/egress.sock 2> /dev/null &
    for _ in $(seq 1 100); do (: < /dev/tcp/127.0.0.1/3128) 2> /dev/null && exec "$@"; sleep 0.05; done
    echo "sandbox: the network relay did not start" >&2; exit 1' _ "$@")
fi

pass=" GH_TOKEN BIRDBRAIN_AGENT_GH_LOGIN BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES CLAUDE_CODE_OAUTH_TOKEN GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL DISPATCH_HOST GITHUB_REPOSITORY DISPATCH_RUN_DIR DISPATCH_RUN_ID DISPATCH_MODEL DISPATCH_EFFORT GITHUB_SHA GITHUB_STEP_SUMMARY RUN_URL RUN_ID STARTED LOGIN TARGET_ISSUE JOB_STATUS "
while IFS= read -r name; do
  case "$pass" in
    *" $name "*) ;;
    *) unset "$name" 2> /dev/null || die "could not drop $name from the environment" ;;
  esac
done < <(compgen -e)
[ -z "${GITHUB_STEP_SUMMARY:-}" ] || export GITHUB_STEP_SUMMARY=/box/work/.dispatch/summary.md
export HOME=/box/home USER=dispatch LOGNAME=dispatch LANG=C.UTF-8 SHELL=/bin/bash TMPDIR=/tmp
# The box's own folder last, so that nothing left there runs in place of a tool.
export PATH="$path/usr/bin:/bin:/box/home/bin"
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
# bash also hands on environment entries whose names are not variables, which the filter above
# never sees, so the command starts from an empty environment that holds only what is left.
clean=()
while IFS= read -r name; do clean+=("$name=${!name}"); done < <(compgen -e)

# What programs read to run, and no more of /etc: other files name the account and its home.
etc=()
for entry in ssl ca-certificates ca-certificates.conf pki crypto-policies ld.so.cache ld.so.conf \
  ld.so.conf.d alternatives nsswitch.conf localtime fonts mime.types protocols services os-release; do
  [ ! -e "/etc/$entry" ] || etc+=(--ro-bind "/etc/$entry" "/etc/$entry")
done
for entry in passwd group hostname hosts; do
  etc+=(--ro-bind "$run_dir/net/$entry" "/etc/$entry")
done

set +e
# Nothing the caller has open reaches the command: an open folder is a way past every bind.
(
  for fd in /proc/self/fd/*; do
    fd="${fd##*/}"
    [ "$fd" -le 2 ] || eval "exec $fd>&-"
  done
  exec env -i "${clean[@]}" "$bwrap" \
    --unshare-user --unshare-all --disable-userns --die-with-parent --new-session --cap-drop ALL --hostname dispatch \
    --ro-bind /usr /usr "${mask[@]}" "${links[@]}" "${etc[@]}" \
    --setenv DISPATCH_RUN_DIR "/runs/${run_dir##*/}" \
    --proc /proc --dev /dev --tmpfs /dev/shm --tmpfs /run --dir /var \
    --bind "$box" /box --bind "$run_dir/tmp" /tmp \
    "${net[@]}" "${binds[@]}" --chdir /box/work -- "${run[@]}"
)
status=$?
[ -z "${keep:-}" ] || exec {keep}>&-
exit "$status"
