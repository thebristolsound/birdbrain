#!/usr/bin/env bash
# Builds a throwaway repo with one worktree or branch per lane, shims gh with canned PR state,
# and checks what teardown.sh removes and keeps. Exit 1 on any unexpected result.
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
td="$here/teardown.sh"
fx="$(mktemp -d)"
fx="$(cd "$fx" && pwd -P)"
trap 'rm -rf "$fx"' EXIT
# On Windows git reports C:/... for what the shell calls /tmp/..., so the checks compare in
# git's form, and the roots go in the shell's form to prove teardown.sh converts them.
fx_sh="$fx"
if command -v cygpath >/dev/null 2>&1; then fx="$(cygpath -m "$fx")"; fi
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
g() { git -c user.name=t -c user.email=t@t -c commit.gpgsign=false -c core.hooksPath=/dev/null "$@"; }

mkdir -p "$fx/bin" "$fx/trees" "$fx/tmp" "$fx/scratch" "$fx/t3/birdbrain"
git init -q --bare -b main "$fx/origin.git"
g clone -q "$fx/origin.git" "$fx/main" 2>/dev/null
m="$fx/main"
printf 'node_modules/\ndist/\n.preflight/\n' > "$m/.gitignore"
mkdir -p "$m/.serena"; printf '# languages:\n#   bash\nproject_name: "x"\n' > "$m/.serena/project.yml"
echo a > "$m/a.txt"
g -C "$m" add .gitignore .serena/project.yml a.txt && g -C "$m" commit -qm init && g -C "$m" push -q origin main

# tree <dir> <branch>: a worktree on a new branch with one commit of its own
tree() {
  g -C "$m" worktree add -q -b "$2" "$1" main 2>/dev/null
  echo "$2" > "$1/$2.txt"; g -C "$1" add "$2.txt"; g -C "$1" commit -qm "$2"
}
sha() { git -C "$m" rev-parse "refs/heads/$1"; }

