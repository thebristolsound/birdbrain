#!/bin/bash
#
# SessionStart hook.
#
# Remote (Claude Code on the web, CLAUDE_CODE_REMOTE=true): brings a fresh container up
# to the state the agent contracts already assume — Node 24 on PATH, the `gh` CLI,
# and dependencies installed so `pnpm test` and `pnpm lint` run without
# per-session improvisation.
#
# Local: only pins Node. A mise-activated interactive shell bakes its *resolved* tool
# dirs (e.g. installs/node/lts/bin — the global default) into PATH ahead of the shims,
# and Claude Code's non-interactive tool shells inherit that PATH without ever re-running
# mise's prompt hook. The repo's .mise.toml pin therefore silently loses to whatever Node
# the launching shell had active. Prepending the pinned Node here makes the pin win.
#
# Idempotent and non-interactive: safe to re-run, never prompts.

set -euo pipefail

PROJECT_DIR="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"

log() { echo "[session-start] $*"; }

# Persist a line into the session environment. CLAUDE_ENV_FILE is not guaranteed to
# be set (e.g. when this script is run by hand to validate it), hence the guard.
persist_env() {
  if [ -n "${CLAUDE_ENV_FILE:-}" ]; then
    echo "$1" >> "$CLAUDE_ENV_FILE"
  fi
}

# ---------------------------------------------------------------------------
# 0. Refresh git refs — must run before anything else
# ---------------------------------------------------------------------------
# Every agent contract computes its diff base and completion controls against
# origin/main: the implementer's evidence-affecting path gate, the reviewer's
# touched-path backstop and commit-trailer check, and the dispatch skill's
# completion controls. Nothing else in the repo updates that ref — the implementer
# fetches before *pushing*, which is after the base has already been used (#479).
#
# A stale origin/main fails silently: the commands succeed and report a clean
# result computed against an old ref. Because contracts use three-dot
# (origin/main...HEAD) the merge base only moves *earlier*, so the usual outcome
# is extra paths rather than missing ones — but a path that became
# evidence-affecting since the last fetch is matched against a stale include list,
# and that direction is a false negative on the evidence gate.
#
# Refs live on the common .git and are shared by every worktree, so one fetch here
# repairs every concurrent session.
#
# Bounded and never fatal. An unbounded network call at session start is its own
# hang risk, and a session must still start offline — so this warns rather than
# blocks, and the warning names what is no longer trustworthy.
fetch_refs() {
  command -v git >/dev/null 2>&1 || { log "WARNING: git not on PATH; refs not refreshed"; return; }
  git -C "$PROJECT_DIR" rev-parse --git-dir >/dev/null 2>&1 || {
    log "WARNING: $PROJECT_DIR is not a git repo; refs not refreshed"; return; }

  local before after
  before="$(git -C "$PROJECT_DIR" rev-parse --quiet --verify origin/main || echo none)"

  if timeout 30 git -C "$PROJECT_DIR" fetch --prune --quiet origin 2>/dev/null; then
    after="$(git -C "$PROJECT_DIR" rev-parse --quiet --verify origin/main || echo none)"
    if [ "$before" = "$after" ]; then
      log "refs up to date (origin/main ${after:0:8})"
    else
      log "refs updated: origin/main ${before:0:8} -> ${after:0:8}"
    fi
  else
    log "WARNING: git fetch failed or timed out. origin/main is ${before:0:8} and may be stale."
    log "         The evidence-affecting path gate and the reviewer's touched-path"
    log "         backstop are computed against it — re-run 'git fetch --prune origin'"
    log "         before trusting either (#479)."
    return
  fi

  # Fast-forward the local main branch without checking it out, so a prompt that
  # says "diff against main" is not silently working from a stale ref. Refuses
  # harmlessly if main is ever checked out in a worktree, hence the guard.
  if git -C "$PROJECT_DIR" show-ref --quiet --verify refs/heads/main; then
    if ! timeout 30 git -C "$PROJECT_DIR" fetch --quiet origin main:main 2>/dev/null; then
      log "NOTE: local 'main' not fast-forwarded (checked out in a worktree, or diverged)."
      log "      Contracts use origin/main, which is current; bare 'main' may not be."
    fi
  fi
}

fetch_refs

# Kilo sets shell PATH through its plugin and only needs the shared ref refresh here.
if [ "${1:-}" = --refs-only ]; then exit 0; fi

# Report whether the machine account's token (ADR-0027) is available, so a session reads the
# fact instead of recalling it from memory that can go stale (#1774). Sourced the way the
# dispatch routine loads it, in a subshell with output discarded so neither the token nor a
# malformed file can leak or fail the session. Never prints the token.
report_agent_token() {
  local env_file="$HOME/.config/birdbrain-agent/env"
  if [ ! -f "$env_file" ]; then
    log "machine-account token: unavailable ($env_file not found)"
  elif (unset BIRDBRAIN_AGENT_GH_TOKEN; set +eu; . "$env_file" >/dev/null 2>&1
        [ -n "${BIRDBRAIN_AGENT_GH_TOKEN:-}" ]) </dev/null 2>/dev/null; then
    log "machine-account token: available ($env_file sets BIRDBRAIN_AGENT_GH_TOKEN)"
  else
    log "machine-account token: unavailable ($env_file does not set BIRDBRAIN_AGENT_GH_TOKEN)"
  fi
}

