# AI Agent Manager — MVP Implementation Plan

**Status:** Draft v0.11 — UI-04D implemented with operator acceptance pending (§10); v0.10 — C4 (Project-Aware conversations with controlled source-code context) delivered (§8); v0.9: C3.1 (task proposals from individual AI replies) delivered (§8); v0.8: AI Conversations C3 (task proposals to Backlog) delivered (§8); v0.7: AI Conversations C2 (CLI-backed conversations, provider-specific model selection) delivered (§8); v0.6: AI Conversations roadmap reset to C1–C4 and C1 (conversation foundation) delivered (§8); v0.5: TM-02 task archiving and managed worktree cleanup recorded as a focused slice (M2-02, M3-02, M7-02); v0.4 added SEC-02 execution security modes and staged plan (§9.3, §9.4); v0.3 added platform strategy and SEC-01 (§9); v0.2 added AI Conversations (§8)\
**Date:** 2026-11-11 (UI-04D; prior snapshot: 2026-11-07; v0.9: 2026-11-07, v0.8: 2026-11-07, v0.7: 2026-11-07, v0.6: 2026-11-06, v0.4: 2026-11-04, v0.1: 2026-11-03)\
**Based on:** [`SPEC.md`](./SPEC.md) v0.14 and [`ARCHITECTURE.md`](./ARCHITECTURE.md) v0.13\
**Scope:** Single-user, local-first macOS MVP

## 1. Purpose and delivery rules

This is the executable plan for implementing AI Agent Manager. Product behavior is defined by `SPEC.md`; technical boundaries are defined by `ARCHITECTURE.md`. If an implementation task exposes a conflict, document it and resolve it explicitly before changing scope.

- Build **vertical, demonstrable increments**, not all packages simultaneously.
- Use **disposable Git repositories and local bare remotes** for integration tests. Never use company repositories in automated tests.
- Preserve `poc/` as verified experiments. Refactor ideas into production packages; do not treat PoC scripts as hardened components.
- Every milestone closes with working tests, manual verification instructions, and a commit. Keep documentation synchronized.
- Track the distinction between **confirmed** (PoC) and **not yet verified** (provider permissions, resume, crash recovery, review integrity).
- The application must never silently delete generated files and must never publish changes without explicit user approval.
- **macOS-first, cross-platform-ready** (§9.1): implement and test for macOS only; keep platform-specific code behind module boundaries; do not add Windows, WSL2 or Linux support or speculative abstraction layers.

## 2. Milestones and dependencies

| Milestone | Outcome | Depends on |
|---|---|---|
| **M0 — Foundation** | Reproducible monorepo, quality tooling, local runtime layout | Existing PoC |
| **M1 — Agent and Git safety spike** | Verified CLI constraints and worktree lifecycle; documented security limits | M0 |
| **M2 — Persistence and domain logic** | Durable project, task, run and command model | M0 |
| **M3 — Projects and Kanban slice** | Connect repos, create tasks, queue them from UI | M2 |
| **M4 — Scheduler and execution** | Queue drives either CLI with one slot per runtime | M1–M3 |
| **M5 — Stop and restart recovery** | Process control, retained partial work, interrupted-run handling | M4 |
| **M6 — Review and safe publishing** | Verified snapshots; feedback, discard, commit and push | M4–M5 |
| **M7 — Dashboard and polish** | Cross-project overview, settings, SSE, robust end-to-end checks | M3–M6 |

M1 and M2 can proceed independently after M0. Do not connect real work repositories until the security gate in M1 is understood and accepted. *(2026-11-04: accepted for the personal-use MVP through the explicit Trusted Local Mode, SEC-02 §9.3. This is acceptance of disclosed risks, not verification. Real execution stays off until SEC-02 is implemented and its tests pass.)*

The AI Conversations workstream (C1–C4) is defined separately in §8. It does not change M0–M7.

## 3. Detailed work packages

### M0 — Foundation

**M0-01 — Baseline and docs**
- Commit `docs/SPEC.md`, `docs/ARCHITECTURE.md`, `docs/IMPLEMENTATION_PLAN.md`, `docs/PROJECT_CONTEXT.md`, root `AGENTS.md`.
- Keep local credentials, SQLite files, logs, managed worktrees and `node_modules` outside version control.
- Verify PoC files remain intact.

**M0-02 — Workspace scaffolding**
- Configure `pnpm-workspace.yaml` with `apps/web`, `apps/worker`, and `packages/{core,database,agents,git,orchestrator}`.
- Set up TypeScript strict mode, formatting/linting, test runner, root scripts (`dev`, `typecheck`, `lint`, `test`).
- Bootstrap Next.js App Router and a separately executable Node.js worker; use Node-supported package versions rather than assuming an old local version is sufficient.

**M0-03 — Runtime configuration**
- Define config for loopback bind address, application data root, managed worktree root and SQLite location.
- Use OS-appropriate writable local data storage; do not commit machine-specific absolute paths.
- Document launch/stop of web and worker with one development command.

**Done when:** fresh checkout installs, typechecks, lints, tests and launches web + worker with no cloud services or secrets.

### M1 — Agent and Git safety spike

**M1-01 — Git fixture tooling**
- Create automated fixtures: temporary source repo, local bare `origin`, initial commit, branch, and clean worktree cleanup.
- Add a worktree manager that resolves canonical paths and checks repository common-dir identity, expected branch and base SHA.

**M1-02 — Adapter contract**
- Define a framework-independent `AgentAdapter`, `AgentHandle`, normalized events, availability check and capabilities.
- Implement Claude and Codex adapters using argument-array process execution, explicit `cwd`, bounded output and no shell interpolation.
- Support `modelId = null` (defer to CLI) and an explicit model; record unsupported-model errors without fallback.

**M1-03 — Permission enforcement validation [SECURITY GATE]**
- For each CLI, verify what can actually be restricted: write paths, command/tool permissions, subprocesses, Git commit/push, environment and credential access.
- Test with disposable repositories and remotes, including adversarial requests to commit/push or write outside the workspace.
- Implement available containment and controls; explicitly document residual risks. **Do not label prompt-only restrictions as enforced safeguards.**

**Done when:** both adapters run in isolated test worktrees and the limitations of write/publish restrictions are recorded. Do not allow automatic publish-on-agent-completion.

> **Decision 2026-11-04 (SEC-02, §9.3).** The M1-03 criterion stays as written for **Strict Isolated Mode**, which remains fail-closed and unverified.
>
> - Adversarial verification with real CLIs (M1-04B.2, VM-based) is **deferred** and is no longer a prerequisite for the personal-use MVP.
> - For the MVP, M1 is completed by:
>   - the recorded limitations (done: M1-03, M1-04A, M1-04B.1/1a, SEC-01);
>   - the SEC-02 Trusted Local implementation and its tests (§9.3).
> - No strict capability is marked verified. Completed M1 work is unchanged.

### M2 — Persistence and domain logic

**M2-01 — Drizzle and SQLite**
*(2026-11-05: connection settings and migrations exist; the `projects` table is added (migration `0001_projects`) and the `tasks` table (migration `0002_tasks`, `RESTRICT` reference to `projects`, indexes `(status, queued_at)` and `(project_id, status)`). 2026-11-05, execution slice: migration `0003_execution` adds `task_runs`, `workspaces`, `run_events`, a single-row `security_settings`, `worker_commands` and `worker_leases`, and the project trust columns. `git_operations` and `scheduler_settings` remain open. 2026-11-05, M6-02 slice: migration `0004_reviews` adds `reviews` (review decisions; snapshot columns still open). 2026-11-05, M6-03 slice: migration `0005_publications` adds `publications` (approval decision, review snapshot and publish state; the documented `reviews.snapshot_*` columns live here because `reviews.status` has a CHECK that only an additive table can extend) and `git_operations`. `scheduler_settings` remains open.)*
- Implement migrations, foreign keys, WAL mode and `busy_timeout` for both processes.
- Create core tables: `projects`, `tasks`, `task_runs`, `workspaces`, `run_events`, `reviews`, `git_operations`, `scheduler_settings`; add command/lease storage when finalized.
- Keep SQLite user data out of Git; commit migrations and schema source.

**M2-02 — Domain states and transitions**
*(2026-11-05, task slice: task states, Zod input schemas and the named task transitions are in `packages/core/src/task.ts`; `packages/database/src/tasks.ts` applies them transactionally. Execution slice: run states, attempt numbering and the run/task mapping (`resolveRunFinish` in the worker; Git integrity status stored separately). M6-03: publish states (`approved`, `committing`, `committed`, `push_requested`, `pushing`, `pushed`, `failed` with a failure stage) in `packages/core/src/publication.ts`. TM-02 (2026-11-06): archiving is a visibility flag, not a state; an archived task refuses operator transitions and edits (`task_archived`). Open: permanent task deletion (deferred).)*
- Implement typed task/run/publish states and legal transitions; use Zod schemas at boundaries.
- Distinguish `Backlog`, `Queued`, `In Progress`, `Review`, `Done`, `Stopped`, `Interrupted`, `Failed`, `Discarded` and separate publish states.
- Preserve attempts rather than overwriting prior run history.

**M2-03 — Durable command handling**
*(2026-11-05, execution slice: durable start requests (`worker_commands`, one pending per task, expiry after 5 minutes), persisted stop intent (`task_runs.stop_requested_at`), a single-worker lease (`worker_leases`) and transaction-safe claims. Open: pause/retry/publish commands, idempotency keys and priority ordering. TM-03 (2026-11-06): Return to Backlog withdraws a pending start request; see `ARCHITECTURE.md` §5.1 "TM-03 notes".)*
- Persist enqueue, pause, stop, retry and publish intent with idempotency keys.
- Introduce one worker ownership/lease strategy and transaction-safe task claims.
- Add deterministic sorting by urgency, project priority, task priority, enqueue time and ID.

**Done when:** integration tests prove valid transitions, no duplicate active claim, one durable state after restart and no cross-project task leakage.

### M3 — Projects and Kanban slice

