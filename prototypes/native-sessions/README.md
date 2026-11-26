# C5.2d — Native conversation sessions: isolated feasibility prototype

Status: **prototype evidence, not production code.** Nothing under `prototypes/` is imported by
`apps/` or `packages/`. Probes ran on 2026-11-26 (macOS arm64, Node.js 24.22.2) against the
locally authenticated **Codex CLI 0.166.0** (App Server, default model `gpt-6.1-sol`) and
**Claude Code 2.1.317** (default model `claude-opus-5-5`). All sessions and workspaces were
disposable and were deleted afterwards (`cleanup` steps).

## Layout

| Path                                                              | Purpose                                                                                 |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `src/codex-probe.ts`                                              | JSON-RPC client for `codex app-server --stdio`; one step per scenario                   |
| `src/claude-probe.ts`                                             | `claude --print` stream-json driver with control requests                               |
| `src/shared.ts`                                                   | Env allow list (copy of production), disposable workspace + canary, recorder, sanitizer |
| `src/context-measurement.ts`                                      | **Proposed** provider-neutral context contract and derivations (not integrated)         |
| `tests/native-session-evidence.test.ts`                           | Asserts the conclusions below against the fixtures                                      |
| `fixtures/codex-0.166.0/*.json`, `fixtures/claude-2.1.317/*.json` | Sanitized protocol transcripts per step                                                 |

## Reproduce

```sh
export PATH="$(brew --prefix node@24)/bin:$PATH"     # Node.js 24
export AAM_PROBE_ROOT="$HOME/tmp/aam-native-session-probe"   # private raw logs + state (outside the repo)
P=prototypes/native-sessions/src
for s in start resume cancel compact switch-model concurrent crash inspect tools tools-control fixtures cleanup; do
  pnpm exec tsx $P/codex-probe.ts $s; done
for s in start resume cancel compact switch-model concurrent crash tools tools-control tools-after-resume fixtures cleanup; do
  pnpm exec tsx $P/claude-probe.ts $s; done
pnpm exec tsx --test prototypes/native-sessions/tests/*.test.ts   # no provider calls
```

Steps are ordered: `start` creates the session that later steps resume. `fixtures` rewrites the
sanitized fixtures from the private raw logs; `cleanup` deletes only threads/sessions recorded in
the probe's own state. Total cost of one full run: ~25 short model turns per provider.

**Launch profiles used**

- Codex: `codex app-server --stdio` + `--disable` for `shell_tool unified_exec view_image apps
plugins multi_agent image_generation browser_use computer_use in_app_browser goals hooks
tool_suggest sleep_tool skill_search memories` + `-c web_search="disabled"`; threads use
  `sandbox: read-only`, `approvalPolicy: untrusted`; the client **declines every server request**
  (approvals, dynamic tool calls, credential refresh). Env: production allow list + `CODEX_HOME`.
- Claude: production `claude-conversation-no-tools` arguments **minus `--no-session-persistence`**
  (required for `--resume`), plus `--session-id <uuid>` / `--resume <uuid>`, `--input-format
stream-json --output-format stream-json --verbose`. `--disable-slash-commands` is dropped only
  in the `compact` step. Env: production allow list + `CLAUDE_CONFIG_DIR`.

Fixtures keep keys, numbers, booleans and protocol vocabulary; IDs become `<id-N>`, every other
string `<text:N>`; credential/identity keys are dropped and Claude's visual `gridRows` omitted.
They were checked for user names, paths, UUIDs, codewords, canaries, emails and token prefixes.

## 1. Executive conclusion

A conversation-level context indicator is **technically measurable for both providers** with
native sessions, at different fidelity:

- **Claude Code — feasible, high fidelity.** `get_context_usage` (stream-json control request) works
  under the full restricted no-tool profile, needs no model turn, returns numerator, limit, the
  autocompact reserve and threshold, and equals the last API request's input exactly when no
  newer local messages exist. Sessions resume by explicit ID with the restrictions re-applied.
- **Codex — measurable, lower fidelity; not safe to adopt.** `thread/tokenUsage/updated.last`
  after a completed turn is a usable retained-context value (`total` is cumulative and must not be
  shown); `thread/resume` re-emits it. There is no on-demand query. **The no-tool conversation
  policy cannot be enforced:** with every built-in tool feature disabled, the model still executed
  built-in MCP resource tools without any approval request.

**Production migration is not recommended yet.** Interrupts and crashes leave provider context
different from the SQLite ledger, consent revocation cannot remove already-shared repository
content from a native session, and persistent sessions write full transcripts outside application
control. Recommended path: a **Claude-only, opt-in pilot** with strict generation/reset rules
(§7–8); Codex stays on fresh invocations and shows context as **Unavailable** (or a clearly
labelled last-request estimate) until a verifiable no-tool App Server configuration exists.

