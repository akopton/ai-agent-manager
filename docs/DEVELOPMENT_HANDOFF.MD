# AI Agent Manager — Development Handoff

## Purpose

AI Agent Manager is a personal, local-first application for managing AI-assisted software development on macOS Apple Silicon.

The long-term goal is to develop software through an integrated workflow:

**Project → AI Conversation → Code Analysis → Task Proposal → Backlog → Execution → Review → Approval & Push**

The application should eventually be usable to develop AI Agent Manager itself.

## Current implementation

The application currently provides:

- Local project registration and project workspaces.
- Project Overview, Kanban, Conversations and Settings.
- Conversations with Claude Code and Codex through locally authenticated CLIs.
- Project-aware chat with controlled access to repository source files.
- Awareness of tracked, locally modified and eligible untracked files in the main checkout.
- Explicit task proposals generated from individual assistant responses.
- Task editing, approval to Backlog and manual execution.
- Git worktree-based task execution.
- Review, Request Changes, Retry, Resume and Approve & Push.
- Conversation notes, including editing and deletion.
- Explicit references to earlier messages and saved notes.
- Immutable snapshots of references supplied to AI turns.
- Shared page layout, persistent project navigation and consistent scrolling.

Consult the existing repository documentation for exact behavior and implementation details.

## Product principles

1. **Local-first:** Prefer local tools and data. Do not introduce hosted infrastructure without a clear reason.
2. **Operator control:** AI can propose and execute authorized tasks, but must not silently approve, publish or start unrelated work.
3. **Explicit permissions:** Conversation access, project source sharing and task execution are distinct operations.
4. **Predictable lifecycle:** Task status transitions, execution history and Git operations must remain understandable.
5. **Reusable UI:** Shared application and project layouts own navigation, dimensions, headers and scrolling. Feature pages supply their own content rather than rebuilding the shared shell.
6. **Practical scope:** Prefer small, useful improvements over speculative architecture or unnecessary abstractions.
7. **Preserve working behavior:** Avoid broad rewrites of stable subsystems.
8. **Honest validation:** Distinguish automated tests, real-browser verification and operator acceptance.

## UX decisions

- Global and project navigation must remain stable.
- Project workspace tabs remain visible while page content scrolls.
- Conversations uses Chat / Tasks / Notes panels with consistent internal scrolling.
- Chat opens near the latest message without disrupting deliberate navigation to older messages.
- Task Details lifecycle actions must remain in a stable location across status changes.
- Kanban status-changing actions use the semantic color of their destination status.
- Shared components and tokens should be preferred over duplicated page-specific styling.
- Source disclosures and task proposal cards should remain compact.
- Long prompts and replies must remain comfortable to read.

## Conversation context rules

- Chat messages and notes are distinct.
- Notes are not included in AI context automatically.
- Explicitly referenced notes or messages are included when the operator sends the turn.
- Sent reference snapshots remain immutable for retries and historical provenance.
- Task proposals are generated from the selected assistant response, not automatically from the whole conversation.
- Code access in conversations requires the appropriate project source-sharing permission.

## Important distinction: chat versus task worktrees

Project-Aware Chat can read eligible current files in the main repository checkout, including local changes and certain untracked files.

Task-executing agents operate in separate managed Git worktrees.

Therefore, uncommitted main-checkout changes must NOT be assumed to exist in a task's worktree.

A future milestone will audit this behavior and consider an explicit, operator-approved transfer mechanism.

## Next milestones

### SD-01 — Self-Development Dogfooding

Register the AI Agent Manager repository as a project inside the application and complete a small real development task using its own workflow.

Start with a clean repository and a limited, reviewable task.

Verify the complete cycle from conversation and proposal to worktree execution and review.

### TM-04 — Safe Permanent Deletion

Add carefully controlled permanent deletion for:

- Never-run tasks without execution/worktree/publishing dependencies.
- Eligible Draft and Rejected task proposals.
- Conversations, while handling associated notes, references and originating task relationships safely.

Deletion must be explicit, scoped, confirmed and clearly distinguished from archiving.

Existing real tasks must not be silently deleted when their source conversation is removed.

### TM-05 — Task Workspace Context

Audit which main-checkout files are available to agents operating in managed task worktrees.

Consider an explicit operator-approved way to preview and transfer local changes and eligible untracked files into the task workspace, with conflict detection.

Do not silently copy local files.

### Build diagnostics

The default Next.js Turbopack production build has repeatedly encountered a port-binding `Operation not permitted` error in the development environment.

Webpack production and worker builds have passed in previous milestones.

Investigate independently; do not misrepresent an alternative build as a successful default build.

## Development workflow

1. Discuss a problem in Conversations.
2. Ask the agent to inspect relevant code and explain options.
3. Produce a bounded proposal.
4. Generate tasks from the relevant assistant response.
5. Review and edit proposals before approval.
6. Manually queue and start execution.
7. Inspect output, diff and validation results.
8. Request changes or retry when necessary.
9. Approve and publish only after operator acceptance.

Keep new work small enough to test and review.

## Documentation precedence

This handoff records product direction and previous decisions. It is not proof that every feature remains implemented exactly as described.

Use the actual repository code, current database schema and existing project documentation to verify implementation details.

If documents conflict with current code, identify the discrepancy rather than guessing.

## Long-term direction

AI Agent Manager should become the primary environment for planning and executing improvements to AI Agent Manager itself.

The objective is a useful, controlled development tool — not unattended autonomous code publication.