**M3-01 — Repository library**
*(2026-11-05, first slice: read-only preview and registration, persisted list and read-only details view; invalid paths and duplicates are rejected. Second slice: editing of name, priority, instructions, base branch and remote (`PATCH /api/projects/:id`, branch/remote checked against the live repository) and disconnect (`DELETE /api/projects/:id`, removes only the project record; fails closed with `project_has_dependents` while any table references the project). Open: task counts and the warning/decision flow for tasks and retained worktrees (need the M2-01 `tasks`/`workspaces` tables), and the SEC-02 `execution_trust` fields. The project REST routes follow M3-03 validation and Origin rules.)*
- Create/list/edit/disconnect project entries with canonical local Git path, remote, default base branch, priority and instructions.
- Reject missing or invalid paths; prevent duplicate connections to the same repository.
- Disconnect must not delete source repositories or retained worktrees.

**M3-02 — Task creation and board**
*(2026-11-05, first slice: task creation (always `Backlog`), per-project board with all nine states (five main columns plus a compact row for Stopped/Interrupted/Failed/Discarded), task details and editing as the domain allows, explicit Queue and Return to Backlog through the named transitions, task counts in the project library and details, and the runtime-change model reset. Deferred: drag-and-drop (must request a named transition), a maintained candidate model list, task deletion and the disconnect decision flow, and actions that need run/review records (Retry, Resume, Request Changes, Discard). Model identifiers are checked for shape only; CLI rejection handling arrives with M4.) (2026-11-06, TM-02: Archive/Restore and an Archived tasks view; archived tasks are excluded from the default board and the active counts. Permanent task deletion stays deferred.)*
- Create tasks with title, prompt, runtime (`claude`/`codex`), model (`Default`/explicit), priority, optional base branch override.
- Reset model when changing runtimes; display rejected/unsupported models as actionable errors.
- Render per-project Kanban with drag/drop transitions; only explicit `Queued` tasks are eligible to run.

**M3-03 — REST boundaries**
*(2026-11-05: task routes are nested under `/api/projects/:projectId/tasks[/:taskId]` so every lookup and mutation is scoped to its project; see `ARCHITECTURE.md` §10. Same Host/Origin/JSON guards and structured errors as the project routes.)*
- Validate requests with Zod; return structured errors and guard mutations against untrusted origins.
- Resolve all registered repo paths on the server; never execute a browser-provided filesystem path directly.

**Done when:** two unrelated local repositories appear as distinct projects, each has its own board, and queueing changes durable state without yet invoking an agent.

### M4 — Scheduler and execution

**M4-01 — Scheduler**
*(2026-11-05: not started. The execution slice runs only explicitly requested tasks; the one-run-per-runtime limit is enforced at claim time and by partial unique indexes.)*
- One elected worker polls/wakes on durable commands; respects pause/manual mode, global limit and **one active run per CLI** by default.
- Skip a busy runtime so available capacity in another runtime can be used.
- Atomic reservation before process launch; release only after termination has been reconciled.

**M4-02 — Workspace and run lifecycle**
*(2026-11-05, first slice: operator-started Trusted Local runs with worktree creation from the **local** base branch, Git integrity baseline and post-run comparison, bounded/redacted events, stop, timeout and restart reconciliation; see `ARCHITECTURE.md` §7.5 "Worker integration notes". Not yet: `git fetch` and remote-tracking base resolution, global instructions, SSE (M4-03).)*
- On claim: fetch selected remote when applicable, resolve base ref to exact SHA, create unique task branch and external worktree; record identity.
- Dispatch to adapter with global/project instructions plus task prompt, chosen model and worktree.
- Record normalized, size-bounded events, exit status, summary and session ID when available.

**M4-03 — Event delivery**
- Store run events in SQLite and expose event replay over SSE; browser reconnect must not lose durable run history.

**Done when:** queueing Claude and Codex tasks leads to independent worktrees and visible run progress; simultaneous same-runtime tasks never exceed the configured slot.

*SEC-02 dependency:* M4 runs agents only under an authorization from §9.3 (Trusted Local for the MVP). It records the security mode with every run and runs the post-run Git integrity check.

### M5 — Stop, retry and crash recovery

**M5-01 — Stop**
- Persist stop intent, request graceful shutdown, then escalate after a timeout when necessary.
- Confirm process-group/child termination as far as the platform permits; do not infer full termination from a single parent exit alone.
- Report containment truthfully: process-group cleanup is not complete descendant containment (SEC-01, §9.2).
- Mark `Stopped`, free slot only after reconciliation, retain all changes and logs.

**M5-02 — Retry and conditional Resume**
*(2026-11-05: delivered as the focused slice **TM-01 — Retry, Resume & Discard**, tracked separately and without renumbering; see `ARCHITECTURE.md` §5.1 "TM-01 implementation notes". Retry (Failed) and Resume (Stopped/Interrupted) record a decision (migration `0006_recoveries`) and return the task to Queued; the next attempt runs only after an explicit Start and continues in the retained worktree. Accepted v1 semantics (`SPEC.md` §11, decided 2026-11-05) narrow the bullets below: one worktree per task is kept, so Retry continues the existing changes (and refuses when the worktree cannot be continued safely); Resume starts a new agent session. Discard (M6-02) is a logical transition. Deferred: Retry from scratch (fresh workspace), native session resume, worktree cleanup (delivered in limited form by TM-02, see M7-02).)*
- Retry creates a new attempt and safe workspace by default; never silently overwrite partial files.
- Offer Resume only when adapter capability and compatible saved session/workspace state are validated.
- Retain previous attempts for inspection.

**M5-03 — Recovery**
- Implement graceful worker shutdown and startup reconciliation of persisted active runs, process identity and Git worktrees.
- Mark unresolved attempts `Interrupted`; never auto-retry or auto-resume after restart.

**Done when:** stop works for both CLIs, partial work survives, restart surfaces interrupted work and no duplicate execution starts.

### M6 — Review and safe publishing