tree "$fx/trees/merged" merged;           mkdir -p "$fx/trees/merged/node_modules"; echo x > "$fx/trees/merged/node_modules/x"
tree "$fx/trees/moved" moved;             moved_old="$(sha moved)"
echo more > "$fx/trees/moved/more.txt"; g -C "$fx/trees/moved" add more.txt; g -C "$fx/trees/moved" commit -qm more
tree "$fx/trees/closed" closed
tree "$fx/trees/open" open
tree "$fx/trees/nopr" nopr
tree "$fx/trees/dirty" dirty;             echo u > "$fx/trees/dirty/untracked.txt"
tree "$fx/trees/serena" serena;           printf '# languages:\n#   bash  go\nproject_name: "x"\n' > "$fx/trees/serena/.serena/project.yml"
tree "$fx/trees/serena-real" serena-real; printf 'included_apis: []\n' >> "$fx/trees/serena-real/.serena/project.yml"; echo x >> "$fx/trees/serena-real/a.txt"
tree "$fx/trees/live" live;               g -C "$m" worktree lock --reason "claude agent x (pid $$ start 1)" "$fx/trees/live"
sh -c 'exit 0' & dead=$!; wait "$dead"
tree "$fx/trees/deadlock" deadlock;       g -C "$m" worktree lock --reason "birdbrain test pid=$dead created=now" "$fx/trees/deadlock"
tree "$fx/t3/birdbrain/t3tree" t3tree
tree "$fx/trees/artefacts" artefacts
mkdir -p "$fx/trees/artefacts/.preflight" "$fx/trees/artefacts/dist"
echo v > "$fx/trees/artefacts/.preflight/verification.md"
echo c > "$fx/trees/artefacts/.preflight/check.md"
echo t > "$fx/trees/artefacts/dist/tracked.txt"; g -C "$fx/trees/artefacts" add -f dist/tracked.txt; g -C "$fx/trees/artefacts" commit -qm dist
tree "$fx/trees/viamerge" viamerge
tree "$fx/trees/gone" gone;               rm -rf "$fx/trees/gone"
g -C "$m" worktree add -q --detach "$fx/tmp/scratch" main 2>/dev/null
g -C "$m" worktree add -q --detach "$fx/tmp/orphan" main 2>/dev/null
g -C "$m" worktree add -q --detach "$fx/tmp/own" main 2>/dev/null
g -C "$m" worktree lock --reason "birdbrain conflict pid=$$ created=now" "$fx/tmp/own"
echo o > "$fx/tmp/orphan/o.txt"; g -C "$fx/tmp/orphan" add o.txt; g -C "$fx/tmp/orphan" commit -qm orphan
# The scratch root on disk: a detached tree on a ref, and one at an unreachable commit that
# its own session locked (a preflight tree at a squash-merged PR head, after the branch went).
g -C "$m" worktree add -q --detach "$fx/scratch/home-scratch" main 2>/dev/null
g -C "$m" worktree add -q --detach "$fx/scratch/own-orphan" main 2>/dev/null
g -C "$m" worktree lock --reason "birdbrain preflight pid=$$ created=now" "$fx/scratch/own-orphan"
echo p > "$fx/scratch/own-orphan/p.txt"; g -C "$fx/scratch/own-orphan" add p.txt; g -C "$fx/scratch/own-orphan" commit -qm own-orphan
# The same tree once its session is gone: a dead lock pid, head at an unreachable commit.
g -C "$m" worktree add -q --detach "$fx/scratch/dead-orphan" main 2>/dev/null
g -C "$m" worktree lock --reason "birdbrain preflight pid=$dead created=now" "$fx/scratch/dead-orphan"
echo q > "$fx/scratch/dead-orphan/q.txt"; g -C "$fx/scratch/dead-orphan" add q.txt; g -C "$fx/scratch/dead-orphan" commit -qm dead-orphan
# With no root variables set: T3 Code's default root, its trees beside the scratch root (its
# worktreesDirectory set to ~/worktrees), and a scratch tree under the default scratch root.
mkdir -p "$fx/home/.t3/worktrees/birdbrain" "$fx/home/worktrees/birdbrain/scratch"
tree "$fx/home/.t3/worktrees/birdbrain/t3dflt" t3dflt
tree "$fx/home/worktrees/birdbrain/t3-named" t3named
g -C "$m" worktree add -q --detach "$fx/home/worktrees/birdbrain/scratch/home-dflt" main 2>/dev/null
tree "$fx/trees/incase" incase
g -C "$m" branch br-merged main; g -C "$m" branch br-moved main; g -C "$m" branch br-nopr main
echo s > "$m/a.txt"; g -C "$m" stash push -q -m teardown-fixture

pr() { printf '{"number":%s,"state":"%s","headRefName":"%s","headRefOid":"%s","isCrossRepository":false}' "$1" "$2" "$3" "$4"; }
{
  echo "["
  pr 1 MERGED merged "$(sha merged)"; echo ","
  pr 2 MERGED moved "$moved_old"; echo ","
  pr 3 CLOSED closed "$(sha closed)"; echo ","
  pr 4 OPEN open "$(sha open)"; echo ","
  pr 5 MERGED dirty "$(sha dirty)"; echo ","
  pr 6 MERGED serena "$(sha serena)"; echo ","
  pr 7 MERGED serena-real "$(sha serena-real)"; echo ","
  pr 8 MERGED live "$(sha live)"; echo ","
  pr 9 MERGED deadlock "$(sha deadlock)"; echo ","
  pr 10 MERGED t3tree "$(sha t3tree)"; echo ","
  pr 11 MERGED br-merged "$(sha br-merged)"; echo ","
  pr 12 MERGED br-moved "$moved_old"; echo ","
  pr 13 CLOSED main "$(sha br-merged)"; echo ","
  pr 15 MERGED t3named "$(sha t3named)"; echo ","
  pr 16 MERGED incase "$(sha incase)"; echo ","
  pr 17 MERGED t3dflt "$(sha t3dflt)"; echo ","
  pr 14 OPEN nopr "$(sha nopr)" | sed 's/false/true/'
  echo "]"
} > "$fx/prs.json"
printf '#!/bin/sh\n[ "$1 $2" = "pr list" ] || exit 1\ncat "%s"\n' "$fx/prs.json" > "$fx/bin/gh"
chmod +x "$fx/bin/gh"

