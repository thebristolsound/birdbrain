#!/usr/bin/env bash
# PreToolUse hook on Bash: blocks adding the `merge`, `approved`, `break-glass` or `queued` label
# through gh or agh. Only the maintainer applies those labels (docs/agents/triage-labels.md,
# ADR-0028, ADR-0041, ADR-0057); an agent applied `merge` by mistake during the 2026-10-08 sweep
# (#1775). The dispatch pre-gate takes off a `queued` another account added, but an agent on the
# maintainer's machine uses the maintainer's account.
# Override, only when the maintainer asked for the label in this session: put
# BIRDBRAIN_MAINTAINER_LABEL_OK=1 directly before each gh or agh command that adds it.
# Hook exit codes: 0 allows the command, 2 blocks it and feeds stderr back to the agent.
set -u

input="$(cat)"
printf '%s' "$input" | node -e '
const fs = require("fs")
let j = {}
try { j = JSON.parse(fs.readFileSync(0, "utf8")) } catch {}
const cmd = (j.tool_input && j.tool_input.command) || ""
const cwd = j.cwd || process.cwd()
const guarded = new Set(["merge", "approved", "break-glass", "queued"])

// Shell-ish tokenizer: quotes, backslashes, and separators (; & | newline) as their own tokens.
function tokenize(s) {
  const out = []
  let cur = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === "\x27") {
      const e = s.indexOf("\x27", i + 1)
      const end = e < 0 ? s.length : e
      cur = (cur ?? "") + s.slice(i + 1, end)
      i = end
    } else if (c === "\"") {
      i++
      let v = ""
      while (i < s.length && s[i] !== "\"") {
        if (s[i] === "\\" && i + 1 < s.length) i++
        v += s[i++]
      }
      cur = (cur ?? "") + v
    } else if (c === "\\" && i + 1 < s.length) {
      if (s[i + 1] !== "\n") cur = (cur ?? "") + s[i + 1]
      i++
    } else if (/[;&|\n()]/.test(c)) {
      if (cur !== null) out.push(cur), (cur = null)
      out.push(";")
    } else if (/\s/.test(c)) {
      if (cur !== null) out.push(cur), (cur = null)
    } else {
      cur = (cur ?? "") + c
    }
  }
  if (cur !== null) out.push(cur)
  return out
}

const segments = [[]]
for (const t of tokenize(cmd)) {
  if (t === ";") segments.push([])
  else segments[segments.length - 1].push(t)
}

const OK = "BIRDBRAIN_MAINTAINER_LABEL_OK=1"
const names = (v) => v.split(",").map((x) => x.trim().toLowerCase())
const hits = []
// The override counts as an assignment before the command, or an earlier export. The same text
// inside a title or a body is not an override.
let exported = false

// gh accepts -R and --repo before its command words. Past those words the tokens stay as they are.
function withoutRepoFlag(args) {
  const words = []
  let i = 0
  for (; i < args.length && words.length < 2; i++) {
    if (args[i] === "-R" || args[i] === "--repo") i++
    else if (!/^(-R.|--repo=)/.test(args[i])) words.push(args[i])
  }
  return [...words, ...args.slice(i)]
}

for (let seg of segments) {
  if (seg[0] === "export") {
    if (seg.includes(OK)) exported = true
    continue
  }
  let override = exported
  while (seg.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[0]) || ["env", "command", "exec", "sudo"].includes(seg[0]))) {
    if (seg[0] === OK) override = true
    seg = seg.slice(1)
  }
  if (!seg.length || override) continue
  const bin = seg[0].split("/").pop()
  if (bin !== "gh" && bin !== "agh") continue
  const args = withoutRepoFlag(seg.slice(1))
  const [group, sub] = args
  const add = (v) => { for (const n of names(v)) if (guarded.has(n)) hits.push(n) }
  if ((group === "pr" || group === "issue") && sub === "edit") {
    for (let i = 2; i < args.length; i++) {
      if (args[i] === "--add-label") add(args[i + 1] ?? "")
      else if (args[i].startsWith("--add-label=")) add(args[i].slice("--add-label=".length))
    }
  } else if ((group === "pr" || group === "issue") && (sub === "create" || sub === "new")) {
    for (let i = 2; i < args.length; i++) {
      // -l, alone or after the flags that take no value (-d, -e, -f, -w), joined to its value or not.
      const short = args[i].match(/^-[defw]*l(.*)$/s)
      if (args[i] === "--label" || (short && short[1] === "")) add(args[i + 1] ?? "")
      else if (args[i].startsWith("--label=")) add(args[i].slice("--label=".length))
      else if (short) add(short[1].replace(/^=/, ""))
    }
  } else if (group === "api") {
    const path = args.map((a) => a.match(/(?:^|\/)issues(\/[^/?]+)?(\/labels)?\/?(?:\?|$)/)).find(Boolean)
    if (!path) continue
    let method = null
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-X" || args[i] === "--method") method = (args[i + 1] || "").toUpperCase()
      else if (args[i].startsWith("--method=")) method = args[i].slice(9).toUpperCase()
      else if (/^-X./.test(args[i])) method = args[i].slice(2).toUpperCase()
    }
    // Creating an issue and editing one both take a labels field.
    const writes = path[2] ? ["POST", "PUT"] : path[1] ? ["POST", "PATCH"] : ["POST"]
    if (method && !writes.includes(method)) continue
    for (let i = 0; i < args.length; i++) {
      let v = null
      if (["-f", "-F", "--field", "--raw-field"].includes(args[i])) v = args[i + 1] ?? ""
      else if (/^--(raw-)?field=/.test(args[i])) v = args[i].replace(/^--(raw-)?field=/, "")
      else if (/^-[fF]./.test(args[i])) v = args[i].slice(2)
      if (v !== null) {
        const m = v.match(/^labels(\[\])?=(.*)$/s)
        if (m) add(m[2])
      }
      let file = null
      if (args[i] === "--input") file = args[i + 1]
      else if (args[i].startsWith("--input=")) file = args[i].slice(8)
      if (file) {
        let body = ""
        try { body = file === "-" ? "" : fs.readFileSync(require("path").resolve(cwd, file), "utf8") } catch {}
        // An unreadable or stdin body cannot be checked: block rather than guess.
        if (!body) hits.push("(unchecked --input body)")
        for (const n of guarded) if (new RegExp("\"" + n + "\"", "i").test(body)) hits.push(n)
      }
    }
  }
}

if (hits.length) {
  const list = [...new Set(hits)].join(", ")
  process.stderr.write(
    "guard-maintainer-labels: this command adds, or may add, a maintainer-only label (" + list + "). " +
    "Only the maintainer applies `merge`, `approved`, `break-glass` and `queued` " +
    "(docs/agents/triage-labels.md, ADR-0028, ADR-0041, ADR-0057). " +
    "For an unchecked --input body, write the body to a file and pass its path. " +
    "If the maintainer asked you to apply the label in this session, put " +
    "BIRDBRAIN_MAINTAINER_LABEL_OK=1 directly before each gh or agh command that adds it. " +
    "Otherwise leave the label for the maintainer.\n"
  )
  process.exit(2)
}
'