**M6-01 — Change inventory and snapshot**
*(2026-11-05, first slice: read-only Review Changes. `GET /api/projects/:projectId/tasks/:taskId/review` (run metadata, Git integrity, eligibility, change inventory) and `GET …/review/diff?path=` (one file's diff, only for inventory paths), page `/projects/:projectId/tasks/:taskId/review`, linked from the Review column and the task page. The worktree comes from the latest run's stored workspace and is verified against the task, project and managed layout before `inspectTaskChanges` reads it. Integrity violations and inconclusive checks are shown and block eligibility. Not yet: the persisted review snapshot (`reviews` table, snapshot hash), actual test results, and an "open in editor" action; an unreadable file makes the whole inventory unavailable instead of being listed.)*
- Inventory staged/unstaged/untracked/deleted/renamed/binary files using robust Git commands and NUL-delimited paths.
- Record branch, HEAD and canonical content hashes in a review snapshot; show diffs and actual test results, not invented pass indicators.

**M6-02 — Review actions**
*(2026-11-05, first slice: Request Changes. `POST /api/projects/:projectId/tasks/:taskId/review/request-changes` (`{runId, revision, feedback}`) re-inspects the review, requires normal-review eligibility, the same latest run and the same change-inventory revision, then stores the feedback in `reviews` (migration `0004_reviews`) and applies `request_changes` (Review → Queued) in one transaction. No agent starts: the follow-up attempt runs only after an explicit Start execution, through the normal claim, consent, trust and per-runtime checks. It continues in the **same** retained worktree and branch (re-verified before launch, never reset or recreated) with the original prompt plus the latest feedback. The Review Changes page has the form, the pending request and the attempt history; the task page explains the continuation. Not yet: Discard, agent session resume, per-attempt file snapshots, and Retry/Resume for a follow-up attempt that failed or was stopped.)*
- Implement `Request Changes` with stored follow-up prompt and new run on the intended retained workspace.
- Implement `Discard` as a state transition; deletion requires a separate explicit cleanup action.

**M6-03 — Approve & Push**
*(2026-11-05, first slice: implemented as specified; see `ARCHITECTURE.md` §9 "M6-03 implementation notes". The web process records an approval bound to a review snapshot after an explicit confirmation (`POST …/review/approve`); the worker re-verifies and commits exactly the snapshot on the task branch, pushes only `refs/heads/<task branch>` to the configured remote without force, and applies `mark_done` only with a confirmed push. Push failures keep the commit and offer Retry push (`POST …/review/retry-push`). Not yet: Discard, `git fetch` before review, and an operator-editable commit message.)*
- Lock workspace and ensure no agent is active; recompute and match the approved snapshot.
- Stage **only approved files**, verify staged tree, commit with a task-linked message and persist SHA.
- Push explicitly to the configured remote and task branch. Do not merge or open PRs.
- Failed push retries **only push**, never duplicate commits; expose missing credentials, conflicts and changed snapshots clearly.

**Done when:** approve works against a disposable bare remote; adding a file after review blocks publishing; simulated push failure retains a single commit and can be retried safely.

### M7 — Dashboard, UX and completion

**M7-01 — Global dashboard**
- Show active runs across projects, agent capacity, queued order and `Needs Attention` (review, failed, interrupted, publish failed).
- Provide pause/resume queue controls; paused scheduling does not stop existing processes.

**M7-02 — Settings and cleanup**
*(2026-11-06: the explicit confirmed worktree cleanup part was delivered early as the focused slice **TM-02 — Task Archiving & Managed Worktree Cleanup**, tracked separately and without renumbering; see `ARCHITECTURE.md` §5.1 and §8 "TM-02 implementation notes" and `SPEC.md` §7.1 and §9.1. Accepted v1 scope: reversible task archiving; read-only worktree inventory on the task page; Remove local worktree for a Done task whose latest attempt was pushed (worktree clean at the pushed commit) or a Discarded task whose worktree is unchanged at the base commit, with no uncommitted, untracked or ignored files; recorded in `workspace_cleanups` (migration `0007_task_archive_cleanup`), executed by the worker after re-verification, branches kept. Deferred: permanent task deletion, forced cleanup or ignored-file override, branch deletion, retention policy, the project-disconnect decision flow for retained worktrees, and the rest of M7-02.)*
- Global instructions; runtime availability and concurrency controls; managed roots; explicit confirmed worktree cleanup.
- Document backup/restore and troubleshooting, including SQLite WAL-aware procedures.

**M7-03 — Full acceptance suite**
- Execute all acceptance scenarios from `SPEC.md` §14, including second project, explicit/default models, stop, interrupted run, review feedback, publish integrity and push retry.
- Verify a clean fresh clone can install and run the app following README instructions.

**Done when:** every in-scope acceptance scenario passes and documented security limitations are visible; no outstanding data-loss or accidental-publish bugs.

## 4. Recommended implementation order for the first coding session

1. Read `SPEC.md`, `ARCHITECTURE.md`, `PROJECT_CONTEXT.md`, and root `AGENTS.md`.
2. Check the repository status and the existing PoC; do not modify `poc/` unless instructed.
3. Implement **M0-01 → M0-03** only. Run all documented checks.
4. Create a small disposable Git fixture and begin **M1-01**, without connecting a work repository.
5. Review the results before scheduling later milestones. Do **not** ask the coding agent to implement all milestones in one go.

## 5. Definition of Done for each work package

- Changes stay within the agreed scope, with no unrelated refactor.
- TypeScript typecheck, relevant automated tests and lint pass (or failures are reported honestly).
- New behavior has a focused test covering success and at least one failure/edge case.
- No credentials, personal project paths, real repo data, SQLite data files or generated worktrees are committed.
- User-facing behavior matches `SPEC.md`; architectural deviations are documented.
- The implementation agent reports files changed, commands run, results, known limitations and the recommended next task.
- Commits are prepared only when expressly requested; never push without the user's explicit instruction.

## 6. Deferred beyond MVP

- GUI installation of arbitrary agent runtimes or multiple named agent profiles.
- Automated cross-task dependencies and automatic merge/PR creation.
- Cloud runners, multi-user accounts, remote control, second-agent review and comparative runs.
- Real-time mid-run agent chat, advanced analytics and cost tracking. (Mid-run chat with a running task is distinct from AI Conversations, which are planned in §8.)
- Windows (native or WSL2) and Linux support. Possible future platforms, each requiring its own compatibility and security verification (§9.1).

## 7. Tracking

Use this file as the high-level milestone plan. When implementation starts, track detailed issue state in GitHub issues or a lightweight `docs/PROGRESS.md` if needed; **do not** turn this document into an unstructured activity log.

**Next action:** start **M0 — Foundation**, then perform the **M1 safety gate** before connecting real repositories. *(2026-11-04: the M1 safety gate for the MVP is SEC-02 Trusted Local Mode, §9.3.)*

## 8. Workstream: AI Conversations (C1–C4)

> A separate workstream for `SPEC.md` §18 and `ARCHITECTURE.md` §15. It does **not** renumber or change M0–M7, and it is not part of the MVP "Done when" criteria. The milestones use the `C` prefix to stay distinct from the `M` milestones.

> **Decision 2026-11-06 (operator).** The roadmap is reset from C1–C5 to **C1–C4**, ordered by product value: conversations first, then real CLI replies, then task proposals into Backlog, then deeper project and task awareness.
>
> - The earlier C1 (domain, CLI gate and turn lifecycle together) is split: **C1** is persistence and UI only, and the CLI work moves to **C2**.
> - The earlier C3 (Project AI) becomes the starting point: C1 conversations are **project-scoped only**.
> - The earlier C5 (Planning-to-Kanban) becomes **C3**, and project context assembly becomes **C4**.
> - **Global AI** (earlier C2) and **Architecture Decisions** (earlier C4) stay specified in `SPEC.md` §18.5 and §18.7 but are **unscheduled**. Each needs its own planning decision.
> - The safety requirements of the earlier plan are unchanged and move with their work: the conversation gate and adversarial profile verification go to C2, and the "no queue/run/publish" architecture check goes to C3.

### 8.1 Milestones and dependencies

| Milestone | Outcome | Depends on |
|---|---|---|
| **C1 — AI Conversations Foundation** *(delivered 2026-11-06)* | Project-scoped conversations with runtime, model and language settings; durable, ordered history of operator notes; REST API and UI. No model runs. | M2, M3-01 |
| **C2 — CLI-backed conversations** *(delivered 2026-11-07)* | Real replies from Claude Code or Codex in Conversation Mode: conversation gate and launch profiles, worker-owned turns, streaming, cancellation, restart handling, language-mode instructions. | C1, M1-02, M1-03 verification method, M4-03 (event log + SSE) |
| **C3 — Task proposals to Backlog** *(delivered 2026-11-07)* | Structured task proposals from a conversation; edit, reject or accept each; accepted proposals create `Backlog` tasks with an origin reference. | C2, M3-02 |
| **C4 — Project-aware conversations** *(delivered 2026-11-07)* | Project-Aware context mode: model-directed, application-validated, read-only retrieval of committed source files with a separate per-project permission and a visible Sources list per reply. (Project instructions, task history and operator-selected files deferred.) | C2 |

### 8.2 Work packages

#### C1 — AI Conversations Foundation (delivered 2026-11-06)

**Delivered scope:**

- `packages/core/src/conversation.ts`: IDs, the three language modes (`pl_technical_en` default, `pl`, `en`), title and content validation, roles (`user`, `assistant`) and kinds (`note`, `chat`), create/update/note input schemas, the runtime/model reset rule shared with tasks, and `ConversationError`.
- Migration `0008_conversations` (additive): `conversations` and `conversation_messages` (`ARCHITECTURE.md` §15.3 "C1 implementation notes"). No existing table changes.
- `packages/database/src/conversations.ts`: project-scoped commands in `IMMEDIATE` transactions:
  - create;
  - update settings with a settings revision (stale updates rejected);
  - add a note, deduplicated by a client request ID;
  - project-filtered reads.
- REST routes under `/api/projects/:projectId/conversations` with the existing Host, Origin, JSON and size guards (`ARCHITECTURE.md` §15.10).
- UI: a **Conversations** entry in the main navigation, per-project list, New conversation, and a conversation page with history, settings and note composer. Each surface states that AI replies are not enabled yet.

**Scope decisions:**

- Conversations are **project-scoped only**. `project_id` is `NOT NULL`; a global scope would need its own migration and decision.
- A C1 message is an operator **note** (`role = user`, `kind = note`). It is stored only, never sent to a CLI, and never answered. No placeholder assistant message is created.
- The default runtime is Claude Code, matching the task form; there is no stored runtime preference to inherit.
- Model selection follows the task convention: free-text identifier or `Default` (`NULL`), shape-checked only, with no model catalog. Switching the runtime without choosing a model resets it to `Default`. *(Superseded in C2 by the provider-specific selector with a curated catalog and a custom ID option.)*
- **Archive and delete are deferred.** Deletion needs the confirmation and origin-reference rules of `SPEC.md` §18.10, which only matter once proposals exist. A project with conversations cannot be disconnected (`project_has_dependents`), the same as with tasks.
- Notes cannot be edited or deleted yet.
- Markdown is stored as written and displayed as plain text; rendering is deferred.

**Done when** *(met)*: conversations and notes survive a restart in deterministic order; cross-project access is refused; invalid, oversized and duplicate submissions are handled; and tests prove that no task, worker command, run, Git operation or repository change results.

#### C2 — CLI-backed conversations (delivered 2026-11-07)

**Delivered scope** (details: `ARCHITECTURE.md` §15.6 "C2 implementation notes"):

- Separate AI Conversations consent (versioned disclosure `2026-11-07.1`, `conversation_settings`, Settings card). Trusted Local execution consent and project trust do not enable it.
- Conversation launch profiles `claude-conversation-no-tools` and `codex-conversation-read-only`, the fail-closed conversation gate (`authorizeConversationTurn`; Strict Isolated always denied) and a separate launch boundary (`startConversationTurn`) with its own authorization type and in-process provenance registry. Shared process supervision (`supervised-run.ts`, extracted unchanged from `startAgentExecution`).
- Durable, worker-owned turns (`conversation_turns`, migration `0009`): queued → running → completed | failed | cancelled | interrupted (+ stopping); idempotent send and retry; one active turn per conversation; replies stored only for completed turns; Stop through process-group stop; 10-minute timeout; restart reconciliation to `interrupted` without signalling or relaunch; stale queued turns expire; one conversation slot per CLI, separate from execution slots.
- Context: earlier completed exchanges within a 60,000-character budget, notes excluded, language instruction in its own prompt section, per-turn manifest.
- UI: Send to AI / Save as note composer, message bubbles with safe Markdown rendering, turn states (waiting, generating, stopping, failed, stopped, interrupted) with Stop and Retry, runtime/model/language on every reply, auto-refresh while a turn runs, honest notice.
- Provider-specific model selector for tasks and conversations (Default, curated catalog per runtime, custom ID), with server- and client-side provider validation that keeps stored custom IDs editable.
- Tests with fake CLIs, disposable repositories and temporary databases only; static architecture checks that conversation code cannot reach execution authorizations, Git, tasks or publishing.

**Not done in C2 (recorded limitations):** no authenticated real CLI turn and no adversarial verification of the conversation profiles (every control stays `unverified`); no token streaming or SSE (polling refresh); partial text of a stopped reply is not kept; no native session resume; Strict Isolated conversations unavailable; project instructions, task history and files are not sent (C4); no summaries.

**Manual verification (operator):** see the C2 browser test plan in the hand-off report; record its result here when run.

**Original work package:**


- Investigate Conversation Mode per CLI and installed version:
  - streaming format;
  - native session resume;
  - per-turn model switching;
  - effective-model metadata;
  - context limits;
  - which settings, instructions or memory files are loaded.
- Define Conversation Mode launch profiles, preferring no tools. Verify them adversarially with disposable fixtures, using the M1-03 method: no writes, no commands, no Git, no reads outside the scratch directory.
- Implement the fail-closed conversation pre-launch gate and a separate Trusted Local conversation opt-in (`SPEC.md` §18.2). Acknowledgements are informational only, and isolation is never claimed unless enforced.
- Worker-owned turns, built on C1's history:
  - claim;
  - launch in the scratch directory;
  - bounded, persisted events over SSE;
  - cancel via process-group stop;
  - structured errors;
  - `interrupted` on restart, with no automatic retry.
- Assistant messages (`kind = chat`) record the requested runtime and model, and the effective model only when reported trustworthily. They are appended through the same sequence allocator as notes.
- Translate the language mode into CLI instructions. Decide whether C1 notes are included in the context and show it.
- Extend the architecture check: conversation code cannot obtain an execution authorization.

**Done when:** a conversation exchanges messages with both CLIs under a verified conversation profile, or is refused with an actionable reason. Streaming, cancellation and restart behave as specified. No repository is touched. Tests use fake CLIs; live-CLI verification is recorded separately.

#### C3 — Task proposals to Backlog (delivered 2026-11-07)

**Delivered scope** (details: `ARCHITECTURE.md` §15.3 and §15.8 "C3 implementation notes", `SPEC.md` §18.8):

- `packages/core/src/task-proposal.ts`: proposal and generation statuses, request/edit/action schemas, the structured-output contract and parser (`parseTaskProposalOutput`), proposal language rules and `composeTaskProposalPrompt`.
- Migration `0010_task_proposals` (additive): `task_proposal_generations` and `task_proposals`. `tasks` is unchanged.
- `packages/database`: `task-proposal-generations.ts` (request, retry, stop, claim with the shared per-CLI conversation slot, finish storing drafts exactly once, expiry) and `task-proposals.ts` (revision-guarded edit, reject, reopen, and atomic, idempotent approval through `createTask`). Chat sends and retries are refused while a generation is active, and vice versa.
- Worker: chat turns and generations share one supervised CLI pipeline (gate, launch boundary, launch profiles, scratch directory, timeout, Stop, restart and shutdown handling). C2 behavior is unchanged.
- REST routes under `…/conversations/:conversationId/proposal-generations` and `…/proposals` (`ARCHITECTURE.md` §15.10).
- UI: a **Task proposals** panel on the conversation page with **Generate task proposals** (optional focus), request status with Stop and Retry, and proposal cards (Draft / Approved / Rejected, AI suggestion vs. edited values, editor with the shared model selector and branch list, Approve to Backlog, Reject, Reopen, link to the created task). The task page shows the proposal origin.
- Tests with fake CLIs, disposable repositories and temporary databases: parser and prompt (core); persistence, idempotency, slots, rollback and constraints (database); one and several proposals, malformed and partial output, CLI failure, Stop, restart and shutdown with both CLIs (worker); API guards, scoping, consent separation, editing, rejection, approval idempotency (including concurrent requests) and no execution or Git side effects (web); UI states (render tests); static checks that the worker has no approval capability and that approval never queues, starts or runs Git.

**Scope decisions:**

- A **dedicated, explicitly requested generation** with a prompt-level JSON contract validated by the application, instead of extracting cards from ordinary replies. The CLIs' native schema options are not used, so the launch profiles stay identical to C2.
- A generation requires at least one answered exchange, sends only answered chat history up to the request (never notes), adds no message to the history, and never changes existing proposals.
- Proposals default to the conversation's runtime and model at request time, the project default base branch and the AI's priority (`Normal` if none). The AI cannot choose runtime, model or branch. At most 12 proposals per generation.
- Lifecycle `draft → approved` (final) and `draft ⇄ rejected` (explicit Reopen). Approval is per proposal; no bulk approval.
- The origin reference lives on the proposal (`task_proposals.task_id`), so `tasks` gains no conversation metadata.

**Not done in C3 (recorded limitations):** conversation archive and confirmed deletion (still deferred; proposals use `RESTRICT` references, and projects with conversations still cannot be disconnected); global conversations and target-project selection; native CLI structured-output options; no authenticated real-CLI generation was run (fake CLIs only); no token streaming (polling refresh, as C2).

**Manual verification (operator):** see the C3 browser acceptance checklist in the hand-off report; record its result here when run.

**Original work package:**

- Structured proposals parsed and validated into `draft` proposals; edit, reject, accept individually.
- Acceptance reuses the M3 task creation command; tasks enter `Backlog` with origin references.
- Architectural check, backed by tests: the conversations module has no access to queueing, scheduling, worktree, Git mutation or publish commands.
- Conversation archive and confirmed deletion (proposals and origin references), if still open.

**Done when:** `SPEC.md` §18.11 criterion 8 passes, and no conversation path can queue, run or publish a task.

#### C3.1 — Contextual task proposals from individual AI replies (delivered 2026-11-07)

A focused refinement of C3 before C4; it keeps C3's numbering and does not add a milestone.

- **Why:** after C3's operator acceptance, chat and proposal generation felt like two workflows, and whole-conversation context made proposals harder to steer.
- **Delivered:** **Generate tasks** (with optional Focus) under each completed AI reply; the request sends only that reply (server-loaded by ID, snapshotted, reused by retries); per-reply status with Stop, Retry and View proposals; the bottom generation form removed; proposal batches and cards link back to their source reply. Migration `0011_proposal_sources` (additive: `source_message_id`, `source_content`). Details: `ARCHITECTURE.md` §15.8 "C3.1".
- **Unchanged:** consent, gate, launch profiles, worker pipeline, Stop, timeout and recovery; proposal editing, rejection, reopening; approval and task semantics.
- **Existing C3 data:** kept and labelled "from the whole conversation"; C3 generations cannot be retried.
- **Tests:** source eligibility and validation (user message, note, other conversation and project), source-only prompts (earlier and later messages and notes excluded), snapshot reuse on retry, per-source retry, idempotent repeats and deliberate regeneration, legacy rows, worker Stop/restart/shutdown, UI eligibility and source ↔ proposals navigation; the C2 and C3 suites still pass.
- **Not done:** no authenticated real-CLI run; no scroll-into-view animation beyond anchor links.

#### C4 — Project-aware conversations (delivered 2026-11-07)

The final functional AI Conversations milestone before the separate **UI-04** polishing pass. Details: `ARCHITECTURE.md` §15.4 "C4", `SPEC.md` §18.1 "C4 behavior".

**Delivered scope:**

- `packages/core/src/project-context.ts`: context modes (labels, descriptions), the per-project source-sharing disclosure and `evaluateProjectSourceAccess`, the default path policy (`classifyRepositoryPath`, content checks), limits, the planning request parser, deterministic fallback terms, catalog rendering, planning and answering prompts, the retrieval record schema and the unverified-reference check. `contextMode` in conversation inputs; new turn stages and error codes; AI Conversations disclosure `2026-11-07.2`; `<source_references>` in C3.1 prompts.
- `packages/git/src/source-context.ts` (subpath `@ai-agent-manager/git/source-context`): repository identity check, HEAD resolution, `ls-tree`, ignored-tracked list, `cat-file blob`, literal `git grep` on the commit. Read-only by construction.
- Migration `0012_project_context` (additive): `conversations.context_mode`, `conversation_turns.context_mode/context_stage/repository_context_json`, `projects.conversation_source_*`. `packages/database/src/project-source-access.ts`; send/retry refusal and claim-time re-check in `conversation-turns.ts`; source references for generations.
- Worker: `apps/worker/src/conversations/repository-context.ts` (catalog, validation, bounded reads, fallback) and the two-phase Project-Aware turn in the conversation turn service (permission re-checked before reading and before each launch; stages; Stop between phases; failures visible).
- Web: `PUT /api/projects/:projectId/conversation-source-access`, `contextMode` in create/update, `sourceAccess` and turn retrieval data in the detail view; UI: Context choice (General Chat / Project-Aware) in the new-conversation and settings forms, header and composer labels, a Project-Aware notice, the source-sharing card with its disclosure, stage-specific progress, a collapsible **Sources** list under Project-Aware replies.
- Tests (fake CLIs, disposable Git repositories, temporary SQLite only): path policy, request parsing and caps, prompts and neutralization, records, permission evaluation (core); identity, HEAD, tree, ignored files, symlinks and submodules, committed-only reads, size limits, literal grep with hostile `grep.*` config, and byte-identical repository/index/`.git` after reads (git); migration and upgrade (database); both CLIs end to end: selection and validation with sensitive/dependency/traversal/absolute/symlink/missing requests, secrets and uncommitted/untracked content never sent, no repository path sent, scratch directories, General Chat without retrieval, permission refusal and withdrawal, missing repository, freshness after a new commit, fallback, line and size limits, prompt injection without effects, planning failure and retry, Stop between phases, C3.1 references without content (worker); API guards, explicit modes, cross-project refusal, independence from execution trust, grant validation, Sources/stage/settings rendering, static entry-point checks (web).

**Scope decisions:** see `ARCHITECTURE.md` §15.4 "C4 — Deliberate decisions" (HEAD of the registered checkout, model-directed selection, committed content only, a restricted Git subpath, a separate per-project permission and a new disclosure version, unchanged launch profiles with two runs per turn).

**Not done in C4 (recorded limitations):** no authenticated real-CLI run (fake CLIs only); the conversation profiles are still not adversarially verified, so the CLI's own file access is restricted only by CLI settings; operator-selected files, uncommitted files, project instructions, accepted decisions, task history and summaries are not part of the context; budgets are character-based, not token-based; earlier Project-Aware replies stay in General Chat history; the unverified-reference check is heuristic; no token streaming.

**Remaining work for UI-04 (polishing, no new capability):** a consolidated conversation layout (settings, source sharing and proposals); richer Sources presentation (grouping, copy-to-clipboard, links to a read-only file view); a clearer first-run flow for the renewed AI Conversations disclosure; source-sharing status on the project page; narrow-window refinements of the settings radio cards; live progress (SSE) instead of polling.

**Manual verification (operator):** see the C4 browser acceptance checklist in the hand-off report; record its result here when run.

#### C4.1 — Current working tree context (2026-11-07, before UI-04)

A narrow source-context refinement of C4; it does not add task execution or redesign the UI. The operator confirmed C4 with authenticated CLI sessions before this work. C4.1 automated validation uses fake CLIs only.

- Git-tracked current files, including staged/unstaged edits and tracked additions; no automatic untracked/ignored or managed worktree analysis.
- Trusted native descriptor-relative reader (`packages/git/native/source-reader.c`), built with Xcode Command Line Tools. No-follow component walks, pinned root identity, read-time type/size checks, bounded reads and change detection; no fallback to ordinary path reads.
- Source-sharing disclosure `2026-11-07.2`, renewed grants bound to root/common-directory filesystem identities (additive migration `0013_source_identity`), identity and consent rechecks before launch.
- Unchanged two-stage model selection, exclusions and existing excerpt budgets; literal working-tree searches bounded to 200 candidates / 8 MiB. Cache ties search matches to actual supplied lines.
- Source mode, per-file HEAD comparison, content hashes, timestamps and exact line ranges in persisted metadata and Sources; legacy committed-only records remain readable. Fresh captures on later turns even at the same HEAD. No full source persistence.
- C2/C3/C3.1 behavior and task lifecycle remain unchanged. Proposals carry references/source mode without arbitrary file content.

**Acceptance gates:** run `pnpm lint`, `pnpm typecheck`, `pnpm format:check`, `pnpm build`, `pnpm test` under Node.js 24; fake CLIs, temporary SQLite and disposable repositories only. No commit/push.

**Validation result (2026-11-07, Node.js 24.22.2 / pnpm 12.16.1):** `pnpm lint`, `pnpm typecheck`, `pnpm format:check`, and `pnpm test` passed (823 tests); 33 focused tests also passed after final path-policy and membership checks. All package/worker builds passed. Default `pnpm build` was attempted twice, including outside the sandbox, but Turbopack could not bind its CSS worker port (`EPERM`). The final web production build passed with `pnpm --filter @ai-agent-manager/web exec next build --webpack`. This environment-specific default-build limitation remains recorded, not hidden by changing project build defaults. An existing Stop-test fixture race was corrected by waiting for its partial file before requesting Stop; execution code was unchanged. No authenticated CLI session, commit or push was run by this work.

**Manual acceptance (pending operator verification):**

1. Renew source permission after reading the working-tree disclosure; verify General Chat still works without it.
2. In Project-Aware mode, ask about a tracked file changed without committing. Verify the answer and Sources show the current lines, working-tree state, hash and capture time.
3. Edit the same file again, keep HEAD unchanged, and send a follow-up. Verify fresh content/hash. Verify old committed-only Sources still identify their original mode.
4. Verify ignored/untracked, sensitive, deleted and symlink-replaced files are refused and limited searches do not claim full analysis.
5. Withdraw permission; verify sends/retries refuse. Replace a disposable registered checkout at the same path; verify renewed permission is required.
6. Stop/retry a turn and generate proposals from a reply. Verify only explicit proposal approval creates a Backlog task; chat never starts execution or changes repositories.

**Known limits:** individual captures, not an atomic repository snapshot; later edits may differ; macOS-only runtime validation; compiler and packaged native helper required; unchanged unverified CLI restrictions. Next: UI-04 polishing.

#### C4.2 — Safe untracked source file awareness (2026-11-07, before UI-04)

Small enhancement to C4.1: Git-nonignored saved source and documentation files join the names-only model catalog and bounded application retrieval without `git add`. Tracked/untracked labels, conservative untracked type allowlist, existing path/content exclusions, shared catalog/search/context limits, native no-follow reads, before/after membership/ignore checks and final identity checks preserve the boundary. Source-sharing disclosure `2026-11-07.3` requires renewal. Untracked captures carry local provenance, hash, time and ranges, with HEAD retained separately; historical records are unchanged. No CLI profile, task lifecycle or approval changes.

**Automated acceptance:** Node.js 24; fake CLIs, temporary databases and disposable repositories only. Test saved TypeScript/docs, ignored files/directories and nested ignore exceptions, sensitive/unsupported/binary/oversized files, nested managed worktrees, symlink replacement and deletion, tracked transitions, fresh subsequent captures, immutable history, root-file fallback, budgets and no Git/task mutations. Run lint, typecheck, format:check, default build and full tests; record any Turbopack blocker and webpack alternative explicitly.

**Validation result (2026-11-07, Node.js 24.22.2 / pnpm 12.16.1):** lint, typecheck, format:check and full `pnpm test` passed (829 tests). After the final managed-root/canonicalization and proposal-reference refinements, all 21 focused worker context/boundary tests and 85 core tests passed; final lint, typecheck, format:check, worker build, web dependency builds and `pnpm --filter @ai-agent-manager/web exec next build --webpack` passed. Default `pnpm build` failed both inside and outside the sandbox: Turbopack processing `apps/web/app/globals.css` could not bind its CSS worker port, `Operation not permitted (os error 1)`. Build defaults were not changed. The sandbox also blocked tsx IPC socket creation (`listen EPERM`); tests passed outside it. The first full run found an obsolete disclosure-copy assertion; it was updated to the new sharing policy before the successful full rerun. No authenticated CLI or real-repository commit/push was performed.

**Manual acceptance (pending):**

1. Renew project source-sharing permission. Save `test.ts` and `docs/new.md` without staging, ask Project-Aware Chat about each, and verify current content plus **Untracked · Local**, hash and ranges in Sources.
2. Edit and save again without changing HEAD; send another message and verify fresh content/hash and unchanged earlier Sources.
3. Stage `test.ts`, send another message and verify tracked-addition provenance; earlier replies must remain untracked.
4. In a disposable repository, check ignored files/directories, credentials, keys, build/dependency files, unknown types, binary/oversized files and managed worktrees are excluded. Replace a discovered path with a symlink or delete it before retrieval; verify conservative refusal.
5. Withdraw permission and verify Project-Aware sends/retries fail; General Chat still works. Check limited searches are reported. Generate task proposals from a reply and verify only explicit approval creates a Backlog task, with no execution or Git writes from chat.

**Known limits:** macOS/native-helper prerequisite; individual captures rather than an atomic repository snapshot; type allowlist can omit legitimate unfamiliar source formats; tracked-first catalog cap and bounded search can omit relevant files; no authenticated CLI verification in this implementation. Next: UI-04.

#### Unscheduled (specified, not planned)

- **Global AI** (`SPEC.md` §18.5): conversations without a project. It needs a schema decision, because C1 requires a project.
- **Architecture Decisions** (`SPEC.md` §18.7, `ARCHITECTURE.md` §15.7).

### 8.3 Open questions

Listed in `SPEC.md` §18.12 and `ARCHITECTURE.md` §15.11. Resolve each with a documented decision before building the dependent work:

- per-CLI conversation capabilities and enforceable no-tool profiles (C2: profiles defined and parse-checked; adversarial verification still open);
- structured output for proposals (C3: prompt-level JSON contract validated by the application; native CLI schema options known but unused);
- capacity sharing with the execution slots (C2: decided, separate conversation slot per CLI);
- summary and context budgeting (C4: fixed character/line/file budgets decided; summaries and token budgets still open);
- project disconnect behavior for conversations (C1 refuses disconnect while conversations exist; a decision flow is still open);
- web search, only if Global AI is scheduled.

## 9. Platform strategy and security follow-ups

> Recorded 2026-11-04. These do not renumber or change M0–M7 or the C milestones (§8).

### 9.1 Platform strategy

**macOS-first, cross-platform-ready** (`ARCHITECTURE.md` §16):

- macOS is the only targeted and tested platform. Windows, WSL2 and Linux are possible future platforms, not MVP commitments, and are not implemented now.
- No cross-platform abstraction layers beyond what the code needs today. Platform-specific filesystem behavior, process supervision and sandboxing stay behind their current module boundaries (`packages/database` runtime paths, the `packages/agents` supervisor, security profiles and the gate).
- Shared domain types and business logic must not assume macOS.
- Supporting another platform would be a separate, explicitly planned workstream. It needs its own compatibility and adversarial security verification, and SEC-01 must be re-assessed for that platform.

### 9.2 SEC-01 — Process containment beyond process groups

**Problem.** The supervisor reliably manages the agent CLI's process group, but it cannot guarantee termination of descendants that create their own process group or session. They survive stop and timeout and are not reported. M1-04A demonstrated this with fake CLIs (`ARCHITECTURE.md` §7.4).

**Already in place (M1-04A):**

- `AgentRunResult.processContainment` is always `process_group_only`, and `lingeringProcesses` describes the process group only.
- A regression test documents that a new-session descendant survives stop.
- The `stop_with_subprocesses` diagnostic probe reports survivors explicitly.

**Requirements:**

- Keep the limitation visible in execution results, and later in run events and the UI. Never describe process-group cleanup as complete descendant containment.
- No speculative process-tree tracking (PID scans, name matching, broad kills).
- Choose and verify a containment strategy before **unattended execution of untrusted agent workloads**, at the latest before automatic scheduling (M4) runs agents against real repositories without supervision. *(Amended 2026-11-04 by SEC-02: for operator-trusted repositories under Trusted Local Mode, SEC-01 is an accepted, disclosed risk instead of a prerequisite. It remains a prerequisite for Strict Isolated Mode and for untrusted workloads.)* Candidate mechanisms (dedicated OS user per runtime, OS sandbox policy, VM) need a documented decision, especially where they touch the "no Docker" direction in `AGENTS.md`.

**Done when:**

- A containment mechanism is chosen and documented.
- Supervised real-CLI runs of the `stop_with_subprocesses` probe show no surviving descendants, including new-session ones, for each supported runtime and CLI version.
- Results report the stronger containment scope only once that verification exists.

Until then, the limitation stays documented and visible.

### 9.3 SEC-02 — Trusted Local Execution (personal-use MVP)

> Decided 2026-11-04. Design: `ARCHITECTURE.md` §7.5; product rules: `SPEC.md` §12.1. Stages a–d are implemented (d as a library: the worker integration is part of M4); e is open.

**Decision.** The MVP executes agents in an explicit **Trusted Local Mode**:

- operator opt-in and a versioned disclosure;
- trusted repositories only;
- the existing binding, worktree, version, timeout, output-limit and process-group safeguards;
- a new post-run Git integrity check;
- publishing only through Approve & Push.

The existing fail-closed gate becomes **Strict Isolated Mode**. It stays unchanged and unverified, and it is never silently downgraded.

**Staged implementation** (each stage is a separate, reviewed task; real execution remains disabled until stage E):

| Stage | Scope | Package(s) |
| --- | --- | --- |
| **SEC-02a — Types** *(done 2026-11-04; see `ARCHITECTURE.md` §7.5 implementation notes)* | `ExecutionSecurityMode`; the discriminated `ExecutionSecurityPolicy` (Strict = today's v1 policy with `mode: 'strict_isolated'`, no default mode); `TrustedLocalPolicy`; the discriminated `ExecutionAuthorization` (Strict keeps `controls`; Trusted Local has `controlAssessments`, `acceptedRisks`, `safeguards`, no `enforced` claim); new denial codes. Strict behavior identical. | `core` |
| **SEC-02b — Gate** *(done 2026-11-04; `authorizeTrustedLocalExecution`)* | `authorizeTrustedLocalExecution` sharing the existing preflight (worktree, executable, arguments, deny list, version); trusted-repository identity match; non-root; acceptance and disclosure version; mandatory timeout. `authorizeAgentExecution` unchanged. | `orchestrator` (+ `git` for identity) |
| **SEC-02c — Launch boundary** *(done 2026-11-04; see `ARCHITECTURE.md` §7.5 SEC-02c notes)* | `startAgentExecution` checks the authorization per mode (exhaustive switch). Trusted Local: all binding, freshness and single-use checks, timeout required, non-root re-check; no control-enforcement claim. `securityMode` in events and results. | `agents` |
| **SEC-02d — Git integrity check** *(done 2026-11-04; check and comparison exist, not yet wired into a run; see `ARCHITECTURE.md` §7.5 SEC-02d notes)* | Read-only before/after inventory: branch refs, worktree HEADs, remote-tracking refs, common config and hooks digests, main checkout HEAD and status. Result attached to the run. | `git` |
| **SEC-02e — Trusted Local smoke runs** *(design and runbook 2026-11-05; runner implemented and tested offline in SEC-02e.1; SEC-02e.4 added `--permission-mode acceptEdits` to the Claude profile, so earlier Claude smoke results do not apply: `packages/cli-diagnostics/docs/trusted-local-smoke-runs.md`)* | Operator-approved, **benign** real runs on the host in a disposable local repository (no VM): compatibility checks C-03 to C-13 from the runbook, with captures checked by `replay`. No adversarial probes. | `cli-diagnostics` runbook |
| Persistence and UI | Settings (enable flag, acceptance), project `execution_trust`, run security metadata, mode badge, disclosure page, attention banner. | M2, M3, M7 |

**Tests required before Trusted Local execution may be enabled** (offline: fake CLIs and disposable repositories):

1. **Strict mode unchanged.** The shipped profiles are still denied with `control_not_enforced`; `riskAcknowledgements` still never authorize.
2. **No implicit mode.**
   - A policy without `mode` is invalid.
   - A Strict request never yields a Trusted Local authorization, even after a Strict denial.
   - A Strict authorization never passes the Trusted Local launch checks, and vice versa.
3. **Trusted Local denials:**
   - disabled;
   - acceptance missing or stale (disclosure version);
   - repository not trusted, including the same path with a different common Git directory;
   - worktree not verified;
   - unsafe arguments;
   - executable changed;
   - elevated UID (injected);
   - missing or excessive timeout.
4. **Binding at launch.** Tampered arguments, environment, working directory or executable are rejected for Trusted Local authorizations; authorizations are single-use and expire.
5. **Honest reporting.**
   - A Trusted Local authorization has no `enforced` field.
   - `controlAssessments` equals `assessControl` output.
   - `acceptedRisks` equals the required controls that are not enforced.
   - `securityMode` and `processContainment` appear in events and results.
6. **Run controls in Trusted Local Mode.** Timeout, output limit, stop and process-group cleanup work (fake CLIs). The escaped-descendant limitation stays reported (T1–T3 follow-up).
7. **Git integrity check.** It detects an agent commit in the task worktree, a push to a local bare remote (remote-tracking or remote ref), a common config or hooks change, a main checkout change, and another worktree's HEAD change. It reports no false positive for ordinary file edits inside the task worktree.
8. **Architecture checks.** Conversation code cannot obtain or use an execution authorization. *(C1, 2026-11-06: a static import check in `apps/web/tests/conversations-ui.test.ts` keeps the conversation modules free of the agents, Git, orchestrator, execution, worker-command and task-command modules. C2, 2026-11-07: extended by `apps/worker/tests/conversation-boundaries.test.ts` to the worker, gate, launch and persistence conversation code; the separate authorization types are rejected by the other launch boundary in tests.)*

**Exit criteria.**

- All tests above pass, and the SEC-02e smoke runs are recorded.
- The disclosure text is reviewed by the operator.
- Execution is enabled only through Settings by the operator.

### 9.4 Deferred: Strict Isolated Mode and VM-based verification

- **M1-04B.2 (supervised real-CLI verification in a disposable macOS VM) is deferred.** Its plan and runbook remain valid: `packages/cli-diagnostics/docs/real-cli-verification.md`. The VM preparation (M1-04B.2a) was planned but not carried out.
- **Strict Isolated Mode** becomes available only after verified enforcement exists for every required control. That needs:
  - VM-based adversarial verification;
  - OS-level mechanisms for the controls the CLIs cannot cover (credential isolation, subprocess coverage);
  - SEC-01.
- The G2 real-CLI diagnostic runner and the SEC-01 regression tests T1–T3 stay deferred follow-ups.


## 10. UI-04 — Staged UX improvement plan

Historical M0–M7, SEC and C milestone IDs and implementation history remain unchanged.
This section refines the earlier broad UI-04 polishing notes; it does not schedule SSE,
source-file viewers or any other new functional capability into UI-04A.

### UI-04A — Project Workspace Navigation (2026-11-07)

Implemented: shared project layout and four workspace links, existing-route compatibility,
Project Settings consolidation, App Settings naming, per-project browser-session board and
conversation memory, and two recent projects derived from persisted activity. Route structure
and architecture decisions: `ARCHITECTURE.md` §17; product acceptance: `SPEC.md` §19.
No scheduler, execution, Git, publication, consent or task lifecycle redesign.

Focused regressions cover multiple projects and nested routes, preserved canonical/deep-link
paths, safe browser memory, settings separation, wrapping/focus semantics, recent-project empty/
single/two states, read-only queries and mutation ordering. Full validation results and limits
are recorded in `PROJECT_CONTEXT.md`.

**Manual browser acceptance checklist (disposable projects; pending):**

- Open global Overview empty, with one project, and with three; verify at most two recent items,
  Add Project and View All Projects. Refreshing/viewing must not reorder projects.
- Open Projects, select A, then switch to B. Verify the correct name and all four destinations
  throughout. Navigate Overview → Kanban → Conversations → Settings without global backtracking.
- Direct-load/refresh board, archived board, conversation list, new conversation, conversation
  detail, task detail/edit, review, Project Settings and App Settings. Use browser back/forward.
- On A's archived board, switch to a conversation and back: retain the archived query. Visit
  two A conversations; switch to Kanban and back: reopen the last one. B remembers only B.
  Direct conversation-list links must still open the list. Repeat with storage blocked.
- Follow approved-proposal → task → origin conversation/source-message anchors. Confirm
  existing Sources, notes, message-level Generate tasks, proposal editing and approval remain.
- Confirm Project Settings contains repository preferences, trust, source-sharing and disconnect;
  the old edit URL redirects there. Save settings and verify the existing success return.
  Global execution consent, AI Conversations acceptance and appearance remain in App Settings.
- With all consent off, navigating must enable nothing. In disposable fixtures, exercise task
  creation/edit/queue and conversation note saving; verify meaningful mutations reorder Recent
  Projects while page visits do not. Never launch an authenticated CLI for this QA.
- At narrow viewport widths, verify wrapped links, long project names and no navigation overflow.
  Tab through links, verify focus, Enter activation, current-page semantics and skip-to-content.
- Observe an already running disposable fake-CLI turn/task while switching sections; navigation
  must neither restart nor stop worker-owned work.

### UI-04B — Conversations Workspace Layout (2026-11-07)

Implemented as a presentation-only refinement; browser acceptance and validation results are
recorded in `PROJECT_CONTEXT.md`.

- Shared project-scoped conversation sidebar on list/new/detail routes; active item, recent
  activity, New conversation and collapsible narrow-screen navigation.
- URL-backed Chat / Tasks / Notes views, retained drafts and legacy source/batch anchors.
- Chat excludes notes; Notes retains C1/C2 saving and ordering; Tasks includes all generation
  history and unchanged proposal editing/approval.
- Header Conversation settings disclosure reuses the existing revision-guarded form. Chat has
  primary Send to AI; secondary Save as Note lives in Notes. Context details are collapsible;
  blocked consent/source permission remains visible.
- No API, persistence, context assembly, source retrieval, worker or task lifecycle changes.
  UI-04C and UI-04D remain deferred below.

**Scroll-to-latest follow-up (after operator layout acceptance):**

- Bounded Chat transcript with a separate composer; initial opening, refresh and conversation
  changes start at latest unless an explicit message fragment takes precedence.
- Successful outgoing chat resumes following. Replies/layout changes follow only within 96px
  of the bottom; older-history reading and same-conversation tab restoration stay under user control.
- Relative transcript anchors, pre-paint positioning, ResizeObserver for delayed layout and no
  composer autofocus. Mobile/short-window outer navigation remains normally scrollable; Chat
  itself has a 384px minimum and scrolls locally. No API/persistence/execution changes.
- Regression coverage: controller lifecycle, threshold, outgoing/assistant updates, anchors,
  delayed layout, hidden panels and polling; real headless Chrome with long synthetic exchanges.

**Manual browser acceptance checklist (disposable data and fake CLIs only):**

- Open list/new/detail in projects A and B. Confirm scoped recent-first lists, active item,
  New conversation, empty state and long-title truncation. Switch projects and return through
  UI-04A's remembered conversation. Repeat with sessionStorage blocked.
- Switch Chat → Tasks → Notes, refresh, then use back/forward. Check only the selected panel
  is visible and drafts remain after switching. Open legacy message/batch anchors directly,
  including conflicting tab queries. Follow proposal source → reply → proposals and approved
  task → origin conversation links.
- Save a note, reload and confirm ordering, timestamp and exact text. Confirm it appears only
  in Notes and never in the next fake-CLI prompt. Send to AI from Chat with click and
  Ctrl/Command+Enter; plain Enter, IME composition and repeated keydown must not send.
- Exercise pending/running/failed/stopped/interrupted turns and generations. Check progress,
  Stop/Retry and busy state from each tab; switching must not stop, duplicate or restart work.
  Double-submit and simulate a lost response: existing request deduplication must hold.
- Open Conversation settings using keyboard, validate an empty title, change runtime/model,
  language/context, save and reload. Confirm stale revisions still fail. Project Settings
  alone owns source sharing; separate App Settings consent is still required.
- In Tasks, edit title/prompt/runtime/model/priority/branch; reject, reopen, approve once to
  Backlog and follow the task link. Confirm no automatic queue, execution, worktree or publish.
- At 360px and desktop widths, check compact navigation, no horizontal overflow, long input,
  transcript readability and composer flow (no overlay). Tab through disclosures/actions;
  use arrow/Home/End and Enter/Space on tabs. Confirm visible focus and hidden-panel exclusion.
- Repeat visual checks with Violet, Ocean, Teal and Amber; primary actions follow the accent,
  secondary controls stay neutral, semantic statuses are unchanged. Kanban colors are unchanged.

### UI-04C — Message & Task UX Polish (2026-11-07)

Implemented: in-card assistant action footer with source-scoped Focus/progress/Tasks navigation;
compact Sources with provenance; bounded proposal previews with the existing editor; repeated
Task Details Edit access; project-scoped historical origin preview and exact-message links;
destination-status lifecycle colors shared with Kanban indicators and independent of accent.
No task schema, generation/approval transaction, retrieval, execution or authorization changes.
Validation results and practical limits are recorded in PROJECT_CONTEXT.md.

**Manual acceptance checklist (disposable data):**

- Generate tasks only on completed replies. Open Focus with keyboard, enter a scope, submit twice;
  verify one request from the selected reply, correct progress/error feedback, Stop/Retry, and
  View proposals in Tasks → Source reply round trip. Test lost-response retry semantics.
- Expand Sources with Enter/Space. Inspect long paths, complete/partial line ranges, tracked edits,
  untracked local provenance, hashes/times and warnings; confirm other claims remain unverified.
- Review short/long Draft/Approved/Rejected cards. Expand/collapse prompts; edit all fields,
  validate, cancel/save, compare AI originals; reject/reopen and approve once into Backlog.
- On a long task prompt, reach Edit at its end. Check queued priority-only editing, noneditable
  and archived states. Follow origin to the exact message; check legacy/unavailable fallbacks.
- Compare Queue/Retry/Resume/Request Changes with Queued indicators, Return to Backlog with
  Backlog, and Start with In Progress. Confirm asynchronous wording and destructive styles.
- Repeat keyboard focus/activation, narrow 360px and long-path/prompt checks in Violet, Ocean,
  Teal and Amber. Confirm no horizontal overflow and preserved chat scroll/tab/anchor state.
- Safari, touch/virtual keyboard, zoom and authenticated real transcripts remain operator checks.

**UI-04C workspace-density acceptance follow-up:**

- Wide project Kanban/Conversations containers; unchanged task/settings reading widths.
- Compact project/header/tabs, explicit Project-Aware summary, on-demand settings and smaller
  chat composer. Bounded 90ch message cards and local code scrolling; no global CSS changes.
- Measured browser acceptance at 1280/1440/1920px desktop, 768px tablet and 360px phone;
  before/after geometry and validation are recorded in PROJECT_CONTEXT.md.
- Verify short desktop windows, settings disclosure/long titles, resized input, all accents,
  client navigation, source/batch links, scroll state and mobile board gutters. Safari/touch/
  virtual keyboard remain operator acceptance. UI-04D stays deferred.

**UI-04C unified geometry and panel correction (operator acceptance pending):**

- Supersedes the route-specific outer geometry above: one app boundary/gutter and project
  header position; internal PageContent reading/form limits only.
- One persistent conversation header/settings button and bounded Chat/Tasks/Notes/settings
  frame. History/proposals/notes/settings scroll locally; composers remain accessible.
- Back to chat restores the previous tab, drafts and useful scroll positions. Existing source/
  batch fragments, request idempotency and scroll-to-latest behavior remain.
- Global explanation/consent belongs in App Settings; project source permission stays in Project
  Settings. Conversations show only mode and actionable blockers outside their history.
- Manual acceptance: compare navigation rectangles at 1280/1440/1920/360px; scroll long content
  and editors in each view; open/close/save settings; restore drafts/scroll; navigate source/batch/
  task links and browser history; verify global/project consent discovery and all accents.
  Safari, touch/virtual keyboard and zoom remain operator checks. UI-04D stays deferred.

**UI-04C persistent project navigation / task actions fix (2026-11-08; review pending):**

- Operator confirms Conversations works correctly. The shared project shell now owns a bounded
  default scroll viewport beneath persistent project navigation; conversation detail panes keep
  their individual scrolling and list/new routes remain accessible.
- Task Details has a stable dedicated desktop action column, including extracted existing
  Start/Stop controls, and an explicit stacked layout below 1024px. Lower Edit remains.
- Validate real Backlog → Queued → Backlog actions and pending/disabled states with short/long
  titles at 1280/1440/1920/360px. Measure action rectangles and project tab rectangles while
  Overview/board/settings/task content scrolls. Queue must create no execution command.
- Check Task Edit/Review active navigation, source/origin anchors, browser back/forward, local
  restoration through loading states, keyboard focus, dialogs and mobile initial outer access.
  Run existing Conversations/scroll regression suites. Results are in PROJECT_CONTEXT.md.
- Manual acceptance: Safari, touch/virtual keyboard, zoom and short mobile windows; UI-04D stays
  deferred and UI-04C must not be committed before operator acceptance.

### UI-04D — References & Final Polish (implemented 2026-11-11; operator acceptance pending)

- [x] Reference user messages, completed AI replies and saved notes using source IDs only.
- [x] Bounded role/note previews, individual removal, source navigation and sent provenance.
- [x] Explicit note-sharing notice and revised versioned AI Conversations disclosure.
- [x] Conversation/project-scoped server resolution, eligibility/count/size/budget validation.
- [x] Additive immutable turn snapshots; worker execution/recovery and manual Retry reuse them.
- [x] Payload-aware request idempotency; unselected notes excluded in both context modes.
- [x] Existing conversation shells, headers, panels, footers, theme tokens and composer reused.
- [x] Fake-CLI, temporary-database, API and presentation regression coverage.
- [x] Acceptance follow-up: revision-checked inline note editing and confirmed content-cleared
      tombstone deletion, preserving historical snapshots/Retry and source availability.

Validation: Node.js 24.22.2 lint, typecheck, format:check and all 873 full-suite tests passed;
45 focused final web tests passed. Webpack production and worker builds passed. Default pnpm
build failed inside/outside the sandbox with the known Turbopack CSS worker port-binding error.
Production Chrome passed the reference/fake-CLI flow plus existing proposal, long-chat and
persistent-navigation regression suites. Detailed evidence and limitations: PROJECT_CONTEXT.

Note-management follow-up validation: Node.js 24 lint/typecheck/format:check and all 878 tests
passed. Focused production Chrome note management and the existing reference acceptance flow
passed with disposable data; Webpack and worker builds passed. Default Turbopack still fails
inside/outside the sandbox on its CSS worker port binding. See PROJECT_CONTEXT for full evidence.

Operator acceptance checklist:

- [ ] Renew AI Conversations disclosure; reference an old user message and completed reply.
- [ ] Reference a saved note, inspect recipient notice, remove/reselect it and send.
- [ ] Navigate to each source and return; verify text and references survive tab/settings changes.
- [ ] Switch conversations; confirm references never appear in the destination composer.
- [ ] Try five references, oversized/over-budget sources and a lost-response resend.
- [ ] Stop/interrupt a turn; manually Retry and inspect the same selected context.
- [ ] Repeat persistent project navigation, long Chat/Tasks/Notes reading, Task Details actions,
      Kanban destination colors, source disclosures and proposal edit/approval flows.
- [ ] Check all four accents, narrow/short windows, zoom, Safari and touch/virtual keyboard.
- [ ] Exercise an authenticated real conversation separately; automated QA uses fake CLIs only.
- [ ] Edit/cancel/save a note; verify creation time, updated time and stale-change feedback.
- [ ] Cancel and confirm Delete at desktop/360px; check focus and that a new note gets a fresh sequence.
- [ ] Edit a selected note, then send; compare the current context with an older stored snapshot.
- [ ] Delete a selected note; verify Send is blocked until removal and historical previews/Retry
      preserve the earlier text with Source unavailable.

Drafts/references are scoped to the mounted conversation and are not durable across reload or
conversation replacement. Selected source text over 20,000 characters is refused with guidance;
partial-source selection and file attachments remain deferred. See SPEC §22 / ARCHITECTURE §20.

### Later functional work (unscheduled)

- Safe permanent deletion of eligible tasks, proposals and conversations.
- Audit and optional operator-approved transfer of local working-tree changes into managed
  task workspaces.

## 11. C5.2a — Conversation Context Usage & Observability Foundation

Selected bounded milestone (2026-11-19), following the C5-00 audit.

- Capture current CLI usage/cache/model metadata and observed compaction; preserve distinct
  selection/answer invocations with exact application sizes and existing history/source budgets.
- Add nullable attempt telemetry (migration 0016), preserving Stop/Retry/restart and scoping.
- Add reusable Context Details with unavailable/unknown/partial states; no invented occupancy.
- Exclude native session migration, agentic tools, file attachments, task execution changes
  and shell/layout redesign. C5.1/C5.3 and richer C5.2 telemetry remain future work.
- Acceptance: parser dedup/cache tests, separate Project-Aware calls, Stop/Retry/restart retention,
  historical nulls, API project isolation, consent regressions, Node.js 24 checks and focused
  production browser QA at narrow/desktop widths in violet/ocean/teal/amber.
- Operator checklist: migrate 0016 explicitly, inspect a real Claude and Codex reply plus
  Project-Aware selection/answer; Stop/Retry; inspect historical rows; verify keyboard disclosure,
  tabs/drafts/reading position and narrow layout. Repeat Safari/touch/zoom checks manually.


## 12. C5.2b — Provider usage feasibility audit (historical record, 2026-11-25)

The operator supplied successful authenticated findings for Codex 0.166.0 App Server quota/activity
reads and Claude 2.1.317 headless `/usage`. The earlier report retained neither the full successful
Claude argument list nor raw fixtures. It is feasibility evidence, not a reproducible launch profile.
Persistent native sessions and populated-session context measurements were not validated.

## 13. C5.2c — Provider Account Usage & Conversation Diagnostics UX

- Implement fixed read-only Codex/Claude adapters, whitelisted contracts, bounded process launches,
  sanitized native fixtures, application-scoped guarded API and coalescing five-minute memory cache.
- Add AI Providers/Usage to App Settings, explicit Refresh, last-success timestamps, stale/error/
  unavailable/missing states, used semantics, native names and local reset times across all accents.
- Consolidate C5.2a attempt diagnostics in existing conversation Settings, keeping all persisted
  telemetry accessible and occupancy unavailable. No production conversation/task runtime migration.
- Independently reproduce successful authenticated probes; document exact arguments and the
  necessary usage-only omission of Claude's slash-command-disable flag. Other tool restrictions stay.
- Acceptance: parser/native fixtures, nulls/credits/semantics, sanitized process errors, timeout/output
  limits, fixed commands without repository/model turns, cache concurrency/expiry/stale behavior,
  scoped API guards, Settings responsiveness, all themes and retained conversation diagnostics.
- Manual operator checklist: in App Settings verify both CLI logins independently, compare native
  quota rows and reset instants with CLI output, Refresh, test missing login/CLI in a disposable
  environment, and confirm stale timestamp after a failed refresh. Inspect old/new/Retry attempts
  through conversation Settings; confirm no context percentage, unchanged drafts/history/scrolling.
  Repeat Safari, touch/virtual keyboard, zoom and short-window checks. No commit/push is requested.

C5.2c validation: Node.js 24.22.2 lint/typecheck/format:check and all 909 tests passed, plus a
final focused 10-test account-adapter run. Authenticated Codex and Claude reads succeeded; native
quota-only fixtures and exact invocations are retained. Final Webpack web and worker builds passed;
default Turbopack failed inside/outside the sandbox with its known CSS-worker port-binding issue.
Production Chrome passed all 12 width/accent combinations, explicit Refresh, missing/stale states
and conversation attempt access/header stability with intercepted usage and disposable metadata.
The manual checklist in §13 remains open for live Settings comparisons and platform checks.

## 14. C5.2d — Native-session and populated-context feasibility (prototype delivered 2026-11-26)

Evaluate provider-native session lifecycle, authenticated populated-session context measurements,
Stop/Retry/restart semantics and source-sharing compatibility in disposable probes. Produce evidence
and a bounded migration proposal before any production execution changes. Do not infer occupancy
from accumulated token consumption or fresh-invocation request character budgets.

Outcome: isolated harness, sanitized fixtures and findings in `prototypes/native-sessions/`
(README is the report; never imported by production code). Live results on Codex 0.166.0 and
Claude 2.1.317: both resume by explicit ID across processes and survive interrupt and manual
compaction. Claude `get_context_usage` gives a turn-free, reported-or-estimated measurement under
the restricted no-tool profile; Codex only provides `tokenUsage.last` after completed turns
(`total` is cumulative). Codex App Server still runs built-in MCP resource tools with all tool
features disabled, so its no-tool policy is not enforceable. Interrupts/crashes leave provider
context ahead of the SQLite ledger. Recommendation: no production migration yet; a Claude-only
opt-in pilot with session generations and reset rules (README §7–8); Codex stays fresh-invocation.

## 15. C5.2e — Claude native sessions: opt-in production pilot (implemented 2026-11-26; operator acceptance pending)

Scope:
- An opt-in, Claude-only, Trusted Local pilot of native Claude Code sessions per conversation, with one conversation-level context indicator.
- Codex conversations and the default fresh-invocation path are unchanged.
- No new repository access, task execution or Git operations.
- Contract: `ARCHITECTURE.md` §15.12. User-facing behaviour: `SPEC.md` §25.

Implementation gate (2026-11-26, Claude Code 2.1.317, `prototypes/native-sessions/src/pilot-gate.ts`): passed.
- `--tools ""` gives `init.tools: []` on both create and resume.
- `get_context_usage` answers after `result` in the same process without `initialize`.
- A pinned `--model` is accepted on resume.
- An unknown `--resume` ID and a reused `--session-id` both fail closed.
- Resume works from any cwd.
- The only per-session file is `projects/<cwd-slug>/<id>.jsonl`, and exact-ID cleanup leaves nothing behind.

Delivered:
- Migration `0017_native_sessions`: additive. It adds the `conversation_native_sessions` table and two nullable opt-in columns on `conversations`. Rollback means turning the pilot flag off: the old code ignores the new table and columns.
- Native launch profile and stream-json follow-up protocol.
- Generation planning, confirmation, abandonment and restart reconciliation.
- Invalidation on settings and source-access changes.
- Scoped transcript cleanup.
- The `PUT …/conversations/:id/native-session` opt-in route.
- A settings card and the header indicator.
- Tests: core, agents, gate, database, worker end-to-end with a stateful fake CLI, web API and rendering.

Manual authenticated acceptance checklist (operator, disposable project, `AI_AGENT_MANAGER_NATIVE_SESSIONS_PILOT=1`):
1. An existing conversation shows "Context: Unavailable" and the pilot card is Off. Nothing changes until you opt in.
2. Opt in (checkbox and button). The header shows "new session on next reply" and no other setting changed.
3. Send a codeword, then ask for it back. The header shows `Context N / 1M · x%`, and the diagnostics label the second attempt "native session 1 (resumed)".
4. Stop a long reply. The header shows "session reset", and the card shows the transcript cleanup as deleted. Retry or the next message starts generation 2, seeded from the saved history, and the codeword is still recalled.
5. Change the model. The next reply starts a new generation and passes the new `--model`.
6. Project-Aware: allow source sharing, reply, then withdraw it. The session is reset and the next reply is refused until access is allowed again.
7. Restart the worker during a reply. The turn is Interrupted and the next reply starts a new generation (`ambiguous_turn`).
8. Turn the pilot off for the conversation. The transcript is deleted and replies use fresh invocations again.
9. Check that `~/.claude/projects` has no folders for `conversation-scratch-native-*` generations that were reset.
10. A Codex conversation shows Unavailable and cannot opt in.

Remaining limitations:
- Automatic compaction is not exercised live; only its observation is handled.
- Capabilities stay unverified, so Strict mode still refuses.
- Provider-side retention cannot be verified.
- Conversation deletion does not exist.
- Codex remains blocked: it needs a supported no-tool or dynamic-tools-only thread mode.

## 16. C5.3 — Unified context mentions for files, tasks and notes (implemented 2026-11-26; operator acceptance pending)

Scope: inline `@`/`#`/`&` mentions in the Chat composer that become structured references. Contract:
`ARCHITECTURE.md` §23; behaviour: `SPEC.md` §26. No migration, no new provider capability, no task
mutation, no slash commands.

Delivered:
- Core mention/snapshot contracts, native-session reference keys, shared candidate classifier.
- Database resolution of note/task/file mentions with project/conversation scoping and Retry guard.
- Mention search route and send-time file eligibility check; worker pinning of mentioned files.
- Composer autocomplete, highlighting, chips, sent-message highlighting and provenance.
- Tests: core, database, worker (fresh and native sessions, Stop/Retry), web logic, rendering
  and API with a disposable repository (consent, traversal, symlinks, ignore/sensitive rules).

Manual acceptance checklist (disposable project):
1. In a General Chat, type `@`: tasks and notes appear; the list explains that files need
   Project-Aware Chat. `#` shows only tasks, `&` only notes.
2. Switch to Project-Aware with source sharing allowed: `@nest` finds nested files by path.
   `.env`, ignored files and symlinks are never offered.
3. Keyboard only: Arrow keys, Enter/Tab insert, Escape closes; Ctrl/⌘+Enter sends; Shift+Enter
   adds a line. Typing an e-mail, a URL with `#anchor`, `a && b` or `` `@x` `` opens nothing.
4. Mention two tasks with the same title; each token carries its own short ID and the sent
   provenance names the right task. The tasks are unchanged afterwards.
5. Edit one character of a token: its chip disappears. Remove a chip: its token disappears.
6. Send a message mentioning a long file: Sources under the reply mark it "mentioned by you"
   and "excerpt". Delete a mentioned file before the reply runs: Sources list it as not supplied.
7. Withdraw source sharing: file suggestions disappear and a send with a file mention is refused.
8. Native-session conversation: mention the same task twice; the second delta notes it was
   already provided. Edit the task and mention it again; the new text is sent.
9. Reload the conversation: highlighted tokens and provenance remain.
10. Check 360–1440px widths and all accents: no horizontal overflow, the list stays usable.

Remaining limitations:
- Notes are searchable only within the current conversation (the existing note privacy model);
  cross-conversation notes are not offered.
- File suggestions use the same 100,000-entry tree cap as Project-Aware retrieval; paths longer than
  the 240-character label limit are not offered.
- Binary/non-text content is detected only when the file is read; such a mention is then reported
  as not supplied rather than refused at send.
- The composer highlight is a visual mirror; screen readers get the chip list instead.