run() { (cd "$m" && PATH="$fx_sh/bin:$PATH" HOME="$fx_sh/home" TEARDOWN_T3_ROOT="$fx_sh/t3" TEARDOWN_TMP_ROOT="$fx_sh/tmp" TEARDOWN_SCRATCH_ROOT="$fx_sh/scratch" bash "$td" "$@"); }
# The defaults: only HOME points at the fixture.
run_home() { (cd "$m" && PATH="$fx_sh/bin:$PATH" HOME="$fx_sh/home" TEARDOWN_TMP_ROOT="$fx_sh/tmp" bash "$td" "$@"); }
has_tree() { git -C "$m" worktree list --porcelain | grep -qx "worktree $1"; }
has_branch() { git -C "$m" show-ref --verify --quiet "refs/heads/$1"; }

# Dry run first: it must change nothing.
before="$(git -C "$m" worktree list --porcelain | grep -c '^worktree')"
out="$(run sweep)"; rc=$?
check "dry run exits 0" '[ "$rc" -eq 0 ]'
check "dry run removes nothing" '[ "$(git -C "$m" worktree list --porcelain | grep -c "^worktree")" -eq "$before" ]'
check "dry run says so" 'printf "%s" "$out" | grep -q "dry run: nothing removed"'
check "stash is listed" 'printf "%s" "$out" | grep -q "teardown-fixture"'
check "a cross-repository PR is ignored (nopr reads as no PR)" 'printf "%s" "$out" | grep -E "tree +no-pr +$fx/trees/nopr" >/dev/null'
check "count prints one line" '[ "$(run sweep --count | wc -l)" -eq 1 ]'
check "--older-than demotes fresh trees" 'run sweep --older-than 30 | grep -E "report +tree +merged +$fx/trees/merged .*0d-old" >/dev/null'

