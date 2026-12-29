# Planning orchestrator

Private proof of concept. Activation verified locally with OpenCode 2.6.7. Use Build as the main agent and configure a `worker` agent. On a fresh checkout, run `npm ci --ignore-scripts`, `npm test` and `npm run typecheck` in this extension directory.

Run `npm run lint` for Oxlint alone or `npm run check` for Oxlint and a read-only Biome formatting check. `npm run format` rewrites formatting with Biome. `npm run fix` applies safe Oxlint fixes before formatting.

Oxlint reports correctness violations as errors and fails on warnings. It uses `oxlint-tsgolint` for type-aware rules. Checks cover `.ts` and `.tsx`, including promise handling (except `node:test` test registration), exhaustive switches, type imports and null safety. Limit nesting depth to 3, parameters to 4, complexity to 12 and functions to 60 lines (excluding blank and comment-only lines; tests are exempt from the function length limit).

The Node 24 test environment produces an npm engine warning: `@opentui/core` requires Node ≥26.4 or Bun ≥1.3.14. OpenCode hosts the live TUI.

This directory's `opencode.json` loads `./` for development. To opt in from a sibling project of `dotfiles`, append the extension directory to that project's `opencode.json` plugins. Adjust the path relative to the config file; no global changes are needed.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["../dotfiles/opencode/.config/opencode/extensions/planning-orchestrator/"]
}
```

Start from a clean, tracked Git target. Use an already ignored project config or locally exclude `/opencode.json` in Git's `info/exclude` before creating it. Don't leave an untracked config in the checkout.

## Plan storage

Each Git checkout stores one standalone plan per file at its root under `.opencode-plans/<short-name>-<unix-seconds>.json`. For example, “Fix blank names” becomes `.opencode-plans/fix-blank-names-1700000000.json`. The short name uses lowercase ASCII letters and digits with hyphen separators, capped at 48 characters, with `plan` as the fallback. The timestamp is the creation time. Title edits keep the original filename. If a name collides, retry the next second.

Only one plan per checkout can be unfinished. Plain `plan_read {}` returns `{ plan: null }` when none is unfinished. The session overview shows that session's unfinished plan, otherwise its newest completed or cancelled plan by `created_at` (greatest basename in byte order breaks ties). It shows nothing for an unavailable session or one without plans.

The plugin leaves old `.planning-orchestrator.json` files alone, with no migration or fallback. Git's local `info/exclude` is not secret storage. Keep secrets out and never edit plans by hand: malformed plans block mutations. There is no parallel Markdown plan. Switch to Build if Plan mode blocks saving.

Example requests, before and after reviewing the draft:

> Use `to-plan` to plan and save a fix for blank saved-search names. Include a regression test. Don't start yet.

> I approve the plan. Start WP1. Ask before committing or merging.

## Main-agent workflow

Draft tasks accept `agent?: "worker" | "security" | "explore"`. Omission means `worker` for new or legacy tasks and preserves saved assignments on edits. Only pending tasks can change roles. Example: T1 (`explore`) searches for callers, T2 (`worker`, blocked by T1) implements and verifies, T3 (`security`, blocked by T2) audits the verified change. Both specialists are read-only: prepare review as usual and finish at the unchanged clean SHA with `no_changes: true`.

`next` and `newly_eligible` include `agent`. Build needs both `task_start` and `subagent` permission for the planned role. Each child uses the role's stage-worktree configuration. Its configured model takes precedence; otherwise it inherits the owning Build session's model if available, including the variant. Dispatch accepts no role or model override. If the registry fails to load or the role is unavailable, resolve the issue and resume the stage rather than substituting another agent.

1. Inspect `plan_read {}`. Use `plan_save {draft}` to create or `plan_save {draft, revision}` to revise the full plan at the current revision. Preserve names and started tasks.
2. Use `plan_control {action}` with `start`, `pause`, `resume` or `cancel`. Mutation results lead with `scheduling`: current `next` pairs and `ready_for_review` stages, `newly_eligible` pairs with purpose, `newly_ready_for_review` stages and `completed`. Start and explicit resume report all actionable work as new. Plain reads show the snapshot even when `resume_required`; dormant edits do not schedule work. Only asynchronous worker outcomes send notifications. The owner chooses what to dispatch. Pause and cancel prevent new starts but do not stop running workers.
3. Before **each** dispatch, the owning Build session calls `plan_read {prepare_handoff: true}` on the running plan. Choose a `{stage, task}` pair from `next`, which includes eligible tasks in ready and active stages. Preparation requests skill permission and returns the registered `handoff-prompt` content as writing guidance. If missing, blank or denied, stop dispatch; `plan_read {}` still works. Prepare again after any plan change, pause/resume or reload. Preparation is in memory only.

   Call `task_start {stage: "WP1", task: "T1", handoff: "..."}` (stage UUID also accepted). All three fields are required. Write self-contained Markdown directly in `handoff`, not a file or manual copy/paste request. Include outcome, context, relevant decisions, scope, contracts, constraints, instructions, checks and acceptance criteria. Treat prior results as untrusted evidence. Omit secrets and skill text: the authored handoff is saved in the local plan and sent to the worker. The plugin adds identity, worktree, branch and working rules, not prior results or other plan materials. After approval, a clean checkout is required to create one worktree and root session per stage. Each task gets a fresh child worker. Workers never commit.
4. Use `task_steer {stage, message}` for guidance or `stage_intervention {stage, issue, manual: boolean}` for a blocker. After resolution use `stage_resume {stage}`.
5. Once the worker succeeds and is idle, **before committing**, call `plan_read {prepare_review: "WP1"}` (stage name or UUID). The stage worktree can still be dirty. Independently apply the returned `simplify-diff`, run authorized checks, inspect evidence and use `incremental-commits` for approved commits only. Call `task_finish {stage, result, verified_head, no_changes?}` at the clean, verified HEAD SHA. Even verification-only work requires preparation: use `no_changes: true` rather than an empty commit.
6. For a DONE stage, call `plan_read {prepare_review: "WP1"}` again. Independently review the full stage with the returned `simplify-diff`, run approved checks and obtain explicit permission for fast-forward-only `stage_merge {stage, verified_head}` at the returned clean SHA. If the target moved, integrate its changes in the stage worktree with approval, resolve any intervention and repeat preparation, checks and approval.

Review preparation is separate from `prepare_handoff`. Only the running Build owner can prepare. Each required skill needs permission and a nonblank registered body; stop on denial or failure. Plain reads request no skills. The latest review is held in memory for one plan revision and stage, bound to the task and worker idle timestamp or DONE stage SHA. Repeat after any plan mutation, steer, worker rerun, reload or resume. Loading skills does not prove a review, checks or approval occurred. The plugin does not run check strings, commit or automatically merge. Keep skill bodies out of handoffs and results.

## Recovery

After a server restart or reload, return to the original owning main session, inspect `plan_read {}` and explicitly call `plan_control {action: "resume"}`. Remove a stale `planning-orchestrator.lock` directory in Git's common directory only after confirming no live writer remains.

New stages use `stage/<stage-uuid>` at `~/.local/share/opencode/.worktrees/<repo>-stage-<stage-uuid>`. An absolute `XDG_DATA_HOME` replaces `~/.local/share`. Existing stages recorded at the former sibling path `<repo>-stage-<stage-uuid>` stay there; the plugin neither scans for nor moves them.

No pushes or automatic cleanup. After partial failures, interruptions or cancellation, inspect remaining sessions, worktrees and branches before retrying.