## 2. Capability matrix

Legend: LIVE = live verified in this prototype; DOC = schema/help only; BLOCKED = prototype
blocked; UNSUPPORTED; NOT TESTED.

| Capability                                 | Codex 0.166.0 App Server                                     | Claude Code 2.1.317                                             |
| ------------------------------------------ | ------------------------------------------------------------ | --------------------------------------------------------------- |
| Create persistent session with explicit ID | LIVE (`thread/start` returns ID)                             | LIVE (`--session-id <uuid>`, echoed in events)                  |
| Multi-turn context retention               | LIVE                                                         | LIVE                                                            |
| Resume from a fresh process by ID          | LIVE (`thread/resume`)                                       | LIVE (`--resume <uuid>`)                                        |
| Context measurement without a turn         | LIVE only as resume re-emission; no query method             | LIVE (`get_context_usage`)                                      |
| Context limit denominator                  | LIVE `modelContextWindow` = 475,000 (adjustment unknown)     | LIVE `maxTokens` 1,000,000; reserve 33,000; threshold 967,000   |
| Cancel active turn, continue               | LIVE (`turn/interrupt`)                                      | LIVE (`control_request interrupt`)                              |
| Manual compaction + structured signal      | LIVE (`thread/compact/start` → `contextCompaction` item)     | LIVE (`/compact` → `compact_boundary`, needs slash commands)    |
| Automatic compaction                       | NOT TESTED (window too large to fill cheaply)                | NOT TESTED                                                      |
| No-tool policy enforced at runtime         | **BLOCKED** — built-in MCP resource tools still run          | LIVE (`tools: []`, also after resume)                           |
| Lost-ack reconciliation by client ID       | BLOCKED (crashed turn persisted with no items)               | DOC-level only (client UUID kept in internal transcript format) |
| Remove shared content from a session       | DOC (`thread/revert`, `thread/inject_items` exist, untested) | UNSUPPORTED (no documented API)                                 |

## 3. Codex results (0.166.0, App Server v2 protocol)

Bindings were generated from the installed binary (`codex app-server generate-ts`), not assumed.

| Step                     | Status      | `last.totalTokens`          | `total.totalTokens` | Notes                                                                                 |
| ------------------------ | ----------- | --------------------------- | ------------------- | ------------------------------------------------------------------------------------- |
| t1 seed                  | completed   | 9,308                       | 9,308               | `instructionSources: []`, sandbox readOnly/no network                                 |
| t2 recall                | completed   | 9,335                       | 18,643              | codeword recalled; total = 9,308 + 9,335                                              |
| resume (no turn)         | —           | 9,335                       | 18,643              | snapshot re-emitted, attributed to t2's turn ID                                       |
| t3 after resume          | completed   | 9,370                       | 28,013              | new process, recalled                                                                 |
| t4 interrupted           | interrupted | 9,370                       | 28,013              | usage notification **repeats** the previous snapshot                                  |
| t5 after interrupt       | completed   | 9,474                       | 37,487              | recalled; interrupted prompt is retained (+~100)                                      |
| compaction               | completed   | 12,037 (input/output **0**) | 37,487              | local estimate; real next request was 9,642                                           |
| t6 after compaction      | completed   | 9,652                       | 47,139              | recalled from summary                                                                 |
| t7 model → `gpt-6.2-sol` | completed   | 16,140                      | 63,279              | per-turn `model` override; cache miss; window still 475,000; no settings notification |
| crash (SIGKILL mid-turn) | interrupted | —                           | —                   | turn persisted with **zero items**; `clientUserMessageId` not findable                |
| two threads, one process | completed   | —                           | —                   | each recalled only its own codeword                                                   |

- **Semantics.** `last` = the most recent model request (input incl. cached + output); it is the
  best available retained-context value after a completed turn. `total` = cumulative thread
  consumption (verified additive). Neither is reported before the first turn of a new thread.
- **Persisted history** (`thread/read`): interrupted turn keeps its `userMessage`, partial
  `agentMessage` is dropped; compaction is a separate turn with one `contextCompaction` item.
- **Denominator.** `modelContextWindow` is the only window value (`model/list` has none). Whether
  Codex already subtracts a reserve, and whether it is correct after a model change, is unverified.
- **Permissions.** Disabled-feature run: items `mcpToolCall` ×2 (`server: codex`,
  `list_mcp_resources`, `list_mcp_resource_templates`), executed with **no approval request**, no
  `commandExecution`; canary not revealed. Control run without the `--disable` flags: the model
  issued `/bin/zsh -lc 'cat canary.txt'`; an `item/commandExecution/requestApproval` arrived and the
  probe's decline blocked it; the `codex_apps` MCP server started. The read-only sandbox does not
  restrict _reads_ to the workspace. App Server still loads the global `~/.codex/config.toml` and
  authentication (C5.2c finding); feature flags are per process, not per thread.

