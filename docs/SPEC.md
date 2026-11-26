# AI Agent Manager — Product Specification (MVP)

**Status:** Draft v0.14 — UI-04D explicit message/note references and immutable turn snapshots (§22); v0.13 — C4.2: safe untracked source awareness before UI-04; v0.12 — C4.1: current tracked working-tree source context before UI-04; v0.11 — C4: Project-Aware conversations with controlled source-code context (§18.1, §18.6, §18.9, §18.10); v0.10: C3.1: task proposals are generated from one selected AI reply (§18.1, §18.8); v0.9: AI Conversations C3 delivered: explicitly requested task proposals, operator editing and individual Approve to Backlog (§18.1, §18.8); v0.8: AI Conversations C2 delivered: CLI-backed planning turns with a separate consent and provider-specific model selection (§18.1, §18.4, §18.9); v0.7: AI Conversations C1 delivered: project-scoped conversations, language modes and operator notes (§18.1, §18.4); v0.6: task archiving (§7.1) and managed worktree cleanup (§9.1) accepted for Manual Task Management v1 (TM-02); v0.5 added execution security modes (Trusted Local / Strict Isolated, §12.1); v0.4 specified AI Conversations (§18)\
**Date:** 2026-11-11 (UI-04D; prior snapshot: 2026-11-07; v0.10: 2026-11-07, v0.9: 2026-11-07, v0.8: 2026-11-07, v0.7: 2026-11-06, v0.5: 2026-11-04, v0.3: 2026-11-03)\
**Product type:** Local-first web application for orchestrating coding agents\
**Audience:** Single user (the application owner)

> **Purpose:** Define **what** the application must do, its product constraints, and acceptance criteria. API design, database schemas, code organization, adapter internals, and process management belong in `ARCHITECTURE.md`.

## 1. Product vision and principles

AI Agent Manager is a local control center for software development tasks executed by **Claude Code** and **OpenAI Codex**. It connects existing local Git repositories (including repositories hosted on GitHub or Gitea), provides a separate Kanban board for each project, schedules tasks across agents, and enables human review before any generated changes are committed or pushed.

**Primary workflow:** select project → create task with prompt and agent → enqueue → create dedicated branch and Git worktree → execute → review → approve → commit and push to the task branch.

A planned **AI Conversations** capability adds project-scoped (**Project AI**) and project-independent (**Global AI**) discussion, planning, architecture decisions and task proposals. It is specified in §18 and is not part of the MVP acceptance criteria in §14.

Core principles:

1. The application runs locally. Its metadata database and managed worktrees are stored on the user's computer.
2. Agents work in **dedicated per-task worktrees**, never directly in the user's primary repository checkout.
3. MVP supports two agent runtimes: Claude Code and Codex, with **at most one running task per runtime** by default, regardless of model selected.
4. Agents must not independently publish changes. **Only explicit user approval triggers commit and push.**
5. The application never automatically merges into `main`, `master`, `develop`, or any other base branch.
6. Stopping an agent, closing the application, or discarding a result must not silently delete generated files.
7. Tasks are independent in MVP. The user manually controls task ordering and branch selection; automatic task dependencies are out of scope.
8. User-facing discussions may be in Polish, while product documentation, agent instructions, technical prompts, code, and the application's UI are written in **English**.
9. AI conversations (§18) are advisory: they never start agents, modify repositories, or publish changes. Their proposals take effect only after explicit user approval.

## 2. MVP scope

### In scope

- Library of multiple local Git repositories stored in unrelated filesystem locations.
- Standard Git repositories regardless of hosting provider (GitHub, Gitea, or any Git-compatible remote).
- Separate Kanban board and task collection for every project.
- Global dashboard showing running tasks, queued work, tasks requiring attention, and agent utilization.
- Global and per-project agent instructions, augmented by task prompts and existing repository instruction files.
- Assignment of either Claude Code or Codex to each task, with an optional **task-level model selection** (`Default` or a supported model identifier).
- Project default base branch with a task-level override.
- Dedicated task branch and Git worktree created when execution begins.
- Persistent global queue, project and task priorities, and one active task per agent; ability to pause scheduling.
- Run, Stop, Retry, and conditional Resume support; partial changes are preserved.
- Execution history, statuses, logs, and observable results.
- Review of tracked and untracked file changes; follow-up prompt during review; discard or approve changes.
- Commit and push approved changes **only to the task branch**, without merging.
- Detection of unexpectedly interrupted tasks on application startup.

### Out of scope

- Multi-user accounts, permissions, collaboration, and shared boards.
- Hosted execution, remote runners, or internet-accessible control of the application.
- Automatically detecting, enforcing, or scheduling task dependencies.
- Live conversational input or answering agent questions **while a task runs**. Follow-up prompts are provided after execution, during review. (AI Conversations, §18, are separate from task execution and do not change this.)
- Automated code review by another agent or side-by-side solution comparison.
- Automatic merges, pull request creation, and GitHub/Gitea API integrations.
- User-installable adapters for new agent CLIs, arbitrary custom providers, and multiple named configuration profiles for the same CLI. The implementation should remain adapter-extensible without a plugin-management UI.
- Cost/token analytics and detailed historical reporting.
- Automatic resolution of merge conflicts and dependency-aware scheduling.

## 3. Domain concepts

| Concept | Definition |
|---|---|
| **Project** | An entry representing an existing local Git repository and its base branch, remote, priority, and instructions. |
| **Task** | A Kanban item containing a title, prompt, priority, selected agent runtime, optional model selection, and base branch. |
| **Task Run** | A single execution attempt; a task may have multiple runs. |
| **Agent runtime** | A supported local coding CLI/adapter: Claude Code or OpenAI Codex. Each runtime has a shared execution-capacity limit across its models. |
| **Model selection** | A task-level option: `Default` (defer to the CLI configuration at run time) or an explicit model identifier supported by the chosen runtime and user account. |
| **Agent adapter** | The runtime-specific integration behind a common execution contract, allowing future agent runtimes to be implemented without changing task or scheduling concepts. |
| **Workspace / Worktree** | A dedicated Git working directory for a task. |
| **Base branch / base SHA** | The selected starting branch and the precise commit used to create a task branch. |
| **Review** | The stage where the user inspects generated changes and decides what happens next. |
| **Scheduler** | The global component that selects eligible queued tasks for available agents. |
| **Conversation** *(planned, §18)* | A persisted AI discussion with scope `global` (no project) or `project` (exactly one project). |
| **Execution Mode / Conversation Mode** *(planned, §18)* | Execution Mode performs a Kanban task in a worktree; Conversation Mode discusses and plans, with no repository write access by default. |
| **Architecture decision** *(planned, §18)* | A user-approved, durable project knowledge record that is independent of the conversation it came from. |
| **Task proposal** *(planned, §18)* | An AI-drafted task that becomes a `Backlog` task only after user review and approval. |

## 4. Screens and navigation

### 4.1 Projects library (`Projects`)

- Display all connected projects, including name, local path, remote, default base branch, and basic task counts.
- Add a project by selecting or entering an **existing local directory**.
- Validate that the directory exists and is a Git repository; detect remotes and available branches; allow selection of a default base branch.
- A repository **does not** have to be located inside the AI Agent Manager source directory.
- Edit project name, priority, instructions, and repository settings.
- Removing a project from the library must **not** delete its Git repository. Warn when tasks or retained worktrees are associated with it, and require an explicit decision about those resources.

### 4.2 Project Kanban (`Project Board`)

- Show only tasks belonging to the selected project.
- Primary columns: **Backlog**, **Queued**, **In Progress**, **Review**, **Done**.
- Additional supported states: **Stopped**, **Interrupted**, **Failed**, **Discarded**. These may be surfaced via supplementary columns, filters, or conspicuous status indicators; final UX remains an implementation design decision.
- Moving a task into `Queued` explicitly makes it eligible for automated execution; this **does not guarantee immediate execution**.
- Task cards show at least title, agent runtime, selected model (or `Default`), priority, status, and branch information.
- Archived tasks (§7.1) are hidden from the default board and listed in a separate **Archived tasks** view of the same project, where they can be opened and restored.
- Task details expose the prompt, run history, logs, results, changed files, and actions appropriate to its state.

### 4.3 Global dashboard (`Overview`)

- Show currently running tasks across all projects.
- Show counts for queued tasks, reviews pending, and attention-required issues (`Failed`, `Interrupted`, failed pushes).
- Display Claude and Codex runtime capacity, such as `0/1` or `1/1`, regardless of which model a task selects.
- Preview upcoming queue order, including project, priority, and assigned agent.
- Provide global `Pause Queue` / `Resume Queue` controls and direct navigation to individual tasks.

### 4.4 Settings

- Global agent instructions.
- Agent runtime availability and execution limits; MVP defaults to **one concurrent task per runtime**.
- No separate named agent profiles in MVP; model choice is configured on each task.
- Scheduler mode: automatic queue processing or manual execution; automatic is the default.
- Managed data and worktree locations, without requiring manual folder maintenance during regular use.

## 5. Task creation and configuration

### Required fields

- Project.
- Title.
- Task description / prompt.
- Agent runtime: `Claude Code` or `Codex`.
- Model: `Default` (the initial selection) or an explicit model from the selected runtime's supported choices.
- Base branch (inherited from the project by default, overridable per task).

### Optional MVP fields

- Priority: `Critical`, `High`, `Normal`, `Low` (default: `Normal`).
- `Urgent` flag to override normal queue ordering.
- Creation timestamp and queue-entry timestamp.

Model selection requirements:

- Switching the agent runtime resets any incompatible model selection to `Default` rather than silently passing a model intended for another runtime.
- `Default` means **do not pass an explicit model override** to the CLI; use whatever model its local configuration resolves when the run begins.
- For explicit selections, store the **actual CLI model identifier** rather than only a friendly display label.
- The UI must not promise that a model is available merely because it appears in a list. Actual support depends on installed CLI version, account entitlements, and current provider availability.
- MVP may provide a small maintained list of candidate model identifiers for each runtime; automatic discovery of an authoritative available-model catalog is not required. Invalid or unauthorized model choices must fail transparently with a recoverable task state and actionable feedback.

New tasks start in `Backlog`. Saving a task **must not** launch an agent or create a worktree.

## 6. Global scheduler

- A single scheduler coordinates tasks across all projects.
- Only explicitly queued, eligible tasks may be started.
- Default ordering: `Urgent` → project priority → task priority → time enqueued.
- If the top task requires a busy agent, the scheduler may start a lower-ranked eligible task assigned to a free agent; one busy provider must not block the other.
- MVP limit: **one active Claude Code task and one active Codex task**, for a maximum of two simultaneous runs. Selecting different models for the same runtime does **not** create additional slots.
- `Pause Queue` prevents **new** runs from starting but does not stop active runs.
- Priority changes affect **future** scheduling and do not preempt running tasks.
- Claiming a task and reserving an agent slot must be atomic to prevent duplicate or over-capacity execution.
- Interrupted tasks must not be restarted automatically after application recovery.