# Close refusals and the artefact pass.
run close "$m" >/dev/null 2>&1; rc=$?
check "close refuses the main checkout" '[ "$rc" -eq 1 ]'
mkdir -p "$m/.preflight"; echo c > "$m/.preflight/check.md"
GITHUB_ACTIONS= run close "$m" --artefacts >/dev/null 2>&1; rc=$?
check "--artefacts refuses the main checkout off Actions" '[ "$rc" -eq 1 ] && [ -e "$m/.preflight/check.md" ]'
GITHUB_ACTIONS=true run close "$m" >/dev/null 2>&1; rc=$?
check "close refuses the main checkout on Actions without --artefacts" '[ "$rc" -eq 1 ] && [ -e "$m/.preflight/check.md" ] && has_tree "$m"'
GITHUB_ACTIONS=true run close "$m" --artefacts >/dev/null 2>&1; rc=$?
check "--artefacts on Actions clears the main checkout and keeps it" '[ "$rc" -eq 0 ] && [ ! -e "$m/.preflight/check.md" ] && has_tree "$m" && [ -f "$m/a.txt" ]'
run close "$fx/t3/birdbrain/t3tree" >/dev/null 2>&1; rc=$?
check "close refuses a t3code tree without --t3code" '[ "$rc" -eq 1 ] && has_tree "$fx/t3/birdbrain/t3tree"'
(cd "$fx_sh/trees/merged" && PATH="$fx_sh/bin:$PATH" TEARDOWN_T3_ROOT="$fx_sh/t3" TEARDOWN_TMP_ROOT="$fx_sh/tmp" bash "$td" close) >/dev/null 2>&1; rc=$?
check "close refuses the tree the caller stands in" '[ "$rc" -eq 1 ] && has_tree "$fx/trees/merged"'
run close "$fx/trees/artefacts" --artefacts >/dev/null
check "--artefacts removes an ignored output" '[ ! -e "$fx/trees/artefacts/.preflight/check.md" ]'
check "--artefacts keeps the verification block the stop hook reads" '[ "$(cat "$fx/trees/artefacts/.preflight/verification.md")" = v ]'
check "--artefacts keeps an ignored dir that holds a tracked file" '[ -f "$fx/trees/artefacts/dist/tracked.txt" ]'
check "--artefacts keeps the tree" 'has_tree "$fx/trees/artefacts"'
run close "$fx/trees/open" >/dev/null; rc=$?
check "close refuses an open PR" '[ "$rc" -eq 1 ] && has_tree "$fx/trees/open"'
run close --branch viamerge --merged "$(sha viamerge)" >/dev/null; rc=$?
check "close --branch --merged (the merge.sh call) removes tree and branch" '[ "$rc" -eq 0 ] && ! has_tree "$fx/trees/viamerge" && ! has_branch viamerge'
CLAUDE_PID=1 run close "$fx/tmp/own" >/dev/null; rc=$?
check "close refuses another session's live lock" '[ "$rc" -eq 1 ] && has_tree "$fx/tmp/own"'
CLAUDE_PID=$$ run close "$fx/tmp/own" >/dev/null; rc=$?
check "close lifts its own session's lock (the creation rule)" '[ "$rc" -eq 0 ] && ! has_tree "$fx/tmp/own"'
CLAUDE_PID=1 run close "$fx/scratch/own-orphan" >/dev/null 2>&1; rc=$?
check "close refuses another session's locked detached tree at an unreachable commit" '[ "$rc" -eq 1 ] && has_tree "$fx/scratch/own-orphan"'
check "close --branch with no holder is a no-op" 'run close --branch nosuch | grep -q "no worktree holds nosuch"'
run_home close "$fx/home/.t3/worktrees/birdbrain/t3dflt" >/dev/null 2>&1; rc=$?
check "close refuses a tree under the default t3code root" '[ "$rc" -eq 1 ] && has_tree "$fx/home/.t3/worktrees/birdbrain/t3dflt"'
run_home close --branch t3named --merged "$(sha t3named)" >/dev/null 2>&1; rc=$?
check "close --branch --merged refuses a t3-* tree beside the scratch root" '[ "$rc" -eq 1 ] && has_tree "$fx/home/worktrees/birdbrain/t3-named" && has_branch t3named'
out="$(run_home sweep)"
check "sweep demotes a t3-* tree beside the scratch root" 'printf "%s" "$out" | grep -E "report +tree +merged +$fx/home/worktrees/birdbrain/t3-named .*t3code-tree" >/dev/null'
check "sweep still offers a tree under the default scratch root" 'printf "%s" "$out" | grep -E "apply +tree +detached-scratch +$fx/home/worktrees/birdbrain/scratch/home-dflt" >/dev/null'
if command -v cygpath >/dev/null 2>&1; then
  # Git keeps the disk's case; pwd keeps the case the caller typed.
  out="$(cd "$(cygpath -m "$fx_sh/trees/incase" | tr '[:lower:]' '[:upper:]')" && PATH="$fx_sh/bin:$PATH" HOME="$fx_sh/home" bash "$td" close "$fx/trees/incase" 2>&1)"; rc=$?
  check "close refuses the caller's tree when the caller's path differs in case" '[ "$rc" -eq 1 ] && printf "%s" "$out" | grep -q in-use && has_tree "$fx/trees/incase"'
else
  echo "skip close refuses the caller's tree when the caller's path differs in case: not Windows"
fi

