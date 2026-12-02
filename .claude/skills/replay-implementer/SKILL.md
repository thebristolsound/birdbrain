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

The selected T3 harness has no verified confined model-tool router. Stop before starting an
implementer session or scheduling one. Command-sandbox probes alone do not satisfy that
prerequisite. Run those probes with
`BIRDBRAIN_PIPELINE_PROBES=1 pnpm test tests/agentPipeline` on the supported Linux host.

Once that router passes its probes, use a fresh isolated session per case. The controller uses
`candidateInput` rather than giving the model the corpus. Supply only the starting archive,
pinned contract, replay instructions,
and allowed source paths. Keep merged commits, oracle answers, host sessions, and model
authentication outside every worker mount. Set `execution_mode: replay` in trusted task data.
Pin the exact model, toolchain, prompt, instructions, and corpus with `fingerprint`.

Before the one model attempt, call `startRun` in a persistent case directory under
`~/.local/state/birdbrain-pipeline/replay/`. Use the configuration fingerprint as its allocation.
A failed or interrupted attempt retains its lock across later configurations and weeks. Matt
inspects and releases it. A completed unchanged fingerprint skips. No automatic retry, fix
round, nested agent, or publishing tool is part of the allocation.

Save the local report before `finishRun`: oracle checks, scope, duration, available usage,
and maintainer interventions. Keep absent usage unknown. Fix rounds are not applicable.
The weekly model schedule stays inactive until these controls and two pipeline baselines pass.