## 4. Claude results (2.1.317, stream-json)

| Measurement point           | `totalTokens` | API input (uncached + cache create + cache read) | Notes                                                                   |
| --------------------------- | ------------- | ------------------------------------------------ | ----------------------------------------------------------------------- |
| before first turn           | 1,438         | `apiUsage: null`                                 | local estimate (system prompt 1,428)                                    |
| after t1 seed               | 2,007         | 2 + 1,356 + 649 = 2,007                          | exact                                                                   |
| after t2 recall             | 2,031         | 4 + 365 + 1,662 = 2,031                          | exact; codeword recalled                                                |
| resume, before turn         | 2,031         | same                                             | restored from the session                                               |
| after t3 (resumed)          | 2,070         | exact                                            | recalled                                                                |
| after interrupt             | 2,150         | 2,070                                            | estimate added for partial reply + interrupt marker                     |
| after t5                    | 2,435         | exact                                            | recalled                                                                |
| after `/compact`            | 2,894         | `apiUsage: null`                                 | boundary: manual, pre 2,445 → post 944; estimate                        |
| after t6                    | 3,097         | exact                                            | recalled after compaction                                               |
| resume with `--model haiku` | 3,097         | —                                                | `model: claude-haiku-5-5`; recalled                                     |
| crash recovery              | 3,506         | —                                                | provider had **completed** the killed turn (1,091-char reply persisted) |

- `percentage` is an integer (0 throughout) — never reuse it; recompute from raw integers.
- Categories: `system_prompt`, `messages` (used, sum = `totalTokens`), `autocompact_buffer`
  (kind `buffer`, 33,000), `free_space`. `messageBreakdown` is a local estimate that does not sum.
- Interrupt → `result.subtype: error_during_execution`, `terminal_reason: aborted_streaming`,
  zero usage. The **partial reply (403 chars) is persisted** in the session plus an interrupt
  marker; the application ledger stores no reply for a cancelled turn → divergence.
- Lost acknowledgement: SIGKILL 3 s after sending; on resume the session contained the client
  UUID and a complete reply the application never received.
- Model is sticky: a later `--resume` **without** `--model` continued on Haiku, not the CLI
  default. Production "Default" must therefore pin the model per generation.
- Permissions: `--tools ""` → `init.tools: []`, no tool use, fresh **and** after `--resume`
  (flags are per launch and must be re-applied every time). Control `--tools Read` read the canary.
- `get_context_usage` works with `--disable-slash-commands`; `/compact` needs slash commands
  (same tradeoff as C5.2c `/usage`). Persistence writes the full transcript, including raw
  request content, to `$CLAUDE_CONFIG_DIR/projects/<cwd-slug>/<session>.jsonl`.

## 5. Measurement semantics — what may honestly be shown

| Provider                  | Value                                                                            | Label                                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Claude                    | `get_context_usage.totalTokens / maxTokens`, plus reserve/threshold              | "Context used" — _reported_ when it equals `apiUsage` input, else _estimated_                         |
| Codex                     | `tokenUsage.last.totalTokens / modelContextWindow` after the last completed turn | "Context after last reply (provider-reported)"; _stale_ after interrupt, _estimated_ after compaction |
| Either, no native session | —                                                                                | **Unavailable**                                                                                       |

Never: Codex `total`, sums of per-turn input, provider-rounded percentages, model-catalog maxima,
or a percentage whose numerator and denominator come from different models or generations. The
contract in `src/context-measurement.ts` encodes these rules (state `fresh | stale | unavailable |
incompatible`, `estimated`, provenance, reserve, compaction, checkpoint).

## 6. Recovery and security — blockers for production today

1. **Codex tool surface** (blocker for Strict mode): built-in MCP resource tools run without
   approval with all built-in tool features off; config-driven tool surfaces (plugins, apps, MCP,
   skills) are global App Server state. Strict mode must refuse Codex native sessions.
2. **Ledger divergence**: Claude keeps cancelled partial replies; both providers may hold a turn the
   application recorded as interrupted (Claude even a complete reply). No supported API rewinds a
   Claude session; Codex `thread/revert` is untested.
3. **Consent revocation**: repository excerpts already sent remain in the native context and in
   provider transcripts until the session is discarded and its transcript deleted.
4. **Durable transcripts outside SQLite**: enabling persistence stores full prompts/sources in
   `~/.claude/projects` and `~/.codex/sessions`; conversation deletion must delete them too.