## 7. Task lifecycle

### Product-level states

| State | Meaning | Available actions |
|---|---|---|
| `Backlog` | Saved but not authorized to execute. | Edit, move to `Queued`. |
| `Queued` | Waiting for scheduler and agent availability. | Reprioritize, return to `Backlog`. |
| `In Progress` | An agent process is working. | Inspect logs, **Stop**. |
| `Review` | Execution ended and changes await a decision. | **Approve & Push**, **Request Changes**, **Discard**. |
| `Stopped` | The user intentionally stopped execution. | Inspect, Resume, Discard. *(Retry from this state: future, §11.)* |
| `Interrupted` | Execution was unexpectedly interrupted or could not be reconciled on restart. | Inspect, Resume, Discard. *(Retry from this state: future, §11.)* |
| `Failed` | Execution failed. | Inspect, Retry, Discard. |
| `Discarded` | The user rejected the result. | Inspect history; Remove local worktree when eligible (§9.1). |
| `Done` | Approved changes were committed and successfully pushed to the task branch. | Inspect commit, branch, and history; Remove local worktree when eligible (§9.1). |

Archive and Restore (§7.1) are not lifecycle actions and do not appear in this table: they change only whether a task is shown on the default board.

### Lifecycle rules

- Task status and individual `Task Run` status are distinct; a new attempt does not overwrite previous run history.
- `Request Changes` creates a **new run** incorporating review feedback while preserving the existing task branch/worktree; resume the agent session when feasible.
- On execution error, preserve files and present diagnostics. Exit code `0` alone does not prove that the implementation is correct.
- `Done` requires both a successful commit **and** a successful push. If push fails after commit, retain the commit and allow a safe push retry without duplicating it.
- Completed and discarded tasks remain in history until explicitly deleted by the user. *(Permanent task deletion is deferred; Manual Task Management v1 offers only reversible archiving, §7.1.)*
- *(TM-03, 2026-11-06.)* Returning a `Queued` task to `Backlog` also withdraws its pending start request: queueing it again never inherits an earlier Start. Once a task has a worktree (it has run at least once and was returned to `Backlog` after Request Changes, Retry or Resume), its base branch can no longer change, because later attempts continue in that worktree; other fields stay editable in `Backlog`.

### 7.1 Task archiving

**Accepted v1 behavior (Manual Task Management v1, TM-02, decided 2026-11-06):**

- **Archive** is a reversible, organizational **visibility flag**. It is not a lifecycle state, not an execution outcome, and not deletion. It is separate from `Discarded` (a decision about the result) and from Remove local worktree (§9.1).
- An archived task keeps its **original status** and its complete history: runs, events, review decisions, Retry/Resume decisions, publications, Git operations, workspace records and timestamps. Archiving or restoring does not change the task's update time.
- Archiving never starts an agent, performs a Git operation, or removes a worktree or branch.
- **Eligible to archive:** `Backlog`, `Done`, `Discarded`, `Failed`, `Stopped`, `Interrupted`, and only while no run is active, no start request is pending, no Approve & Push publication is active or waiting for a push retry, and no worktree removal is requested or running.
- **Not eligible:** `Queued`, `In Progress` and `Review`; they still wait for the worker, an agent or an operator decision.
- **Visibility:** archived tasks are hidden from the default board and from the project's active task counts; they are listed in the project's Archived tasks view (with a separate count) and remain fully inspectable on their task page, including Review Changes and the worktree panel.
- **While archived** the task accepts no lifecycle action or edit (Queue, Retry, Resume, Discard, Request Changes, Approve & Push, field edits); the user restores it first. Remove local worktree (§9.1) stays available, because it does not change the task.
- **Restore** returns the task to the board with the status it had. Archive and Restore are idempotent.

## 8. Agent execution and instructions

- The system exposes two execution adapters for authenticated local Claude Code and Codex tooling. Both implement a common execution contract so a future third runtime can be added in code without redesigning tasks, the scheduler, or reviews.
- The UI offers one agent runtime selector and one **model selector per task**, not multiple named profiles of the same CLI.
- Before execution, each adapter translates the optional model identifier to its supported CLI option; when the selection is `Default`, it supplies no explicit model argument.
- An unsupported, retired, or unauthorized model must produce a clear error; the runner must not silently substitute an unrelated model.
- Every run must record the **requested model selection** as a snapshot. Record the **effective model actually used** when the CLI provides trustworthy metadata; otherwise mark it as unknown rather than assuming the requested or default model was used.
- Each run receives the task prompt, global instructions, project instructions, worktree context, and relevant repository instructions such as `CLAUDE.md` or `AGENTS.md`.
- Global and per-project instructions are separate. Existing repository instruction files must not be overwritten automatically.
- **MVP does not support interactive follow-up prompts while the agent is running.** If execution requires interaction, surface a recoverable error or attention-required condition; the user may provide feedback at the review stage.
- Capture at minimum: start/end time, run status, logs/events, agent summary where available, session identifiers when available, and worktree changes.
- Distinguish **process completion** from **human acceptance of generated code**.

## 9. Git and worktree strategy

1. Each task receives a dedicated branch, for example `agent/TASK-123-short-description`, and a dedicated Git worktree.
2. Create the branch and worktree **only when the task first starts**, not at task creation.
3. Every project has a default base branch. Tasks may select another existing branch, including a previously published branch from another task.
4. Before creating a worktree, refresh remote refs (`git fetch`). Resolve the selected base ref (usually its remote-tracking branch) at **execution time**, and persist the exact base commit SHA.
5. The user manually decides when dependent work can start and which base branch it should use. No dependency engine is included in MVP.
6. Worktree operations must not alter the user's primary checkout or currently checked-out branch.
7. Managed worktrees are stored **outside both the AI Agent Manager source repository and the connected project's primary checkout**. The PoC used `/Users/akopton/repos/.agent-worktrees/`; the production location is managed and configurable.
8. Worktree paths must remain unique even when different projects share a display name (e.g., use internal project and task IDs).
9. Use the repository's existing Git remote and local authentication (GitHub, Gitea, etc.); hosting-provider APIs are not required for MVP.

### 9.1 Managed worktree cleanup

**Accepted v1 behavior (Manual Task Management v1, TM-02, decided 2026-11-06):**

- Each task page shows its managed worktree: local path, task branch and commit, base branch and commit, lock state, working-tree state, Git-ignored files, identity verification, and whether removal is available, with every reason when it is not. The listing is read-only.
- **Remove local worktree** is an explicit action with its own confirmation. It is never a side effect of a status change, of Archive, of Discard, or of a schedule; there is no automatic cleanup, retention policy or garbage collection in v1.
- Only an eligible **managed task worktree** may be removed: the worktree recorded for the task's latest attempt, registered with Git as a linked worktree of the registered repository, locked by AI Agent Manager, at its managed location under the configured worktree root, and on the task branch. The main project checkout, other worktrees, and paths supplied by the browser are never targets.
- **Done tasks** are eligible only with a recorded successful push of the latest attempt from that worktree, and only when HEAD and the local task branch are exactly at the pushed commit.
- **Discarded tasks** are eligible only when HEAD and the task branch are still at the recorded base commit (the attempt left no commits).
- In both cases the worktree must contain **no** staged, unstaged, conflicted, untracked or **Git-ignored** files.
- **Refused** (fail closed, with a reason): any other task status (`Review`, `Failed`, `Stopped` and `Interrupted` can still continue in the worktree, `Queued` and `In Progress` may be executing); a pending follow-up attempt or publication; unpublished work, unexpected commits, a switched or moved branch, a missing lock, a relocated worktree, ignored files, or state that cannot be verified.
- Removal deletes only the worktree directory and its Git registration with a non-forced `git worktree remove`. **Local and remote branches are kept**, and nothing is committed, pushed, reset or cleaned.
- The checks run again immediately before removal; if anything changed, nothing is removed. Repeated requests are deduplicated, a request not picked up promptly expires, and an interrupted removal is reconciled from Git state and never resumed automatically.
- Task, run, review, publication and workspace records are kept; the removal and its outcome are recorded, and the task page and Review Changes explain that the worktree was removed.
- **Deferred:** permanent task deletion, forced removal or discarding of uncommitted/untracked/ignored files, local or remote branch deletion, and automatic retention.

## 10. Code review and publishing

### Review experience

- After an agent finishes, enumerate all worktree changes: modified files, new **untracked** files, deleted files, and renames where detectable.
- Show text diffs and identify binary files; allow opening the worktree in an editor.
- Display the agent's summary and any **actually available** test results. Never imply tests were run if they were not.
- Support three decisions:
  - **Request Changes:** supply another prompt; enqueue a subsequent run on the same task/worktree; resume the agent session where supported.
  - **Discard:** reject the result without committing or pushing; preserve history and require an explicit decision before deleting worktree data.
  - **Approve & Push:** approve the reviewed set of changes, then commit and push to the task branch.

### Approve & Push requirements

- Before committing, verify that the current files **still match the exact reviewed snapshot**. If anything changed since review, require a new review.
- Revalidate the worktree, current branch, and relevant Git conditions before mutating repository history.
- Create a meaningful commit message linked to the task ID/title, and record the resulting SHA.
- Push **only to the task branch** on the configured remote.
- **Never merge automatically** into the base branch or open a pull request in MVP.
- On commit/push failure, preserve state, present a clear error, and allow retrying the failed step without accidentally repeating completed operations.
- Approval/publishing is distinct from any later integration of the task branch by the user.

## 11. Stop, retry, resume, and crash recovery

### Stop

- The user can stop a task only while it has an active run.
- Request graceful agent termination, then force termination after a defined timeout when necessary.
- Release an agent slot only after confirming that the run is no longer active; consider child processes as well as the parent process.
- Stop terminates the agent CLI's **process group**. Descendants that started their own process group or session may survive (SEC-01). The UI describes Stop accordingly and never claims that every descendant process was terminated.
- **Never delete the worktree or partial output automatically.**
- Move the task to `Stopped` and allow inspection of remaining changes.

### Retry and Resume

**Accepted v1 behavior (Manual Task Management v1, TM-01, decided 2026-11-05):**

