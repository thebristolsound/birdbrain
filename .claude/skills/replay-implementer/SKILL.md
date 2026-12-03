---
name: replay-implementer
description: Check pinned implementer smoke fixtures or verify a local candidate patch.
disable-model-invocation: true
---

# Implementer smoke replay

Run on Node 24 from the repository root:

- `node scripts/agent-pipeline/replay.mjs fixtures` validates the three frozen starting and
  merged snapshots. It calls no model. Every starting snapshot must fail its oracle and every
  merged snapshot must pass. A fixture error stops the run.
- `node scripts/agent-pipeline/replay.mjs verify <case-id> <candidate-directory>` accepts a
  local candidate snapshot exported from the case's starting commit. It rejects changes
  outside the source allowlist, inspects files in isolation, and copies only approved source
  bytes into a fresh verifier snapshot. It calls no model and publishes nothing.
- `node scripts/agent-pipeline/replay.mjs weekly-check [state-directory]` reads persistent
  completion and held-lock records. It skips an unchanged completed configuration and reports
  a blocked changed configuration while the model-tool router remains unavailable.

The command takes the existing full-suite lock. Cases and their pinned issue bodies are in
`scripts/agent-pipeline/replay/corpus.json`. These are API and CLI smoke checks from three merged
agent tasks. The oracle uses interfaces that existed before each fix, so a different correct
implementation can pass. It mounts source read-only; the capture-proof CLI gets only invented
writable fixtures. Results do not measure browser navigation, app capture, whole-project
builds, or typechecking. Use the reported scope when interpreting a result.

Matt approved the repository-owned Codex app-server controller on 2026-12-02. Run
`node scripts/agent-pipeline/jobs.mjs probe` to test its boundary without forwarding a model
request, then `node scripts/agent-pipeline/jobs.mjs replay` for the bounded configuration run.
The controller pins Codex CLI 0.173.0 and uses the existing login outside candidate mounts.
Its gateway offers only controller tools and buffers responses, rejecting unapproved calls
before Codex receives them. Candidate reads and commands run inside bubblewrap. A protocol
change, missing login, failed probe or unknown allocation stops the run without a fallback.

The controller uses a fresh isolated session per case and `candidateInput` rather than giving
the model the corpus. Only the starting archive, pinned contract, replay instructions and
allowed source paths reach it. Merged commits, oracle answers, host sessions and credentials
stay outside every worker mount. Trusted task data sets `execution_mode: replay`.
The fingerprint includes the exact model, toolchain, prompt, instructions, corpus and controller.
An unchanged completed configuration starts no model. A changed configuration gets one attempt
per case, with no fix round, nested agent, comparison sweep or publishing tool.

Before paid work, the controller claims persistent configuration and case allocations under
`~/.local/state/birdbrain-pipeline/replay/`. Failed or interrupted attempts retain their locks
across configurations and weeks. Matt inspects and releases them. Each report precedes release
of its allocation and records oracle checks, scope, duration, available usage and interventions.
Missing usage stays unknown; fix rounds are not applicable. A failed case is a measured outcome,
not authorization to repair and rerun it. Schedules need the boundary probes and two pipeline
baselines before activation. The controller's CLI returns only a trusted summary and report path.

The installer in `scripts/agent-pipeline/install.mjs` requires a green full preflight at its
exact head and exports a committed controller release outside temporary worktrees. Its weekly
Tuesday 09:00 America/Los_Angeles timer calls the controller directly. A held case prevents
future model starts, including after a controller upgrade. Release inspection belongs to Matt.