# Apply.
run sweep --apply >/dev/null; rc=$?
check "apply exits 0" '[ "$rc" -eq 0 ]'
check "merged clean: tree removed (ignored node_modules does not block)" '! has_tree "$fx/trees/merged" && [ ! -d "$fx/trees/merged" ]'
check "merged clean: branch deleted" '! has_branch merged'
check "merged, tip moved: tree removed, branch kept" '! has_tree "$fx/trees/moved" && has_branch moved'
check "closed unmerged: tree removed, branch kept" '! has_tree "$fx/trees/closed" && has_branch closed'
check "open PR: kept" 'has_tree "$fx/trees/open"'
check "no PR: kept" 'has_tree "$fx/trees/nopr" && has_branch nopr'
check "dirty: kept" 'has_tree "$fx/trees/dirty" && [ -f "$fx/trees/dirty/untracked.txt" ]'
check "serena drift alone: removed" '! has_tree "$fx/trees/serena"'
check "serena drift plus another change: kept" 'has_tree "$fx/trees/serena-real"'
check "live lock: kept" 'has_tree "$fx/trees/live"'
check "dead lock: removed" '! has_tree "$fx/trees/deadlock"'
check "t3code tree: kept without --t3code" 'has_tree "$fx/t3/birdbrain/t3tree"'
check "t3-* tree beside the scratch root: kept without --t3code" 'has_tree "$fx/home/worktrees/birdbrain/t3-named"'
check "gone directory: pruned" '! has_tree "$fx/trees/gone"'
check "detached scratch under the tmp root: removed" '! has_tree "$fx/tmp/scratch"'
check "detached with an unreachable commit: kept" 'has_tree "$fx/tmp/orphan"'
check "detached scratch under the home-disk root: removed" '! has_tree "$fx/scratch/home-scratch"'
check "live-locked detached scratch tree: kept by the sweep" 'has_tree "$fx/scratch/own-orphan"'
check "dead-locked detached scratch tree at an unreachable commit: removed" '! has_tree "$fx/scratch/dead-orphan"'
CLAUDE_PID=$$ run close "$fx/scratch/own-orphan" >/dev/null; rc=$?
check "close removes its own session's clean detached tree at an unreachable commit" '[ "$rc" -eq 0 ] && ! has_tree "$fx/scratch/own-orphan"'
check "branch, merged at the PR head: deleted" '! has_branch br-merged'
check "branch, merged but tip moved: kept" 'has_branch br-moved'
check "branch, no PR: kept" 'has_branch br-nopr'
check "main: kept despite a PR from it" 'has_branch main'
check "stash untouched" 'git -C "$m" stash list | grep -q teardown-fixture'

run sweep --apply --t3code >/dev/null
check "t3code tree: removed with --t3code" '! has_tree "$fx/t3/birdbrain/t3tree" && ! has_branch t3tree'
check "t3-* tree beside the scratch root: removed with --t3code" '! has_tree "$fx/home/worktrees/birdbrain/t3-named"'

# Off Windows (WSL), git lists a Windows-registered tree as Q:/... and prunable. Git 2.48 and
# later resolve such a gitdir as relative on Linux, so a git shim prints the record the way
# git 2.43 under WSL does, and logs any prune or remove the script runs.
real_git="$(command -v git)"
cat > "$fx/bin/git" <<EOF
#!/bin/sh
case " \$* " in
  *" worktree list --porcelain "*)
    "$real_git" "\$@" || exit
    [ -f "$fx/wsl-record" ] && cat "$fx/wsl-record"
    exit 0 ;;
  *" worktree prune "* | *" worktree remove "*) echo "\$*" >> "$fx/git-acts.log" ;;