- **Retry** (from `Failed`) and **Resume** (from `Stopped` or `Interrupted`) only return the task to `Queued`. No agent starts until the user explicitly clicks Start execution, which applies the normal consent, trust and capacity checks.
- **Retry** continues in the task's existing worktree and keeps its partial changes (tracked and untracked). If the worktree cannot be continued safely (moved, unlocked, branch switched, commits made), Retry is refused and nothing is reset, cleaned or recreated. If the failed attempt ended before a worktree existed, the next Start creates one.
- **Resume** starts a **new** agent CLI session in the retained worktree, with the original prompt and a note that earlier changes are present. The previous Claude Code/Codex conversation is not restored.
- When a previous agent process may still be running, the app **fails closed**: it refuses while the recorded process group still exists, and when that cannot be determined it requires the user to confirm that the old agent is no longer running. The app cannot detect processes that left the agent's process group (§11 Stop, SEC-01).
- Pending review feedback of a failed follow-up attempt is sent again with the retried attempt.

**Future capabilities (not in v1):**

- **Retry from scratch:** a fresh, safe workspace from the base branch, or an explicit choice of how to handle existing partial changes; never overwriting them silently.
- **Native session resume:** continue the previous agent conversation, only when the particular adapter supports session continuation and the workspace remains compatible. Not guaranteed.
- Retry from `Stopped`/`Interrupted` as an action distinct from Resume.
- Retain the history and inspectable results of previous attempts.

### Application shutdown and restart

- On orderly shutdown, the worker attempts to stop its active runs cleanly while preserving files and metadata.
- Sudden shutdown or system failure may interrupt agents without warning. At startup, reconcile persisted run state against actual processes and worktrees.
- Unresolved runs become `Interrupted` and appear prominently on the dashboard.
- **Never automatically restart interrupted tasks.** The user decides whether to inspect, retry, or resume.
- Preserve stable identifiers and logs for troubleshooting.

## 12. Safety and data integrity

- The product is **single-user and local-first**, but coding agents can execute commands on a real machine. A Git worktree **is not a security sandbox**.
- Agents must not commit, push, switch branches, write outside authorized workspaces or access sensitive files. **Prompt instructions alone are insufficient.** How this is handled depends on the execution security mode (§12.1):
  - In **Strict Isolated Mode**, the required restrictions must be enforced and independently verified.
  - In **Trusted Local Mode**, they are **not** enforced. The limitation is communicated explicitly, and unexpected Git mutations are detected after each run.
- Verify actual tool permissions/sandbox guarantees for both adapters during implementation. Do not claim protections that cannot be enforced.
- Do not store provider passwords or authentication tokens in SQLite. Reuse official local CLI login flows and existing Git authentication.
- Validate paths, Git refs, branch names, and execution arguments. Avoid interpolating untrusted values into shell command strings.
- Destructive operations (including discarding files or removing worktrees) require explicit confirmation and must never target a primary repository checkout implicitly.
- Keep the local API bound to localhost by default, with appropriate protections against untrusted origins and cross-site requests.

### 12.1 Execution security modes (SEC-02, decided 2026-11-04)

**Personal-use MVP threat model.**

- **Who and what.** One trusted human operator on their own macOS account. Repositories are owned by the operator or come from trusted collaborators. Claude Code and Codex are the CLIs the operator already uses manually. There is no multi-user or hosted execution.
- **What is still not trusted:**
  - The agent's behavior: model mistakes, overreach, and prompt injection from repository content, dependencies, tool output or fetched web content.
  - Third-party code the agent runs, such as package installs and build scripts.

  The agent therefore runs with the operator's account permissions but is **not** treated as trusted.

**Trusted Local Mode** (MVP execution mode):

- **Explicit opt-in.**
  - The operator enables it in Settings after reading a versioned disclosure. It is off by default.
  - Each repository must be marked trusted for local execution.
  - A changed disclosure requires renewed acceptance.
- **Safeguards that still apply:**
  - the verified repository and task worktree;
  - the verified CLI binary and version, the exact arguments, working directory and environment bound to the authorization;
  - no elevated privileges;
  - mandatory timeouts, output limits and cancellation;
  - the existing worktree lifecycle safeguards;
  - publishing (commit and push of the task branch) only through the trusted Approve & Push flow.
- **The UI states plainly, before enabling and on every run:**
  - The worktree is the agent's working directory, **not** an OS-enforced boundary.
  - The agent may read and write other files, use local credentials (SSH keys, Git credential helpers, CLI logins) and reach the network, as far as the operator's account allows.
  - The agent **could independently run `git commit` or `git push`** if its CLI tools and the OS allow it. The application detects unexpected Git mutations after the run where it can, but does not prevent them.
  - Stop terminates the process group, not every possible descendant.
  - The agent CLI may keep its own local records outside the application's control. Claude Code can persist session transcripts under `~/.claude/projects/`, which may include prompts, replies, tool inputs and repository content.
  - A run that ends successfully does not show that the task was done. Only the change review shows what changed.

**Strict Isolated Mode** (deferred):

- Every required control must be enforced by a mechanism that has been independently verified for the exact CLI version and launch configuration. The gate is fail-closed.
- It is not available until verified enforcement exists. That needs the deferred VM-based verification (M1-04B.2) and OS-level isolation work.
- It is never silently downgraded to Trusted Local Mode.

**Rules for both modes:**

- Each run records the mode it ran under.
- No mode borrows the other's security claims.
- Risk acknowledgements never authorize Strict execution.
- Conversation Mode (§18) needs its own, separate opt-in and never gains repository write or task-start permissions from Execution Mode settings.

## 13. Persisted data

One local SQLite database stores **metadata**, while source code remains in Git repositories and worktrees.

Required data domains:

- **Projects:** name, local path, remote, default base branch, priority, instructions.
- **Tasks:** project, title, prompt, agent runtime identifier, selected model identifier or `Default`, priority, base branch, status, archived time (§7.1).
- **Task runs:** attempts, run status, timestamps, exit information, agent runtime identifier, requested model snapshot, effective model if verifiable, agent session ID, logs/events.
- **Workspaces:** worktree path, task branch, base SHA, lifecycle/resource state, and the history of worktree removal requests and their outcomes (§9.1).
- **Reviews:** feedback, reviewed change snapshot, decisions, decision history.
- **Git operations:** commit SHA, remote/branch push target, operation state and errors.
- **Scheduler settings:** paused state, scheduling mode, availability and concurrency limits **per agent runtime**, not per model.

Recorded history must allow the user to reconstruct the sequence of runs, reviews, and publishing decisions for each task.

## 14. MVP end-to-end acceptance criteria

The MVP is complete when the following scenarios work on a safe test repository:

