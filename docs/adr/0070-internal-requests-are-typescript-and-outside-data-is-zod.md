# Internal requests are defined in TypeScript, and outside data is checked with Zod

**Status:** Accepted

**Date:** 2026-12-29

Ruled by the maintainer on 2026-12-29 in
[#551](https://github.com/thebristolsound/birdbrain/issues/551#issuecomment-8196582771). It settles
the question that
[ADR-0038](0038-a-read-only-mcp-server-reads-a-case-from-a-separate-process.md) left open: which
contract is the source of truth. Its code references are to `main` at `4d7a1ad`.

## Context

The app's windows ask the main process for work over Inter-Process Communication (IPC) channels.
Their contract is TypeScript types, which are erased when the code is compiled, so they cannot check
a value at run time or supply a JSON Schema.
[#358](https://github.com/thebristolsound/birdbrain/issues/358) raised this because a tool offered
to an AI client over the Model Context Protocol (MCP) needs a JSON Schema. #551 asked whether to
keep the types and write an adapter for each transport, or to write Zod schemas first and generate
the types and the JSON Schema from them.

| Kind of definition          | Where it lives today                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Internal requests, events   | `IpcInvokeContract` and `IpcEventContract` in `src/shared/ipc.ts`. The compiler holds each handler to its entry through `src/main/ipcWrap.ts`, and `src/shared/birdbrainApi.ts` derives the `window.birdbrain` type from the same entries. No file under `src/main/ipc/` imports Zod.                                                                                                                                                                                                    |
| Settings edits              | The `settings:update` channel has a TypeScript entry like the others. `updateSettings` (`src/main/services/settings.ts:303`) then checks the value with `SettingsUpdateSchema` from `src/shared/schemas.ts`.                                                                                                                                                                                                                                                                             |
| Data from outside the app   | Zod. `src/shared/schemas.ts` covers, among others, the extension's capture, selector, tag, note, URL lookup, capture card, and VPN warning requests, and Manifest lines. Other schemas sit beside the code that reads the data, as they do for pairing (`src/main/services/companionPairing.ts`), the extension relay (`src/main/services/companionRelay.ts`), and Shared Case messages and invites (`src/main/services/sharing/messages.ts` and `src/main/services/sharing/invite.ts`). |
| Data the app itself stored  | Some of it is read back through Zod, such as the settings file (`src/main/services/settings.ts:127`), a Case's sync state file (`src/main/services/sharing/syncState.ts:116`), and a Capture's inventory column in the database (`src/main/services/db/captureRepo.ts:568`). The ruling does not mention this kind.                                                                                                                                                                      |
| Tools offered to AI clients | Each tool that takes input declares a Zod `inputSchema` of its own in `src/mcp/tools/`. The MCP library produces the JSON Schema from it and checks each call against it. No file under `src/mcp/` imports `src/shared/ipc.ts`.                                                                                                                                                                                                                                                          |

## Decision

**The app's internal request definitions stay in TypeScript. Zod is used where data comes from
outside the app, and for settings edits. A request offered to an AI client later gets its own small
schema.**

For a new request:

1. **Internal, between a window and the main process.** Add its TypeScript entry to
   `src/shared/ipc.ts`, and no Zod schema.
2. **It reads data from outside the app, or it edits settings.** Parse the value with a Zod schema
   before using it. When that value arrives through an internal request, the request keeps its
   TypeScript entry and the code that reads the value does the parsing. `sharing:readInvite` works
   this way: its entry takes a string, and `decodeInvite` (`src/main/services/sharing/invite.ts:70`)
   parses the invite inside it.
3. **Offered to an AI client.** Give the tool its own schema that describes only what the client may
   send. Do not generate it from the internal contract, and do not convert the internal request.

The ruling states the rule. The steps are this record's reading of it, from how the code works
today.

## The option that lost

**Zod first, with TypeScript types inferred and JSON Schema generated.** #551 named its cost: a
retrofit across every channel. #358 leaned toward it, but only for contract surface being changed
anyway, because it is cheap for a new definition and expensive for the existing ones. The contract
held 246 invoke channels at `4d7a1ad`, against the 115 that #358 counted in August:

```bash
sed -n '/^export interface IpcInvokeContract {/,/^}/p' src/shared/ipc.ts |
  grep -cE "^  '[^']+': \{"
```

The ruling gives no reasons. These are this record's own:

- Both ends of an internal request are compiled from one source, so the compiler already catches a
  mismatch. [The 2026 Zod spike](../specs/2026-04-20-zod-adoption-spike.md) left IPC out for the
  same reason.
- Converting only the channels being changed, as #358 leaned, would leave two sources of truth in
  one contract until the last channel moved.
- The tools in `src/mcp/tools/` get their JSON Schema without using the internal contract.

## Consequences

- TypeScript does not check an internal request at run time. A handler that must refuse a malformed
  value checks it by hand, as `validateBatchPayload` (`src/main/ipc/batchPayload.ts:10`) does.
- A request that exists both in the app and as an MCP tool is described twice, and no check compares
  the two descriptions.
- Some code that reads outside data uses casts or hand-written checks and no Zod schema. Examples
  are the archive.org answer (`src/main/services/waybackMachine.ts:96`), a Case Archive's
  `package.json` and `data.json` (`src/main/services/caseArchive.ts:799` and `:854`), and a JSON
  cookie file (`src/main/services/persona/cookieFiles/json.ts:22`). This record converts none of
  them.
- This record gives AI clients no new access. They stay read-only until the maintainer approves a
  write, as ruled in [#548](https://github.com/thebristolsound/birdbrain/issues/548).