esac
exec "$real_git" "\$@"
EOF
chmod +x "$fx/bin/git"
g -C "$m" branch winpath main
printf 'worktree Q:/teardown-fixture/winpath\nHEAD %s\nbranch refs/heads/winpath\nprunable gitdir file points to non-existent location\n\n' "$(sha winpath)" > "$fx/wsl-record"
# A gone tree beside it, at a root-relative path so it is not a drive path on Windows either.
tree "$fx/trees/gone2" gone2
printf '/teardown-fixture/gone2/.git\n' > "$(git -C "$fx/trees/gone2" rev-parse --absolute-git-dir)/gitdir"
rm -rf "$fx/trees/gone2"
rm -f "$fx/git-acts.log"
out="$(TEARDOWN_HOST_OS=Linux run sweep)"
check "off Windows, a drive-letter tree is a report lane" 'printf "%s" "$out" | grep -E "report +tree +windows-path +Q:/teardown-fixture/winpath" >/dev/null'
out="$(TEARDOWN_HOST_OS=Linux run close --branch winpath --merged "$(sha winpath)" 2>&1)"; rc=$?
check "off Windows, close refuses a drive-letter tree" '[ "$rc" -eq 1 ] && printf "%s" "$out" | grep -q "cannot see Windows trees" && [ ! -e "$fx/git-acts.log" ] && has_branch winpath'
out="$(TEARDOWN_HOST_OS=Linux run sweep --apply 2>&1)"; rc=$?
check "off Windows, sweep --apply refuses to prune beside a drive-letter tree" '[ "$rc" -eq 1 ] && printf "%s" "$out" | grep -q "refused to prune" && [ ! -e "$fx/git-acts.log" ] && has_tree "/teardown-fixture/gone2" && has_branch winpath'
# Git 2.48 and later read the drive path as relative to the tree's own record folder.
new_form="/teardown-fixture/repo/.git/worktrees/winpath/Q:/teardown-fixture/winpath"
printf 'worktree %s
HEAD %s
branch refs/heads/winpath
prunable gitdir file points to non-existent location

' "$new_form" "$(sha winpath)" > "$fx/wsl-record"
out="$(TEARDOWN_HOST_OS=Linux run sweep)"
check "off Windows, a drive-letter tree in the git 2.48 form is a report lane" 'printf "%s" "$out" | grep -E "report +tree +windows-path +$new_form" >/dev/null'
out="$(TEARDOWN_HOST_OS=Linux run close --branch winpath --merged "$(sha winpath)" 2>&1)"; rc=$?
check "off Windows, close refuses a drive-letter tree in the git 2.48 form" '[ "$rc" -eq 1 ] && printf "%s" "$out" | grep -q "cannot see Windows trees" && [ ! -e "$fx/git-acts.log" ] && has_branch winpath'
out="$(TEARDOWN_HOST_OS=Linux run sweep --apply 2>&1)"; rc=$?
check "off Windows, sweep --apply refuses to prune beside a tree in the git 2.48 form" '[ "$rc" -eq 1 ] && printf "%s" "$out" | grep -q "refused to prune" && [ ! -e "$fx/git-acts.log" ] && has_tree "/teardown-fixture/gone2" && has_branch winpath'
# A tree registered from Windows at a WSL network path lists at that path, with any git.
# Windows ignores case in the host name and git records the path as typed.
for net_form in "//wsl.localhost/Ubuntu/teardown-fixture/winpath" '//wsl$/Ubuntu/teardown-fixture/winpath' \
  "//WSL.LOCALHOST/Ubuntu/teardown-fixture/winpath" '//WSL$/Ubuntu/teardown-fixture/winpath'; do
  printf 'worktree %s
HEAD %s
branch refs/heads/winpath
prunable gitdir file points to non-existent location

' "$net_form" "$(sha winpath)" > "$fx/wsl-record"
  out="$(TEARDOWN_HOST_OS=Linux run sweep)"
  check "off Windows, a tree at $net_form is a report lane" 'printf "%s" "$out" | grep -F "$net_form" | grep -E "report +tree +windows-path" >/dev/null'
  out="$(TEARDOWN_HOST_OS=Linux run sweep --apply 2>&1)"; rc=$?
  check "off Windows, sweep --apply refuses to prune beside a tree at $net_form" '[ "$rc" -eq 1 ] && printf "%s" "$out" | grep -q "refused to prune" && [ ! -e "$fx/git-acts.log" ] && has_tree "/teardown-fixture/gone2" && has_branch winpath'
done
rm -f "$fx/wsl-record"
run sweep --apply >/dev/null 2>&1
check "with no drive-letter tree listed, sweep --apply prunes the gone tree" '! has_tree "/teardown-fixture/gone2" && grep -q "worktree prune" "$fx/git-acts.log"'

echo "$fails failure(s)"
[ "$fails" -eq 0 ]