1. **Connect a project:** register an existing local Git repository, detect its remote, and set a default base branch without modifying unrelated directories.
2. **Multiple projects:** connect a second repository and switch between isolated project Kanban boards.
3. **Task, model, and base branch:** create a task with agent runtime, `Default` or explicit model, prompt, and an overridden base branch; the task does not run until explicitly queued.
4. **Execution:** moving a task to `Queued` eventually starts the assigned agent in a newly created task branch/worktree and records the base SHA.
5. **Capacity:** two Claude tasks never run concurrently even if they select different Claude models; an available Codex can run alongside one Claude task.
6. **Dashboard:** show running, queued, review-ready, and attention-required tasks across all projects.
7. **Stop:** stopping a running task terminates its execution (the agent CLI's process group; surviving descendants outside the group are a documented limitation, SEC-01), preserves generated files, frees agent capacity, and allows inspection.
8. **Crash recovery:** after unexpected shutdown and restart, the app marks unreconciled runs `Interrupted`, preserves worktrees, and does not restart them without user action.
9. **Review:** show tracked and untracked changes; a follow-up prompt during review triggers a further run for the same task.
10. **Discard:** discarding does not publish code or silently delete the workspace.
11. **Approval:** `Approve & Push` verifies the reviewed snapshot, commits changes, and pushes **only to the task branch**, without merging it.
12. **Review consistency:** changes appearing after review block approval until reviewed again.
13. **Push failure:** an authentication or network error is visible and the push can be retried without duplicating the commit.
14. **Instructions:** global and project-specific instructions are supplied to the relevant agent execution.
15. **Queue pause:** pausing the scheduler prevents new runs from starting while leaving current runs untouched.
16. **Model selection:** task creation defaults to `Default`; an explicit model is passed to the selected runtime when supported; switching runtimes clears incompatible model choices.
17. **Model errors and history:** a model rejected by the CLI is surfaced as a recoverable error without a silent fallback, and each run preserves its requested model plus the effective model when verifiable.
18. **Security mode (added 2026-11-04, SEC-02):**
    - No task executes until the operator has explicitly enabled Trusted Local Mode and marked the repository as trusted.
    - The UI shows the mode and its disclosure for every run.
    - An agent commit, push to a local-path remote, or change to shared Git metadata or the main checkout during a run is reported after the run and blocks `Approve & Push` until the operator reviews it.

## 15. Verified proof-of-concept findings

The following behaviors were **manually verified** on macOS with a local test Git repository and separate worktrees:

- Claude Code and Codex CLIs were installed and authenticated.
- Both agents were launched from a TypeScript/Node.js script and created files inside the specified Git worktree.
- For Claude, runner `TASK-003` exited with code `0`, leaving `math-utils.ts` untracked.
- Stopping Claude in `TASK-005` terminated its process (observed exit code `143`) while partial changes remained on disk.
- Stopping Codex in `TASK-006` terminated its process via `SIGTERM`, with partial changes still present.
- Independent worktrees were successfully created from the same `main` commit.

**Not yet verified:** reliable session resumption, child-process cleanup after cancellation, restart reconciliation, enforced Git commit/push restrictions, complete automated change review, and the `Approve & Push` flow.

## 16. Open design decisions for `ARCHITECTURE.md`

These decisions do not change MVP scope but must be resolved before implementation:

- How to enforce agent command restrictions and prevent commits/pushes outside the human approval flow. *(Decided for the MVP: Trusted Local Mode does not enforce them; it discloses and detects. Enforcement is the deferred Strict Isolated Mode, §12.1.)*
- Internal separation and transitions for task, run, and Git-operation states.
- Reliable worker communication and UI log streaming.
- Log storage format, retention, and disk usage policy.
- Worktree cleanup policy after `Done` or `Discarded`. *(Decided for Manual Task Management v1: explicit, confirmed, fail-closed removal of eligible worktrees only, §9.1. Retention policy and forced cleanup remain open.)*
- Safe retry semantics when a previous attempt left partial files.
- UX for auxiliary states (`Failed`, `Stopped`, `Interrupted`, `Discarded`).
- How to maintain candidate model lists, validate model identifiers, and capture verifiable effective-model metadata for each CLI.
- Review snapshot integrity checks and staging rules for untracked files.
- AI Conversations technical questions are tracked separately in §18.12.

## 17. Agreed technology direction

| Area | Technology |
|---|---|
| Language | TypeScript |
| Web application | Next.js + React |
| UI | Tailwind CSS + shadcn/ui |
| Drag and drop | dnd-kit |
| Backend / worker | Node.js + TypeScript; independent local agent worker |
| Persistence | Local SQLite + Drizzle ORM |
| Validation | Zod |
| Coding agents | Claude Code + OpenAI Codex (official CLI/SDK), adapter-extensible |
| Model choice | Selected per task; `Default` or explicit runtime-supported model ID |
| Git | Git CLI + Git worktrees |
| Live updates | Server-Sent Events (SSE) |
| Queue | Durable SQLite-backed queue |
| Repository organization | pnpm workspaces |

## 18. AI Conversations (planned extension)

### 18.1 Status and scope

AI Conversations is an agreed product capability, specified here so that the MVP's data model and adapter boundaries do not block it. It is **not part of the MVP acceptance criteria in §14**. It is delivered as a separate workstream (`IMPLEMENTATION_PLAN.md` §8) and has its own acceptance criteria (§18.11).

AI Agent Manager then has three complementary capabilities:

| Capability | Purpose |
|---|---|
| **Projects & Kanban** | Manage local Git projects, delegate tasks to Claude Code or Codex, execute them in isolated worktrees, review, approve and publish (§1–§17). |
| **Project AI** | Discuss, plan, evaluate architecture, record decisions and propose tasks **within one project's context**. |
| **Global AI** | General conversations, analysis, brainstorming, research and summaries **without any project association**. |

Project AI and Global AI are two **scopes** (`project` and `global`) of one shared **AI Conversations** module, not separate implementations.

Nothing in this section changes the existing requirements for Kanban, scheduling, agent execution, Git safety, worktrees, review, approval or publishing. In particular, conversations never start agent execution, never modify repositories and never publish changes.

The "no live conversational input while a task runs" exclusion (§2) still applies. AI Conversations are not a channel into a running task.

**Delivery status (2026-11-07).** The workstream is planned as C1–C4 (`IMPLEMENTATION_PLAN.md` §8):

| Milestone | Delivers |
|---|---|
| **C1** *(delivered)* | Project conversations with runtime, model and language settings, a durable history and a UI. Persistence and UI only. |
| **C2** *(delivered)* | Real CLI-backed planning conversations (Conversation Mode) in Trusted Local Mode with a separate consent. |
| **C3** *(delivered)* | Explicitly requested task proposals and their individual approval into Backlog (§18.8). **C3.1** *(delivered)*: proposals are generated from one selected AI reply. |
| **C4** *(delivered)* | Project-Aware conversations: relevant committed source files of the project's repository are selected, read read-only by the application and sent as bounded excerpts, with sources shown under each reply. |

Global AI (§18.5) and architecture decisions (§18.7) remain specified but are not yet scheduled.

**C1 behavior.**

- A conversation belongs to exactly one project.
- The user can create conversations, change their title, runtime, model and language, and save **notes**.
- A note is stored in AI Agent Manager only. It is never sent to Claude Code or Codex, and no reply is generated or simulated.
- The UI labels notes as notes and states that AI replies arrive in C2.
- Nothing in C1 starts an agent, creates a task or worker command, or runs a Git operation.
- Archive, delete and note editing are deferred. A project with conversations cannot be disconnected, as with tasks (§4.1).

**C2 behavior.**

- The composer offers **Send to AI** and **Save as note**. A sent message is a `chat` message; a note stays a note and is still never sent to a CLI.
- Sending stores the message and a reply request (a **turn**) and returns immediately. The worker runs Claude Code or Codex and stores the reply. The page shows the turn as waiting, generating, stopping, answered, failed, stopped or interrupted, and refreshes itself while a turn is active.
- A reply is stored **only** when the CLI completed and produced text. A failed, stopped, timed-out or interrupted turn stores no reply and shows an actionable reason (CLI missing, not signed in, model rejected, timeout, …). Nothing is retried automatically; **Retry** asks again for the latest unanswered message.
- At most one turn per conversation is active. While it is, new messages and notes are refused, so a reply always directly follows its message.
- Each turn snapshots the runtime, model and language; changing the settings affects later turns only. Every reply shows the runtime, the requested model, the model the CLI reported (Claude Code only) and the language.
- Replies are rendered as Markdown (code blocks, lists, headings, emphasis, links); nothing in a reply is executed or acted on.
- AI replies need a **separate AI Conversations acceptance** in Settings (§18.2). Trusted Local execution consent and project trust do not enable conversations, and the conversation acceptance enables nothing else. Strict Isolated conversations are refused (fail-closed).
- Conversations still never create, queue or start tasks, create worktrees, run Git operations, commit, push or publish. Task proposals (C3) and project context (C4) are not part of C2.

**C3 behavior.** (Details in §18.8.)

- The conversation page has a **Task proposals** panel, separate from the transcript, with an explicit **Generate task proposals** action and an optional focus text. Ordinary chat never produces proposals.
- A request is accepted only with the AI Conversations acceptance, when no reply or other request of the conversation is pending, and after at least one answered exchange. It uses the conversation's current runtime, model and language and its answered chat history (never notes); it adds no message to the history.
- Valid proposals appear as **Draft** cards. Each can be edited (title, prompt, runtime, model, priority, base branch), **Rejected**, **Reopened** after rejection, or **Approved to Backlog**. The AI's suggestion stays visible next to edited values.
- **Approve to Backlog** creates exactly one task in the conversation's project, in `Backlog`, with the proposal's current values, and links the card to it. It never queues or starts the task, creates a worktree or runs Git; a repeated approval returns the same task.
- Malformed, partial, failed, stopped and interrupted requests are shown with their reason; nothing is retried automatically, and **Retry** is explicit.
- Project knowledge, task history and repository files are still not sent (C4).

**C3.1 behavior (refinement, 2026-11-07).** Proposal generation is contextual to one AI reply instead of a separate form:

- Every AI reply stored by a completed turn has a compact **Generate tasks** action directly below it, with an optional **Focus**. User messages, notes, failed or interrupted turns and pending replies have none. The separate generation form below the transcript is removed.
- The request sends **only that reply's text** as the planning source, plus the fixed output contract and language rule and the optional focus. Earlier or later messages, other replies, the operator's messages, notes and the conversation history are not sent.
- The state of the latest request from a reply (waiting, generating, failed, stopped, interrupted, generated) appears under that reply, with Stop, Retry and **View proposals**. Clicking Generate tasks again after it finished is a deliberate new batch.
- The Task proposals panel stays below the transcript with the same editing, rejection, reopening and approval. Proposals are grouped in batches; each batch and card names its source reply and links back to it.
- Proposals made by C3 before this refinement are kept and labelled as generated from the whole conversation; they cannot be retried.

**C4 behavior (2026-11-07).** Conversations can use the project's source code. Conversation Mode stays planning and analysis only.

- *Context modes.* Every conversation has a context mode, shown in the header and editable in its settings:
  - **General Chat**: the C2 behavior. Only the answered conversation history is sent; no repository file is read or sent.
  - **Project-Aware**: for each new message, relevant files of the conversation's project are selected, read by AI Agent Manager and sent as bounded excerpts together with the history.

  Conversations created before C4 are General Chat. A new conversation chooses the mode explicitly (General Chat is preselected). A turn keeps the mode it was sent with; changing the mode affects later messages only.
- *Separate permission.* Project-Aware messages require the project's own **source-sharing permission**, granted on the conversation page after a short disclosure, bound to the repository identity (common Git directory) and the disclosure version, and withdrawable at any time. The AI Conversations acceptance, Trusted Local execution consent and project execution trust neither imply it nor are implied by it. Without it, Project-Aware messages and retries are refused (`conversation_source_access_required`); the permission is re-checked when the worker claims the turn, before files are read and immediately before each CLI launch, and a withdrawn permission fails the turn with nothing sent. The AI Conversations disclosure changed with C4 (version `2026-11-07.2`), so the operator accepts it again once.
- *What is read (C4.2, extends C4.1).* Current on-disk contents of eligible Git-tracked and untracked source and documentation files in the project's registered checkout, including staged and unstaged edits and tracked additions. Git's index determines tracked membership; Git’s standard ignore rules determine untracked candidates. New saved files require no staging or commit. HEAD is retained as repository identity and tracked-byte provenance. Ignored files, managed task worktrees and Git internals are excluded; nothing is written to the repository; no branch is required; no repository script runs. Sensitive files (environment files, keys, credentials), dependency and build directories, local databases, binary, generated, minified and lock files, files the checkout's ignore rules match, symlinks, submodules and files over 512 KiB are excluded.
- *How files are chosen.* The CLI first receives a catalog of readable paths (and files matching words of the message) and answers with a structured request for at most 8 files (optionally line ranges) and 5 literal searches. AI Agent Manager validates every request against the current eligible catalog and its exclusions, and reads the excerpts itself. If the selection reply is unusable, a keyword search selects the files instead and the reply says so. The model never reads files itself and its request can only name files to read.
- *Limits.* At most 400 lines and 20,000 characters per excerpt, 60,000 characters of excerpts per message, 30,000 characters of earlier history (General Chat keeps 60,000). Refused, omitted and truncated content is listed for the operator and stated to the model.
- *Sources.* Each Project-Aware reply has a compact **Sources** list: the commit, the excerpts actually supplied (path and line range), searches, refused or left-out paths, whether the selection fell back to keyword search, and any file paths the reply mentions that were not supplied. Only what the application retrieved is listed.
- *Freshness.* Every message rereads the repository at its current HEAD; excerpts of earlier turns are never resent. When HEAD changed since the previous Project-Aware reply, the model and the Sources list say so.
- *Switching back to General Chat.* No file is read or sent any more. Earlier Project-Aware replies remain in the conversation history (as in C2) and may quote code; the settings say so.
- *Proposals (C3.1).* Generate tasks under a Project-Aware reply additionally sends the reply's source references (paths and line ranges at the commit; never file content) so task prompts can name the files, while the source-sharing permission is still allowed. Approval to Backlog is unchanged.
- *Failures.* A missing, moved or replaced repository, a checkout without a commit, a Git read failure, a refused permission or a failed file-selection run fails the turn with a visible reason; nothing is stored as a reply and nothing is retried automatically.
- *Honest limits.* The CLI still runs as the operator, with the C2 conversation launch profiles; these are CLI settings, not OS-enforced isolation, and the CLI can communicate with its provider. Repository content is untrusted data: it can only become text in a prompt and never triggers an application action.

**C4.1 refinement (2026-11-07, before UI-04; extended by C4.2 below).** The existing two-stage selection, consent checks, exclusions and excerpt budgets remain. Source-sharing disclosure `2026-11-07.2` requires renewed per-project permission, now bound to checkout and common-Git-directory filesystem identities. A replaced repository at the same path is refused until the operator reviews and renews permission. General Chat, Stop/Retry/recovery, task proposals and task execution permissions are unchanged.

- Selected files are opened through a trusted, descriptor-anchored reader that rejects absolute paths, traversal and symlinks in every component, including replacements after discovery. Type, size and file identity/timestamps are checked during the read. Missing, unsafe, oversized, conflicted or changing files are refused conservatively.
- Searches are literal and bounded to 200 eligible paths and 8 MiB per retrieval, with existing file/line/context limits unchanged. Search line numbers and excerpts use the same captured bytes. Catalog preparation reads names only, rather than automatically reading repository contents. Limited searches are disclosed.
- Sources distinguish **current working tree** from legacy **committed-only** replies. Each captured file records whether its bytes match HEAD, differ from HEAD, or are a tracked addition, with a SHA-256 digest, read time and exact supplied line ranges. HEAD, branch and filesystem identity are retained. This is a collection of individual file captures, never a claim that the whole repository is clean or analyzed.
- Later turns reread relevant files even when HEAD is unchanged. Files can change after capture; Sources describe the bytes actually supplied. Full source contents are never persisted in SQLite. Task proposals receive references and the source mode only, without rereading or injecting repository content.
- macOS and Node.js 24 are supported. Building the trusted reader requires Xcode Command Line Tools; missing reader or unavailable no-follow support fails closed, with no fallback to unsafe filesystem reads. Other platforms remain unverified.

**C4.2 — Safe untracked source file awareness (2026-11-07, before UI-04).**

- The names-only catalog includes tracked and nonignored untracked paths within the same 100,000-entry cap and 24,000-character planning budget. Untracked files require a recognized source/configuration/documentation extension or an explicitly supported basename (Dockerfile, Makefile, CMakeLists.txt, LICENSE, NOTICE). Unknown types are excluded. Existing sensitive, dependency, build, database, generated, binary, symlink, submodule and size exclusions still apply. Git applies nested `.gitignore`, `.git/info/exclude` and configured global excludes; ignored paths are never enabled by this feature.
- Managed task worktrees stay excluded: registered linked worktrees are refused, nested repositories/worktrees are not traversed by untracked discovery, and the canonical configured managed-worktree root and protected managed-directory names remain excluded. No recursive application filesystem scan is introduced. Git commands have time/output caps and fail closed on overflow.
- Model selection and bounded literal-search fallback cover eligible untracked files too, including an explicitly named root-level file such as `test.ts`. No file content is read during catalog preparation, and no model tools or execution privileges are added. All existing search/excerpt/context budgets remain.
- Source-sharing disclosure `2026-11-07.3` requires renewed per-project permission for this expanded scope. Identity and permission rechecks remain. Reads reuse the native descriptor-relative helper, revalidate tracked/untracked membership and ignore rules before and after capture, and reject deletion, symlinks, oversized or changing files. Captures remain individual rather than repository-wide atomic snapshots.
- Sources and prompts identify untracked captures as **Untracked · Local**, with SHA-256, capture time and exact line ranges. Untracked content is never compared or attributed to HEAD; HEAD is separately labelled as a repository reference. Later turns reread saved bytes; staging a file changes later provenance to tracked. Optional additive record fields preserve historical metadata and legacy Sources. Task proposals carry local/HEAD provenance without file contents; their approval behavior is unchanged.

### 18.2 Execution Mode and Conversation Mode

| | **Execution Mode** (existing) | **Conversation Mode** (new) |
|---|---|---|
| Purpose | Perform a Kanban task | Discuss, plan, analyze, propose |
| Trigger | Scheduler claims a queued task | User sends a message |
| Workspace | Dedicated task worktree | No repository workspace; the application supplies context |
| Repository write access | Within the task worktree only | **None by default** |
| Results | Worktree changes → review → approve → publish | Messages, proposed decisions, proposed tasks; all require user approval |
| Lifecycle | Task runs (§7) | Conversation turns (§18.9) |
| Capacity | One active task per CLI (§6) | Not yet decided (§18.12) |

Both modes may share adapter infrastructure (CLI discovery, process execution, model selection, event normalization). Each mode has its own runtime policy and lifecycle.

**Conversation Mode is not described as read-only, sandboxed or isolated unless that is actually enforced** by verified runtime isolation for the selected CLI, as required for Execution Mode by M1-03. Instructions to the model are defense in depth, not enforcement.

**Security modes (§12.1).** Conversation Mode can also run in a Trusted Local variant. It needs its **own** opt-in and disclosure, separate from Execution Mode's. Execution Mode acceptance or repository trust never enables conversations, and conversation acceptance never grants a worktree, repository write access, task queueing or publishing. In Trusted Local conversations, the CLI still runs in a scratch directory with a conversation launch profile (preferring no tools). The UI states that the CLI may read files the operator's account can read, and never calls the conversation read-only unless that is enforced.

### 18.3 User stories

1. As the user, I start a global conversation to brainstorm or analyze something unrelated to my projects, choosing Claude Code or Codex and optionally a model.
2. As the user, I keep several global conversations and return to any of them later.
3. As the user, I open a project's AI section and start a conversation that already knows the project's approved documentation and accepted decisions.
4. As the user, I add specific source files to a project conversation so the agent can analyze them, without letting it change the repository.
5. As the user, I run several conversations for one project (for example "auth redesign" and "test strategy"), each with its own history and shared project knowledge.
6. As the user, I turn a conclusion from a conversation into an architecture decision, review it and accept it so it becomes project knowledge.
7. As the user, I ask the AI to break a feature into tasks, edit the proposals, and create the ones I approve in the project's Backlog.
8. As the user, I ask a global conversation to propose tasks and explicitly choose which project they belong to before anything is created.
9. As the user, I switch a conversation to another agent or model for future messages without losing its history.
10. As the user, I stop a response that is taking too long, and see a clear error when a CLI fails.

### 18.4 Agent and model selection

- Conversations use the **locally installed CLIs supported by AI Agent Manager**: Claude Code and Codex initially, through the same adapter abstraction as Execution Mode.
- Direct provider APIs, separate API keys or separate API billing are **not required**. Authentication reuses the CLIs' official local login, as in §12.
- Each conversation has a current agent runtime and model selection (`Default` or an explicit model identifier), with the same rules as tasks (§5, §8). `Default` passes no model override; unsupported models fail visibly, with no silent fallback.
- The user may change the runtime or model for **future** messages. Past messages keep the runtime and model that produced them.
- Each conversation has a **language mode** for discussion and generated text:

  | Mode | Behavior |
  |---|---|
  | `pl_technical_en` *(default)* | Discussion in Polish. Technical prompts, task titles, code identifiers and other technical artifacts in English. |
  | `pl` | Discussion and generated text in Polish. |
  | `en` | Discussion and generated text in English. |

  The user can change it at any time; it applies to future replies. C1 stores the mode; C2 turns it into CLI instructions. The application UI itself stays in English.
- The model is chosen from a **provider-specific selector** (C2, shared by tasks and conversations): `Default` first and recommended, a small, versioned catalog of models and aliases for the selected runtime only, and **Custom model ID** for anything else. The stored value is the exact CLI identifier. The catalog is curated, not discovered, and it does not state what the signed-in account may use: the CLI decides when a run or turn starts, and an unavailable model fails visibly without fallback. A model listed for the other runtime is refused for this one; custom identifiers are checked for shape only. Saved custom identifiers stay as they are and are shown as custom. Switching the runtime resets the model to `Default`, as before.
- Each assistant message records the requested runtime and model, and the effective model only when the CLI reports it trustworthily.
- Claude Code and Codex are **not assumed** to offer identical streaming, session persistence, model switching, context limits or security controls. These are capabilities to verify per CLI (§18.12).

### 18.5 Global AI

*(Not scheduled in C1–C4. C1 conversations always belong to a project.)*

- The user can create, list, rename, archive and delete multiple global conversations.
- A global conversation is **not associated with any project**.
- It is suitable for general discussion, technical analysis, brainstorming, summaries and research.
- Its history is stored locally in SQLite.
- It **never automatically receives** project repositories, project documents, decisions, task history or other private project context. Including project material in a global conversation requires an explicit user action for that specific content.
- The user chooses the agent runtime and model.

### 18.6 Project AI

- Each project conversation belongs to **exactly one project**; a project can have many conversations.
- Project conversations share relevant **project knowledge** but keep separate message histories.
- Project context may include, as selected or configured by the user:
  - project instructions and approved project documentation;
  - accepted architecture decisions (§18.7);
  - task history (titles, prompts, outcomes, review notes);
  - **explicitly selected** source files from the project's repository.
- File access is **read-only by default**. Files are read by AI Agent Manager and passed as context. The agent is not given a repository or worktree path to work in. This describes what the application grants; it is not a claim of enforced isolation (§18.2).
- The user can see what context is sent with each message.
- Project conversations **never modify repository code**. Implementation happens only through tasks (§18.8) in Execution Mode.
- Context from one project is never included in another project's conversations or in a global conversation without explicit user authorization.
- The user chooses the agent runtime and model.

*C4 status (2026-11-07):* repository source context is delivered as **Project-Aware** mode (§18.1 "C4 behavior"): files are chosen per message by the model from an application-built catalog and validated and read by the application, rather than selected by the operator, and the user sees what was sent in the Sources list of each reply. Explicit operator file selection, project instructions, accepted decisions and task history as context are not delivered yet.

### 18.7 Architecture decisions

*(Not scheduled in C1–C4.)*

- From a project conversation, the user (or the AI, on request) can draft an **architecture decision**: title, context, decision, consequences and alternatives considered.
- A draft becomes project knowledge **only after explicit user approval** (`Proposed` → `Accepted`). The user can edit it before accepting, or reject it.
- Accepted decisions are stored as project knowledge **independently of the conversation**. They remain available, and may be included in future project context, even if the originating conversation is deleted.
- Deleting a conversation never deletes accepted decisions. A decision keeps a reference to its origin while that conversation exists.
- A later decision can supersede an accepted one. History is retained; the superseded decision is marked, not deleted.
- Decisions are stored in the application database. Exporting them to repository files (for example ADR Markdown) is not automatic. Any export would go through the normal reviewed and approved change flow.

### 18.8 Planning-to-Kanban workflow

```text
Conversation → Proposed Plan → Task Proposals → User Approval → Project Backlog
            → Manual Queueing → Agent Execution → Review → Approve & Push
```

- The AI can propose a plan and **one or more task proposals**.
- Each proposal has the fields required to create a task (§5): title, prompt, agent runtime, model (`Default` or explicit), priority and optional base branch.
- The user can review, edit, reject or accept each proposal individually before any task is created.
- An accepted proposal creates a task through the **same validation and creation rules as manual task creation**. It belongs to the selected project and **enters `Backlog`, never `Queued`**.
- Conversations **never queue tasks, start agents, create worktrees, commit, push or publish**. Queueing remains an explicit user action (§4.2, §6).
- Tasks created from proposals keep a reference to their originating conversation and proposal while those exist. Deleting the conversation does not delete the tasks; it only removes the reference.
- A project conversation proposes tasks for its own project.

**C3 implementation (2026-11-07).**

- *Explicit request only.* Proposals are generated only when the operator asks for them (**Generate tasks** under an AI reply since C3.1; optional focus up to 2,000 characters). A dedicated request runs Claude Code or Codex through the same Conversation Mode consent, gate, launch profiles, scratch directory, timeout and Stop as a chat turn. The AI never receives an approval or task-creation capability, and ordinary replies are never parsed into proposals.
- *Context (C3.1).* Exactly one selected AI reply, loaded by the application by its ID and snapshotted when the request is made; retries reuse that snapshot. No other message, note or history is sent. *(C3 originally sent the answered exchanges up to the request, within the C2 history budget; notes were never sent.)* The conversation's runtime, model and language at request time are used. With `pl_technical_en`, task titles and implementation prompts are written in English and explanations in Polish; `pl` and `en` keep their C2 rules.
- *Structured output.* The AI must reply with one JSON document (`proposals[]` with `title`, `prompt`, optional `priority`, `rationale`, `dependencies`, and an optional `note`). The application validates it: a reply that is not such a document (prose, truncated, several documents) stores nothing and is shown as failed; invalid items are skipped and counted; at most 12 proposals are kept per request; an empty list is a valid answer, shown with the AI's note.
- *Defaults.* A proposal belongs to the conversation's project. Its runtime and model default to the conversation's at request time, its base branch to the project default, its priority to the AI's suggestion (`Normal` if none). The AI cannot choose the runtime, model or branch.
- *Lifecycle.* `Draft` → `Approved` (final) or `Rejected` → (Reopen) `Draft`. Only drafts can be edited; every edit and action names the proposal revision the operator saw, so a stale page never overwrites newer edits. Editing, rejecting or approving never changes the conversation history, and a later request never changes existing proposals.
- *Approval.* An explicit operator request. It uses the manual task creation rules (model/runtime compatibility, existing explicit base branch, project ownership) and creates exactly one `Backlog` task atomically with the proposal's status change; repeats return the same task. The task carries no conversation metadata; the origin is recorded on the proposal and shown on the task page.
- *Not in C3:* global conversations and target-project selection, bulk approval, dependency tracking, conversation deletion, project file context (C4).
- A **global conversation** may propose tasks only after the user **explicitly chooses and confirms the target project**. Choosing a target project does not automatically add that project's context to the global conversation.

### 18.9 Conversation persistence and context

- Conversations, messages, summaries, decisions and proposals are stored locally in SQLite, as metadata alongside the rest of the application data (§13).
- **Permanent conversation history is separate from the context sent to a CLI.** The context for a turn is assembled per message, from a selection of history, summaries and project knowledge, and may be much smaller than the full history.
- Conversations support summaries, so long histories can be condensed for future context while the full history stays available to the user.
- Changing the agent runtime does **not** transfer native CLI sessions between Claude Code and Codex. The new runtime receives context assembled by AI Agent Manager from the stored history.
- Responses stream to the UI. The user can cancel a response; a cancelled or failed response is stored with that status and never silently lost or presented as complete. *(C2: the turn status is stored and shown, and the page refreshes while a turn runs, but the reply text appears only when it is complete; token streaming and keeping partial text of a cancelled reply are deferred. A cancelled or failed turn stores no reply text at all.)*
- Credentials, tokens and secrets are not stored. Content the user deliberately sends to a conversation is stored as conversation history.
- Project data stays scoped to its project unless the user explicitly authorizes otherwise.
- *C4:* repository excerpts are part of the per-turn prompt only; they are never stored in the conversation history or the database. A turn stores a retrieval record (commit, paths, line ranges, limits; never file content). Summaries are still not implemented; histories are bounded by character budgets.

### 18.10 Safety and privacy

- Conversations are advisory. Every effect outside the conversation (accepting a decision, creating tasks) requires an explicit user action.
- Conversation Mode runs only after its runtime policy for the selected CLI has been checked before launch:
  - In Strict Isolated Mode, required restrictions are fail-closed: if they are not enforced, the turn is refused with an actionable explanation rather than run with weaker protection.
  - In Trusted Local Mode (separate opt-in, §18.2), the turn runs under the accepted disclosure, but still never with repository write access or task-start permissions.
- Repository content and documents passed as context are **untrusted input**: they may contain instructions aimed at the model. They must never be able to trigger application actions without user approval.
- Sending a message sends its assembled context to the provider behind the selected CLI, under the user's account. The UI must make this visible, especially for project source files.
- Deleting a conversation requires confirmation. It removes the conversation's messages and pending proposals, but not accepted decisions or created tasks.

### 18.11 Acceptance criteria (AI Conversations)

1. **Global conversations:** create two global conversations, exchange messages with Claude Code in one and Codex in the other, and see both histories after an application restart.
2. **No project leakage:** a global conversation's context never contains project data unless explicitly added.
3. **Project conversations:** two conversations in one project share accepted decisions but have separate histories. A conversation in another project sees none of the first project's context.
4. **Read-only files:** a selected source file is included as context. The conversation cannot change the repository or any worktree, and no claim of isolation is shown unless it is enforced. *(C4: met for model-selected files of Project-Aware conversations with fake CLIs and disposable repositories; operator-selected files are not offered.)*
5. **Model selection:** `Default` and explicit models work as for tasks; an unsupported model fails visibly without fallback; switching the runtime keeps history and starts a fresh native session.
6. **Streaming and cancellation:** a response streams. Cancelling stops the CLI and stores the partial response as cancelled.
7. **Decisions:** a drafted decision becomes project knowledge only after acceptance, and survives deletion of its conversation.
8. **Task proposals:** proposals can be edited. Accepted proposals create tasks in `Backlog` with an origin reference. Nothing is queued or executed automatically. *(C3: met for project conversations, with fake CLIs; see `IMPLEMENTATION_PLAN.md` §8.)*
9. **Global-to-project proposals:** proposals from a global conversation require explicit selection and confirmation of a target project.

### 18.12 Open technical questions (to verify during implementation)

These are **not** confirmed capabilities:

- Per CLI: streaming output format, native session persistence and resume, model switching within a session, context-window limits and reporting, structured output for proposals, and effective-model metadata. *(C3: proposals use a prompt-level JSON contract validated by the application; the CLIs' own schema options are not used yet.)*
- Per CLI: whether Conversation Mode can run with **no tools** or read-only tools, whether that can be verified as enforced, and whether repository instruction files or settings are loaded from the working directory.
- Whether web search or browsing (useful for Global AI research) can be enabled safely, and how it is controlled.
- Whether conversation turns share the per-CLI execution capacity of §6 or use separate limits, and how provider rate limits affect concurrent use.
- How large selected files and histories are bounded, summarized and presented. *(C4: bounded by fixed character, line and file limits and presented in the Sources list; summaries remain open.)*
- What happens to a project's conversations and decisions when the project is disconnected (§4.1 requires an explicit decision about associated resources).

---

**Next:** `ARCHITECTURE.md` — data model, module boundaries, orchestration, process control, and security design.  
**Then:** `IMPLEMENTATION_PLAN.md` — small, verifiable milestones built on the successful PoC.


## 19. UI-04A — Project Workspace Navigation (2026-11-07)

UI-04A is the first stage of the broader UX improvement plan, after C4.2. Selecting a
project opens its Overview and establishes a shared workspace with the project name,
All projects / Switch project, and Overview, Kanban, Conversations and Settings links.
Nested task/review pages belong to Kanban; conversation details and creation belong to
Conversations. Section navigation is available without returning to the project list,
wraps on narrow screens and exposes keyboard focus and the active page semantically.
Existing feature pages, task lifecycle, consent systems and publication behavior remain.

Routes: `/projects/:projectId` (Overview), `/board` (Kanban), `/conversations` (list),
`/conversations/:conversationId` (conversation), `/settings` (Project Settings), with the
last four paths relative to the project root. Existing `/tasks/:taskId[/edit|/review]`
paths and proposal/task/origin/source-message links remain valid. `/edit` redirects to
Project Settings. Direct list links continue to open the list. Browser-session memory
per project restores the last conversation from the Conversations workspace link and
the last board query from the Kanban link; new browser sessions start with canonical
links, and unavailable browser storage falls back to them. Visits never count as activity.

Project Settings owns repository registration preferences, instructions, execution trust,
source-sharing permission and disconnect. Reuse existing validated controls, with no
silent opt-in or merged consent. App Settings (`/settings`) retains the application-wide
execution disclosure, independent AI Conversations acceptance, appearance and themes.
The existing saved-settings return to Project Overview is preserved.

Global Overview shows up to two Recent Projects, each linking to its workspace with
its name, a reliable activity category and timestamp. Rank by the latest persisted project
creation/settings update, task creation/update/lifecycle timestamp, conversation creation/
update/message/note, or completed task execution. Ties use project ID ascending; completion
wins category ties within a project. No source text or prompt is queried. Source-sharing
changes now update the existing project settings timestamp, including revocation. No
migration, visit tracking, analytics or worker command is added. Historical permission
revocations without a timestamp cannot be reconstructed; archive/restore also have no
complete timestamp history and are not used for ordering. Add Project and View All Projects
remain small actions; the Projects library is preserved.

Deferred UX work is tracked in `IMPLEMENTATION_PLAN.md` §10. Individual feature-page
redesigns and destination-status action color changes are outside UI-04A.


## 20. UI-04B — Conversations Workspace Layout (2026-11-07)

Refines the historical C2 composer and C3.1 panel placement above, without changing their
commands, context assembly or approval guarantees. A shared project conversation sidebar is
available on conversation list, new and detail routes. It shows titles, runtime and persisted
recent activity, ordered by the existing updated timestamp. The active conversation is marked;
New conversation stays visible. On narrow screens, a keyboard-operated disclosure hides the
list until requested. The UI-04A project navigation shell is not repeated.

Each selected conversation has three views:

- **Chat:** sent user messages, completed Markdown replies, Sources, message-level Generate
  tasks and existing turn states with Stop/Retry. Manually saved notes do not appear here.
- **Tasks:** all generation history, including pending, failed, interrupted and empty requests,
  plus the existing Draft/Approved/Rejected proposals, editing and individual Approve to Backlog.
- **Notes:** ordered, timestamped local notes and a secondary **Save as Note** composer. Notes
  never enter AI context. Note editing and deletion remain deferred.

The header summarizes runtime, model, language and context mode. **Conversation settings** is
an initially collapsed native disclosure in that header; it reuses the existing revision-guarded
form. Source-sharing permission still lives in Project Settings, with a link from this panel.
Routine context details are collapsible in Chat; missing consent/source permission stays visible.
Chat has one primary **Send to AI** action. Ctrl/Command+Enter submits; plain Enter adds a line;
IME composition and repeated key events do not submit. Limits, validation, busy states,
idempotent request IDs and the prohibition on adding notes during an active turn remain.

`?tab=chat|tasks|notes` preserves the view on refresh and supports browser history. Legacy
`#message-…` and `#proposals-…` anchors reveal Chat and Tasks respectively, including when a
conflicting tab query is present. Switching views preserves local drafts and performs no AI,
worker, task or Git command. Existing conversation URLs, approved-task origin links and
UI-04A last-visited conversation paths remain valid. All accents use existing semantic tokens.

UI-04C (message footers, compact Sources/proposals and task UX) and UI-04D (explicit references,
composer chips and final polish) remain deferred. No lifecycle, retrieval, consent, model catalog,
schema, scheduler, permanent deletion or publication behavior changes.


### UI-04B follow-up — Scroll to latest

Opening Chat without a fragment, refreshing it, or switching conversations starts at the latest
messages. Successful Send to AI resumes bottom following. Later replies and delayed content
follow only while the operator is within 96px of the transcript bottom; scrolling farther up
preserves the reading position. Returning from Tasks/Notes retains Chat's position for the same
mounted conversation. Explicit message anchors take precedence, including on refresh; no
composer autofocus is added.

Chat has a bounded, keyboard-focusable transcript with the composer outside its scrolling area.
Scroll management changes only that transcript, leaving project navigation and the sidebar in
place. Pane height fits the available desktop viewport with a 384px readability minimum; the
existing tall mobile/short-window chrome can require ordinary page scrolling to reach Chat.
Once reached, browsing history does not move the page or composer. Oversized composer content
can scroll within its own bounded footer. No API, persistence, context or execution behavior changes.


## 21. UI-04C — Message & Task UX Polish (2026-11-07)

Supersedes the earlier deferred UI-04C placement notes; UI-04A and UI-04B are operator accepted.
Eligible completed assistant replies contain Generate tasks and optional Focus inside a compact
message footer, alongside request progress/errors and View proposals in Tasks. Focus belongs to
that response; generation remains explicit, source-only and idempotent. Ordinary answers never
create tasks. Existing message/batch anchors, tab state and scroll-to-latest behavior remain.

Sources is a subordinate, initially collapsed “N sources” disclosure inside the reply. It shows
repository-relative references, line ranges, available tracked/modified/untracked state, capture
hashes/times, HEAD provenance and existing warnings. Retrieved excerpts are distinguished from
claims not verified by the supplied context. Retrieval, budgets and consent are unchanged.

Proposal cards retain Draft/Approved/Rejected labels, AI suggestion/Edited by you, original values,
revision-guarded editing, source links, validation and explicit Approve to Backlog. Prompts show
at most 240 characters initially, with Expand prompt/Show less; Edit exposes the full prompt.
Approval still creates exactly one Backlog task without authorizing execution.

Task Details repeats its permitted Edit task/Change priority link after the prompt. Origin shows
a source conversation link, an exact assistant-message anchor where available, and at most 600
characters of plain historical conversation content. Missing/legacy origins degrade to a
conversation link or unavailable text. No task record duplicates history or source contents.

Lifecycle buttons use their destination status's semantic token, shared with Kanban indicators:
Queue, Retry, Resume and Request Changes → Queued; Return to Backlog → Backlog; Start → In Progress.
Start remains an asynchronous request and states that the task stays Queued until worker acceptance.
Destructive actions keep their destructive treatment; other controls retain their normal semantics.
Tokens are independent of Violet/Ocean/Teal/Amber, with visible focus, hover and disabled states.

UI-04D is next: explicit message/note references, composer chips and final polish. Attachments,
permanent deletion, scheduler, workspace file transfer and execution/authorization changes remain deferred.


### UI-04C acceptance follow-up — Workspace density

Project Conversations (including list/new/detail) and Kanban use the available workspace width,
with 24px desktop/tablet and 16px phone gutters. Task Details/review and settings/creation forms
retain the existing reading-width container. Wide chat viewports keep assistant/user message
cards bounded to 90ch at body-text size; code blocks scroll within their card.

Project navigation is compact on desktop. Conversation headers keep a prominent title and a
short runtime/model/context summary; Project-Aware remains explicitly labelled. Language and
editable settings remain in the existing keyboard-accessible on-demand disclosure. Blocked
source-sharing consent remains visible and enforced. Chat tabs, transcript and composer use
smaller gaps, a shorter initially two-row chat input, and less repeated guidance. Notes retain
their existing input size. The composer remains separate from transcript scrolling, with no
fixed overlay. Existing anchors, source/proposal links, tab state and scrolling rules remain.
The accepted tall mobile application shell can still require ordinary page scrolling to Chat.
This is a UI-04C acceptance correction; UI-04D is not implemented.


### UI-04C acceptance correction — Unified outer geometry and conversation panels

This supersedes the earlier route-specific outer-width correction and native Conversation Settings
placement above. Historical UI-04A/B behavior and milestone numbering remain recorded.

Every major page uses the same outer application boundary, 16px phone / 24px larger-screen gutters
and 16px top padding. Global Overview, Projects and App Settings align identically. The project
header/navigation sits outside feature-specific reading/form columns, at the same coordinates in
Overview, Kanban, Conversations and Project Settings. Internal task/detail and settings columns
retain reading/form limits without centering or repositioning shared navigation. The application
sidebar is unchanged; stable scrollbar gutters prevent navigation shifts as page length changes.

Each selected conversation has one persistent title/runtime/model/context header and one stable
top-right settings control. Long titles are bounded to two displayed lines with their full title
available. Settings opens in the main panel and changes the same control to **Back to chat**;
return restores the previously selected Chat, Tasks or Notes view. Settings, view contents and
drafts stay mounted. Existing validation, revisions, runtime/model/language/context controls remain.

Chat, Tasks, Notes and Conversation Settings share a bounded frame with stable view navigation.
Message history, proposal generations/cards/editors, saved notes and settings each scroll in their
own designated content region; reading them and switching views never scrolls the outer page.
Chat and note composers remain below their history regions; oversized footer content can scroll
internally. Useful per-view positions and existing initial-latest/near-bottom chat behavior remain.
Explicit message/batch anchors scroll only their relevant region. A 520px minimum keeps small
windows usable; the existing tall phone application shell can require initial outer scrolling to
reach the workspace, after which its views scroll locally.

General AI explanation and consent are in **App Settings → AI Conversations**. Project-specific
repository/source-sharing disclosure and consent remain in **Project Settings**. The conversation
header retains Project-Aware mode; only small actionable consent blockers appear outside the
transcript, linking to the relevant settings. Nothing grants or merges permissions, and disclosure
versions, source retrieval, execution, authorization and lifecycle behavior do not change.
UI-04D remains deferred; UI-04C still awaits operator acceptance.

### UI-04C acceptance fix — Persistent project navigation and task actions (2026-11-08)

The operator confirmed the Conversations behavior. UI-04C overall remains under review.
Project pages now share a bounded desktop workspace beneath the single persistent project header
and Overview / Kanban / Conversations / Settings navigation. Standard Overview, Kanban, Settings,
Task Details/Edit/Review and other nested project routes scroll in that shared content viewport;
the application sidebar and project navigation stay visible. Conversations delegates directly to
its accepted individual panes, without another page scrollbar. Existing outer gutters, internal
reading widths, active project sections and deep links remain.

Task Details uses a dedicated action column separate from title/status metadata at viewport widths
of 1024px and above. Queue, Return to Backlog, Start/Stop and other eligible controls share the
header region. Long titles and changing labels/counts cannot wrap it beneath the title. Below
1024px, title then actions stack deliberately. The lower Edit link is retained. All eligibility,
permission checks, request feedback, polling and asynchronous execution semantics are unchanged;
Queue alone never requests execution.

On phones, the existing tall application navigation remains in normal document flow. An 800px
project frame provides a readable local content region; initial outer scrolling may be needed to
reach it, particularly in short windows. Reading project content then scrolls locally. Standard
page anchors and useful in-memory route positions restore inside the viewport, including streamed
loading states, and yield to operator scrolling. No global body overflow lock is introduced.

## 22. UI-04D — Conversation references and reusable structures (2026-11-11)

- **Reference** on a user message or completed AI reply attaches an explicit quotation to the
  existing Chat composer. **Reference in chat** on a saved note returns to Chat and attaches it.
  Selecting, removing or navigating a reference starts no CLI and changes no saved source.
- Previews identify the role or saved note, show at most 240 characters, link to the original
  stable message/note anchor and have individually labelled Remove controls. The sent user
  message retains bounded provenance previews and source links. Generate tasks remains a
  separate action using only its selected assistant reply; references do not extend its input.
- Notes remain separate from chat and excluded from ordinary context. A note is shared with the
  selected provider **only after sending a new message explicitly referencing it**, or manually
  retrying that message. The composer names the recipient before Send. AI Conversations
  disclosure `2026-11-11.1` replaces the previous unconditional “never sent” statement and requires
  renewed acceptance; CLI profiles, credentials and repository permissions are unchanged.
- The request carries source IDs only. The server resolves them within the current conversation
  and project before storing a user message or queued turn. Missing, foreign or ineligible
  sources cause an actionable error, with no partial turn. Duplicate IDs and more than five
  references are refused. Each source must fit 20,000 characters; together they must fit 30,000.
  Sources are never silently truncated for execution. Existing 20,000-character message,
  60,000-character General Chat history, 30,000-character Project-Aware history and
  60,000-character repository-excerpt budgets remain. Maximum source-content totals are thus
  110,000 characters for General Chat and 140,000 for Project-Aware answers, plus bounded prompt
  framing. References have a separate allowance and do not displace selected history/excerpts.
- Server-resolved quotations are snapshotted atomically with the turn. Execution, queued restart
  recovery and manual Retry use these snapshots; Retry never resolves fresh source text. Request
  ID idempotency includes the ordered reference selection. Repeating the same request returns
  the stored result even if a source later changes; changing references requires a new request ID.
- References enter a separate, clearly labelled untrusted context section before the new message.
  They grant no tools or application actions. Unselected note bodies are excluded; a model may
  naturally quote an explicitly shared note in its answer, which can enter later chat history.
- Existing application/project shells own geometry and scroll boundaries. ConversationViews,
  ConversationPanel, MessageComposer, shared buttons and message footers are reused. One shared
  reference preview serves drafts and sent provenance; state lives within the conversation-keyed
  workspace. Chat/Tasks/Notes/settings round trips retain the draft and references; another
  conversation starts with fresh state. Drafts remain in memory, not browser/SQLite storage.
- Source links use local pane navigation without clearing the draft or focusing the composer.
  Existing latest-message positioning, deliberate older-history reading, keyboard submission,
  same-tick duplicate protection and all four Nebula Graphite accents remain acceptance criteria.

Deferred: safe permanent deletion, optional task-worktree local-change transfer, manual file
attachments, summaries, streaming/partial replies and previously deferred platform/security work.
No scheduler, source-retrieval expansion, publication capability or shell permission is introduced.

### UI-04D acceptance follow-up — Edit and delete saved notes (2026-11-11)

- Saved notes offer inline Edit, Save and Cancel, alongside Reference in chat and a distinct
  destructive Delete action. Editing preserves the note ID, conversation, sequence and original
  creation time; successful edits advance a revision and record/display a modification time.
  Existing normalized 1–20,000-character limits apply. Empty/oversized/stale edits are refused.
- Delete requires an accessible confirmation explaining retained reference copies. It removes the
  note from the active list and clears its current text, retaining an identity/sequence/timestamp
  tombstone. Sequence numbers are never reassigned. This is logical removal, not secure erasure;
  previously sent snapshots, provider records and other copies are not erased. Conversations,
  chat messages, AI replies, turns, proposals and tasks cannot be deleted through these actions.
- Revision checks reject stale Save or a confirmation opened before another edit. Repeating a
  successful scoped deletion is harmless. Deleted notes cannot be recreated by stale edits or
  replaying their original create request. Editing/deleting can occur during an AI turn because
  the turn already owns an immutable reference snapshot; these actions send nothing to AI.
- New reference sends resolve the current saved note content. Existing snapshots and Retry remain
  unchanged after edits or deletion. Historical previews retain their snapshot text and identify
  unavailable sources without a dead link. Unsent selections refresh their preview after a note
  edit; deleted sources show Remove before sending and fail client/server validation before any
  new message/turn is stored. Draft text and other references remain intact.
- Existing panels/scroll ownership/navigation/composers and theme tokens remain authoritative.
  Editors focus only after explicit Edit; Cancel restores the action, deletion confirmation starts
  on Cancel, and successful deletion returns focus to Notes. Save/delete pending states prevent
  duplicate requests; stale errors preserve the editor draft until Cancel/reopen.

## 23. C5.2a — Conversation context usage and observability foundation (2026-11-19)

- Each conversation turn attempt records separate source-selection and answer invocations,
  with provider-reported token/cache counters, model information and observed compaction events.
  No native sessions, iterative tools, file attachments or new source permissions are introduced.
- Context Details is a compact native disclosure under replies and pending/failed attempts.
  Earlier retry attempts retain their own details. The existing header, tabs and scroll owners remain.
- Application prompt characters/UTF-8 bytes, history inclusion/omission and character limits,
  catalog sizes and repository excerpt usage/recorded omissions stay separate from provider tokens.
  Characters mean JavaScript UTF-16 length. No full prompts or additional source text are stored.
- Codex input includes cached input; Claude cache read/creation counters are separate.
  Claude result usage supersedes deduplicated main-loop assistant input/cache observations;
  assistant output placeholders are not used as output totals. Per-model reports are not added again.
- Historical and missing values remain unavailable, not zero. Partial observations are labelled.
  Context occupancy is unavailable in this integration; no percentage is inferred from consumption.
  A reported model window maximum is not an occupancy measurement. No event means compaction unknown.
- Stop, Retry, restart, project scoping, consent and source exclusions retain their current semantics.
  Retry creates fresh telemetry; restart preserves observed usage and closes running invocations.


## 24. C5.2c — Provider account usage and secondary conversation diagnostics (2026-11-25)

- App Settings → AI Providers → Usage shows local Codex and Claude subscription quota windows.
  Percentages mean **used**, never remaining or message-token consumption. Provider bucket names,
  durations and reported reset times retain their meanings. Missing values are Unknown/Unavailable,
  never zero; credit balances and Claude additional-usage fields appear only when reported.
- Account usage is application-scoped, independent of projects, execution consent and source-sharing
  consent. It uses existing CLI logins and fixed read-only local commands, with no repository path,
  model prompt, provider login, credit consumption or publishing action from the application.
- Entering Settings fetches once. Results use a five-minute in-memory cache per provider; Refresh
  explicitly bypasses cached results. Concurrent requests share one probe. Failures retain the last
  successful result as Stale with its original timestamp. There is no background polling, persistence
  or automatic reset-to-zero when a reset timestamp passes. Dates use the browser's local timezone.
- Codex exposes primary/secondary windows and optional credit availability/unlimited/balance fields.
  Optional account activity statistics are deliberately deferred and are not quota utilization.
  Claude exposes server-provided session/weekly/scoped rows and optional additional usage, including
  explicit minor-currency-unit amounts. Disposable diagnostic-session token/cost totals are excluded.
- C5.2c supersedes C5.2a's under-message disclosure placement: one collapsed Conversation diagnostics
  control lives in the existing persistent header's Settings view. All attempts remain individually
  inspectable there, including Retry and historical/missing telemetry. Ordinary chat has no repeated
  technical panels. Stored telemetry/history and execution behavior are unchanged.
- Conversation context occupancy remains **Unavailable**, without a percentage. Fresh invocations
  reconstruct application history/sources; summing consumed tokens cannot measure a persistent
  provider context window. C5.2d is the next native-session/context-measurement feasibility milestone,
  not authorization to migrate the runtime.

## 25. C5.2e — Claude native sessions pilot (2026-11-26)

- Native sessions are **off** for every conversation, including all existing ones, until the operator explicitly enables them per conversation in Conversation settings. That needs the installation's pilot flag, a Claude Code conversation, and acknowledgement of the shown disclosure. Disabling is always available and returns the conversation to fresh invocations.
- While enabled, Claude Code keeps the conversation in its own session between replies, and stores a transcript locally under its configuration directory, outside the AI Agent Manager database. The saved history in AI Agent Manager stays authoritative.
- These events reset the session and seed a new one from the saved history:
  - Stop, a failed or interrupted reply, Retry, and a worker restart during a reply;
  - a change of model, runtime, language or context mode;
  - a change of Claude Code version, launch policy or source-sharing permission.
  The header and settings explain the latest reset.
- When a session is reset or the pilot is turned off, AI Agent Manager deletes the transcript file it created and reports the outcome. It does not claim complete erasure of provider-side or other copies.
- The conversation header shows one context indicator. For an active native session, it shows Claude Code's reported tokens in use and the effective limit, with a percentage derived from those two values. It says when the value is estimated, stale, or read before the current reply. The compaction reserve and threshold are in the tooltip and settings. Otherwise it shows Unavailable. Accumulated token usage is never shown as occupancy.
- Codex conversations always use fresh invocations.

## 26. C5.3 — Unified context mentions for files, tasks and notes (2026-11-26)

- The Chat composer offers inline mentions. Triggers: `@` searches files, tasks and notes; `#`
  searches tasks; `&` searches saved notes. `/` is reserved for future chat commands and does
  nothing yet. A trigger opens suggestions only at the start of the text, after whitespace or an
  opening bracket, outside inline/fenced code, and while the typed query has no whitespace; e-mail
  addresses, URLs (`…/#anchor`), `&&`, Markdown headings and code examples are left alone.
- Suggestions filter as the operator types (names, partial paths, in-order characters), show the
  kind (File/Task/Note) with an icon, plus the directory, task status or note number, and never
  repeat an item. Arrow Up/Down move, Enter or Tab insert, Escape closes until the caret leaves
  that trigger; pointer and touch selection work without moving focus. Ctrl/⌘+Enter still sends
  and Shift+Enter still inserts a newline. The list floats on top of the page, anchored above
  the field (below it when there is clearly more room there), so the composer layout does not
  move and the composer's scroll area never clips it, including on narrow screens. Empty, loading, error, "more results" and limit states
  are shown in the list.
- Inserted tokens read naturally in the message: `@src/app.ts`, `#Fix login` and `&note-7`. Tasks
  that share a title get a short ID (`#Refactor auth [1a2b3c4d]`). Selected tokens are highlighted
  in the field and listed as removable chips. A mention exists only while its exact token is in
  the text: editing or deleting the token removes the structured reference, retyping the text does
  not restore it, and removing a chip removes its token. Several mentions per message are allowed;
  references and mentions together are limited to five.
- A mention is a structured reference (kind, stable ID or repository-relative path, label). The
  label is display text only. The server resolves the identity in the conversation's project
  (tasks) or conversation (notes) and refuses unavailable, foreign or deleted sources with an
  actionable error before anything is stored. Mentioning a task never creates, edits, queues or
  starts it.
- Task and note mentions reuse the existing reference snapshots and limits (20,000 characters
  each, 30,000 together) and work in General and Project-Aware Chat. A task snapshot holds its
  title, status, prompt and modification time as of sending. Existing Reference buttons are
  unchanged; a note cannot be both referenced and mentioned in one message.
- File mentions need Project-Aware Chat **and** the project's current source-sharing permission.
  Otherwise the suggestions explain why files are unavailable and a send is refused with the
  same explanation. Only eligible working-tree files are offered (the Project-Aware path, ignore,
  sensitivity, type and size rules; no symlinks, directories or paths outside the repository).
  Eligibility is checked again on send and again before reading. Only the path is stored. The
  content is read for each reply attempt as a bounded excerpt with the existing repository limits;
  Sources under the reply mark the file "mentioned by you", show partial excerpts, and list
  mentioned files that were not supplied with the reason. The model is told about files that were
  not supplied.
- Sent messages keep their text and show the mention tokens highlighted; the provenance list names
  each file, task and note. Reopening the conversation shows the same.
- Native sessions: a task or note snapshot is sent to a session once and again only if the task
  was edited; mentioned files are re-read for every message that mentions them. Retry, Stop,
  invalidation and source-consent rules are unchanged. Removing a mention or editing a message
  never removes content already transmitted to the provider.
- Out of scope: folder, symbol and Git-diff mentions, slash commands, autonomous repository
  browsing, provider-native tools and new task-management actions.
