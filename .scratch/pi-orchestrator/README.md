# Run a development plan with Pi Durable

Let a developer start a `to-plan` README, run independent work packages in isolated Git worktrees and resume after interruption without losing edits or repeating completed work.

Keep this private package in the dotfiles at `pi/.pi/agent/extensions/orchestrator/`. No separate repository or npm publication.

Use `@earendil-works/pi-durable@1.10.0` with its SQLite backend for the first prototype. Its API is experimental. Keep one coordinator responsible for writes per project. Use Durable for checkpoints and scheduling; keep dependency rules, worktree ownership and acceptance decisions in our code. Don't add a second workflow journal or a background daemon. The README defines scope; the run records execution evidence. A checked box alone is not evidence.

## WP1 — Prove durable execution with our agents

- [x] T1 — Resume a two-step local run after closing Pi.
  - Done when: reopening SQLite resumes the pending step without repeating the completed step, and a second coordinator cannot drive the same project.
- [x] T2 — Verify that a durable task can dispatch a restricted Pi specialist through the parent session.
  - Blocked by: T1
  - Done when: a sandbox trial confirms the selected profile, tools, working directory and skill access, and an interrupted dispatch can be identified or safely blocked. Stop if existing restrictions cannot be preserved.

## WP2 — Preview the work before starting agents

- [x] T3 — Show work packages, task IDs, acceptance checks and dependencies from a `to-plan` README.
  - Done when: a dry run shows which packages can start together and rejects duplicate IDs, missing checks, unknown blockers and cycles at both task and package level without changing Git state.
- [x] T4 — Bind an approved run to the plan and project the developer reviewed.
  - Blocked by: T1, T3
  - Done when: reopening the same run preserves progress, while changed scope or a different checkout requires reconciliation before dispatch.

## WP3 — Keep each work package isolated

- [x] T5 — Give related tasks one reusable worktree and a descriptive branch per package.
  - Blocked by: T4
  - Done when: two independent packages have distinct worktrees, successive tasks see prior edits in their own package, and the original checkout remains untouched.
- [x] T6 — Start dependent packages only when their prerequisites are available in the base revision.
  - Blocked by: T5
  - Done when: a completed but unintegrated prerequisite still blocks its dependent package; once integrated, the new worktree contains the required change. No automatic merges.

## WP4 — Dispatch and recover short-lived specialists

- [x] T7 — Run ready tasks concurrently across packages and sequentially within each worktree.
  - Blocked by: T2, T6
  - Done when: a three-package trial uses at most two specialists globally, never overlaps a writer with another agent in its worktree, and releases each agent after recording its result.
- [x] T8 — Verify each task against its acceptance check before releasing dependent work.
  - Blocked by: T7
  - Done when: a worker's success claim alone cannot complete a task; a failing or missing check blocks dependents and records the reason.
- [x] T9 — Pause, inspect and resume work without duplicating a writer.
  - Blocked by: T8
  - Done when: interruption after a file edit preserves the edit, checks for a surviving agent, ignores duplicate results and blocks ambiguous attempts for human resolution. Pausing prevents new dispatches.

## WP5 — Review the complete package before delivery

- [x] T10 — Prepare a stable package diff for independent review.
  - Blocked by: T9
  - Done when: relevant simplification and API documentation passes precede final checks, and the review snapshot includes all intended changes, including new files.
- [x] T11 — Run standards and specification reviews before a separate security review.
  - Blocked by: T10
  - Done when: only a complete, verified snapshot can pass; missing reviews block acceptance, edits invalidate prior results, and unresolved findings stop for human input after three rounds.
- [x] T12 — Present a human-readable commit plan and merge request draft for each accepted package.
  - Blocked by: T11
  - Done when: the draft explains the outcome, logical commit boundaries and actual verification evidence. No commit, push, publication, merge or worktree removal occurs without explicit approval.

## WP6 — Run the coordinator from Pi

- [x] T13 — Preview and control a plan through local Pi commands.
  - Blocked by: T12
  - Done when: the developer can inspect the checkout, scope and base, approve a run, provision worktrees, pause, resume and inspect progress without editing SQLite. Loading the extension alone starts no work.
- [x] T14 — Connect the parent session to live specialist completion and review events.
  - Blocked by: T13
  - Done when: native IDs and observed runner exits are correlated with validated results, incomplete evidence blocks advancement, and session shutdown releases listeners without losing reservations.
- [ ] T15 — Exercise the workflow end to end in an isolated project.
  - Blocked by: T14
  - Done when: a live trial covers isolated concurrent tasks, interruption and recovery, independent reviews and draft delivery without publishing or touching the source checkout.