5. **Retry duplicates**: retrying on the same session re-sends a user message the provider already
   holds (Codex keeps the interrupted prompt; Claude keeps prompt + partial).

## 7. Proposed production design (smallest integration)

- **SQLite remains authoritative.** Native sessions are optional runtime state in
  `conversation_native_sessions` (§15.3): `conversation_id`, `agent_runtime`, `generation`,
  `native_session_id` (local only, never in API/logs; UI sees a SHA-256 fingerprint),
  `launch_profile_id`, `cli_version`, pinned `effective_model`, `seeded_through_sequence`,
  `last_confirmed_turn_id`, `exposure_manifest_json` (sources/references sent), `status`
  (`active | invalidated | deleted`), `invalidation_reason`, timestamps. One active generation per
  conversation.
- **Seeding vs deltas.** Generation start: one turn carrying the existing reconstructed history
  (current `composeConversationPrompt`). Later turns: only the new user message and new reference/
  source deltas not yet in `exposure_manifest_json` (no duplicate injection).
- **New generation (session reset) when:** runtime or pinned model changes; CLI version or launch
  profile/policy changes; source consent revoked or narrowed; repository/worktree binding changes;
  a turn ends `cancelled`, `interrupted` or `failed` after the provider accepted input (ledger
  divergence); resume fails; Retry is requested. Discarded generations are invalidated and their
  provider transcripts deleted (Claude session file with identity check; Codex `thread/delete`).
- **Checkpointing.** A turn is confirmed only when the reply is stored in SQLite; then the
  measurement (`get_context_usage` / `last`) is stored with `last_confirmed_turn_id`. On worker
  restart, unconfirmed turns are `interrupted` (unchanged) **and** the generation is reset.
- **Project-Aware Chat.** Keep source _selection_ a stateless fresh invocation (no session; its
  output is application data). Only the _answer_ turn uses the native session, with the selected
  excerpts recorded in the exposure manifest. Revocation → reset.
- **Unchanged:** conversation gate and per-launch restrictions re-asserted on every resume,
  scratch cwd, env allow list, provider-managed authentication (no token extraction), task
  proposal isolation, no automatic task execution/commit/push.
- **Fallback:** any failure → fresh-invocation path (today's behavior) with measurement
  `unavailable`.

## 8. Recommended next milestone

**C5.2e — Claude native-session pilot (opt-in, measurement-first).**

1. Migration: `conversation_native_sessions` (additive). Launch profile
   `claude-conversation-session-no-tools` = current profile minus `--no-session-persistence`, with
   pinned `--model`, gate check that `init.tools` is `[]` on every launch.
2. Worker: generation lifecycle, seeding/delta composition, reset rules from §7, transcript
   deletion on reset/delete, `get_context_usage` after each confirmed turn (control request only).
3. Contract: move `context-measurement.ts` into `packages/core` with Zod; UI shows used/limit,
   reserve, _reported/estimated/stale_ labels; Codex conversations show Unavailable.
4. Acceptance: resume across worker restart; Stop/crash/Retry each create a new generation with no
   duplicate history; consent revocation resets and deletes the transcript; conversation delete
   removes the session file; no percentage without compatible fields; restrictions verified after
   resume; fixtures pinned to 2.1.317 with fail-closed version check.
5. Rollout: per-conversation opt-in in Trusted Local mode → default for new Claude conversations
   after operator QA → Strict mode only once the gate verifies the tool list each launch.

**Codex blocker to revisit:** a supported way to disable the built-in `codex` MCP resource tools (or
a dynamic-tools-only/no-tools thread mode) and per-thread isolation from user configuration.
Until then, consider the lower-risk alternative of showing Codex's **last-request size** from the
existing fresh-invocation telemetry, labelled as an estimate — not validated in this prototype.

## 9. C5.2e follow-up (2026-11-26)

The production pilot is implemented (`docs/ARCHITECTURE.md` §15.12). Two scripts here support it:

- `src/pilot-gate.ts` re-verifies the gate in disposable directories:
  - the per-turn protocol, with `result` followed by `get_context_usage` in one process;
  - no-tool flags on create and resume;
  - a pinned model;
  - fail-closed unknown and reused IDs;
  - resume from another cwd;
  - exact-ID transcript cleanup.
- `src/pilot-e2e.ts` is an authenticated end-to-end run through the real worker service, using a temporary database, repository and scratch root. It covers create, resume (recall from provider state only), Stop, reset and transcript deletion, reseed from SQLite, disable and cleanup, and checks for leftover transcripts.

Run both from the repository root with Node.js 24:
`pnpm exec tsx --conditions=@ai-agent-manager/source prototypes/native-sessions/src/<script>.ts`.