report_agent_token

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  # Pinned Node and Vale, resolved without installing anything: through mise, or from the
  # per-user cache scripts/setup-worktree.sh fills on a host without mise. Never fatal.
  tools_status=0
  tool_path="$(bash "$PROJECT_DIR/scripts/install-tools.sh" --no-install 2>/dev/null)" || tools_status=$?
  if [ -n "$tool_path" ]; then
    export PATH="$tool_path:$PATH"
    persist_env "export PATH=\"$tool_path:\$PATH\""
  fi
  log "pinned tools: node $(node --version 2>/dev/null || echo missing)," \
    "vale $( (vale --version 2>/dev/null || echo missing) | sed 's/^vale version //')"
  if [ "$tools_status" != 0 ]; then
    log "WARNING: the pinned Node or Vale, pnpm, or Vale's Google style is missing, so checks may"
    log "         run another version or skip prose. Run scripts/setup-worktree.sh."
  fi
  # Measurement only (ADR-0029): how much the teardown skill could reclaim. Bounded, never fatal.
  TEARDOWN="$PROJECT_DIR/.claude/skills/teardown/scripts/teardown.sh"
  if [ -x "$TEARDOWN" ]; then
    (cd "$PROJECT_DIR" && timeout 15 "$TEARDOWN" sweep --count 2>/dev/null) || log "teardown count skipped (timed out or failed)"
  fi
  # A PR with the `merge` label and no check still running should be merging. One sat BLOCKED
  # with green checks until the maintainer noticed by hand, so name each one here with its
  # merge state and any failed check. Bounded, never fatal, silent when gh cannot answer.
  if command -v gh >/dev/null 2>&1; then
    # shellcheck disable=SC2016 # $failed is a jq variable, not a shell one
    (cd "$PROJECT_DIR" && timeout 15 gh pr list --label merge --state open \
      --json number,title,mergeStateStatus,autoMergeRequest,statusCheckRollup --jq '
        .[]
        | select([.statusCheckRollup[]
            | select(if .__typename == "StatusContext" then (.state == "PENDING" or .state == "EXPECTED")
                     else .status != "COMPLETED" end)] | length == 0)
        | ([.statusCheckRollup[]
            | select(.conclusion == "FAILURE" or .conclusion == "TIMED_OUT"
                     or .state == "FAILURE" or .state == "ERROR")
            | .name // .context] | unique) as $failed
        | "#\(.number) is \(.mergeStateStatus), auto-merge \(if .autoMergeRequest then "on" else "off" end)"
          + "\(if ($failed | length) > 0 then ", failed: \($failed | join(", "))" else "" end): \(.title)"
      ' 2>/dev/null) | while IFS= read -r line; do
      log "NOTE: merge-labelled PR not merging, no checks running: $line"
    done || true
  fi
  # A t3code worktree gets dependencies from scripts/setup-worktree.sh at creation. When that
  # did not run, the first failure is a posting check reporting a missing linter, so say it here.
  if [ ! -d "$PROJECT_DIR/node_modules" ]; then
    log "WARNING: node_modules is missing. Run scripts/setup-worktree.sh before lint, test or commit."
  elif [ -f "$PROJECT_DIR/node_modules/.pnpm/lock.yaml" ] \
    && ! cmp -s "$PROJECT_DIR/pnpm-lock.yaml" "$PROJECT_DIR/node_modules/.pnpm/lock.yaml"; then
    # pnpm keeps a copy of the lockfile it installed there; a difference means main moved a
    # dependency after this tree's last install, and tests fail on a missing package.
    log "WARNING: pnpm-lock.yaml changed since the last install. Run pnpm install --frozen-lockfile."
  fi
  exit 0
fi

# ---------------------------------------------------------------------------
# 1. Node 24
# ---------------------------------------------------------------------------
# The repo pins Node 24 (.nvmrc, .mise.toml, CI's node-version-file), the same major
# Electron bundles for the test runner. engines.node is only a floor, so check the
# major here rather than trusting whatever Node the image put first on PATH.
#
# The remote image has shipped several Nodes under /opt (node20, node22) with one
# earlier on PATH than the pin. Prepending is usually all that is needed.
# pnpm's shebang is `#!/usr/bin/env node`, so it follows PATH and runs under whichever
# Node wins here — no separate pnpm install is required.

find_node24() {
  local candidate
  for candidate in /opt/node24/bin "$HOME"/.nvm/versions/node/v24.*/bin; do
    if [ -x "$candidate/node" ] && [[ "$("$candidate/node" --version 2>/dev/null)" == v24.* ]]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

if ! NODE24_BIN="$(find_node24)"; then
  log "Node 24 not present in the image; downloading from nodejs.org"
  NODE24_VERSION="$(curl -fsSL --max-time 60 https://nodejs.org/dist/latest-v24.x/ \
    | grep -oE 'node-v24\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz' | head -1 | sed -E 's/node-(v[0-9.]+)-.*/\1/')"
  curl -fsSL --max-time 300 \
    "https://nodejs.org/dist/${NODE24_VERSION}/node-${NODE24_VERSION}-linux-x64.tar.xz" \
    -o /tmp/node24.tar.xz
  mkdir -p /opt/node24
  tar -xJf /tmp/node24.tar.xz -C /opt/node24 --strip-components=1
  rm -f /tmp/node24.tar.xz
  NODE24_BIN=/opt/node24/bin
fi

export PATH="$NODE24_BIN:$PATH"
persist_env "export PATH=\"$NODE24_BIN:\$PATH\""
log "node $(node --version), pnpm $(pnpm --version 2>/dev/null || echo 'missing')"

# ---------------------------------------------------------------------------
# 2. gh CLI
# ---------------------------------------------------------------------------
# .claude/settings.json allowlists a dozen `gh` commands and the dispatch skill and
# agent contracts are written against gh, but the remote image does not ship it.
#
# Prefer GitHub's own apt repo (current release) and fall back to the Ubuntu archive
# (older, but always reachable). Never fatal: a transient apt failure must not block
# every session from starting. GH_TOKEN is already exported by the environment, so no
# `gh auth login` step is needed.
#
# NOTE: installing gh does not make every gh command work here — see the GraphQL
# limitation documented in docs/agents/github-access.md.

install_gh() {
  install -d -m 0755 /etc/apt/keyrings
  if curl -fsSL --max-time 60 https://cli.github.com/packages/githubcli-archive-keyring.gpg \
       -o /etc/apt/keyrings/githubcli-archive-keyring.gpg; then
    chmod 0644 /etc/apt/keyrings/githubcli-archive-keyring.gpg
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list
    # Refresh only this source; a full `apt-get update` is slow and unnecessary.
    if apt-get update -qq \
         -o Dir::Etc::sourcelist=/etc/apt/sources.list.d/github-cli.list \
         -o Dir::Etc::sourceparts=/dev/null \
         -o APT::Get::List-Cleanup=0 >/dev/null 2>&1 \
       && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq gh >/dev/null 2>&1; then
      return 0
    fi
    log "GitHub apt repo failed; falling back to the Ubuntu archive"
    rm -f /etc/apt/sources.list.d/github-cli.list
  fi
  apt-get update -qq >/dev/null 2>&1 || true
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq gh >/dev/null 2>&1
}

if command -v gh >/dev/null 2>&1; then
  log "gh already installed ($(gh --version | head -1))"
elif install_gh && command -v gh >/dev/null 2>&1; then
  log "installed $(gh --version | head -1)"
else
  log "WARNING: gh install failed. Use the GitHub MCP tools instead this session."
fi

# ---------------------------------------------------------------------------
# 3. Vale
# ---------------------------------------------------------------------------
# .claude/hooks/vale-prose.sh blocks an edit that breaks the writing guide, but it passes
# when Vale is absent, so a container without Vale has no prose gate at all. The remote
# image has no mise; scripts/install-tools.sh installs the pinned release into the user cache
# and syncs the Google style. It also resolves the Node found above and provides pnpm through
# corepack when the image has none. Never fatal.

vale_status=0
# The installer logs to stderr; its lines are repeated on stdout below, where this hook reports.
vale_err="$(mktemp)"
vale_path="$(bash "$PROJECT_DIR/scripts/install-tools.sh" 2>"$vale_err")" || vale_status=$?
while IFS= read -r line; do log "$line"; done <"$vale_err"
rm -f "$vale_err"
if [ -n "$vale_path" ]; then
  export PATH="$vale_path:$PATH"
  persist_env "export PATH=\"$vale_path:\$PATH\""
fi
if [ "$vale_status" = 0 ]; then
  log "$(vale --version)"
else
  log "WARNING: the installer reported a missing tool (its 'missing:' line above). Without Vale or"
  log "         its Google style, the prose hook passes every Markdown edit this session."
fi

# ---------------------------------------------------------------------------
# 4. Project dependencies
# ---------------------------------------------------------------------------
# Plain `install` rather than `--frozen-lockfile`, so the container's cached state is
# reused across sessions. postinstall runs scripts/ensure-electron.mjs (the backstop
# for the silent-extract-failure above) and scripts/rebuild-native.mjs (better-sqlite3).

cd "$PROJECT_DIR"
log "installing dependencies"
pnpm install

# Fatal, unlike the gh failure above. A missing Electron binary is the silent-extract
# failure this hook exists to catch, and it does not fail loudly on its own: `pnpm test`
# runs vitest *through* Electron, so a broken runtime produces a confusing error rather
# than an obviously-absent dependency. Reporting "ready" here would hand the session a
# verify loop whose results cannot be trusted, which is worse than refusing to start.
if [ ! -x node_modules/electron/dist/electron ]; then
  log "FATAL: node_modules/electron/dist/electron is missing after install."
  log "       pnpm test runs vitest through Electron, so its results would be meaningless."
  log "       Check 'node --version' is 24.x, then re-run 'pnpm install'."
  exit 1
fi
log "electron binary present"

log "ready"
