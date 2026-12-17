# Pi orchestration sidebar

Open a project in Pi 1.10 with pi-subagents 0.90 enabled. Run `npm ci` in this extension directory once per checkout. To try the prototype without installing it globally, run the following from the target repository using the absolute path to this extension.

```sh
pi --tui-mode fullscreen -e /path/to/dotfiles/pi/.pi/agent/extensions/orchestrator/index.ts
```

Click **Open plans** above the input or press **Alt+O** (Esc then O on macOS) or **Ctrl+Shift+O**. Terminals that cannot distinguish shifted control keys can use `/orchestrations`. Fullscreen mode enables mouse support. The sidebar is part of a full-screen inspector. Escape returns to ordinary Pi chat. Pi restores the inspector for registered plans unless you disable auto-open.

| Control | Effect |
| --- | --- |
| Click, arrows or j/k | Select a plan, package or task |
| Enter or click an action | Open the selected control |
| Tab, Page Up, Page Down, wheel | Read long instructions, evidence and patches |
| Left and right | Fold and expand a group |
| + and − | Adjust sidebar width |

## Starting a plan

Use the sidebar for the full workflow. Each new run uses the current committed HEAD, one integration checkout and one checkout per eligible package. Run state uses version 2. Earlier coordinator databases cannot resume. Preserve any unfinished edits before starting a fresh run from a new scratch folder.

## Replacing or cancelling a plan

While the sidebar is open, it checks for new or changed `.scratch/<folder>/README.md` files every second. If a replacement uses the same path as a saved coordinator, open **Plan Review → Changed**. **Cancel old & use README** retires the previous run and loads the replacement for fresh approval. **Reconcile existing run** keeps compatible work and pauses the run. Archived plans also offer **Use README as new plan**.

**Cancel & delete plan** stops dispatch, requests shutdown of identified active specialists and checks for exit before retiring the coordinator. **Delete plan** removes a draft. Both move the scratch README to a hidden `.cancelled-<id>.md` file in the same folder. Clean temporary checkouts can be removed. Uncommitted work, saved evidence and published branches remain recoverable. If a runner cannot be identified or its exit verified, the run stays paused.

Cancelling an old run, deleting a plan and rejecting a delivery require confirmation. Choose Cancel or press Escape to leave the plan unchanged. Other dashboard actions take effect on click or Enter. Read the right pane before selecting an action, especially a warning or publication action. New project setup permissions still require trust. For an uncertain runner, select **Verified stopped** only after checking that it exited.

## Running a plan

1. Choose a discovered `.scratch/<feature>/README.md`, start a new draft or review conversation text to send to the planner. The planner uses a tool-free Pi invocation and the repository's numbered plan format.
2. In **Plan Review**, inspect each work package, task, dependency and acceptance check. **Approve plan** records the exact README and committed HEAD without creating worktrees or starting agents. The plan stays in **Ready** across restarts. Choose **Return to review** to edit it. Changes to HEAD or the README invalidate approval. The README is intentionally read from disk. The integration checkout and eligible package worktrees start from committed code. See [environment setup](environment.md) for trusted project commands, copied files, ports and scheduling.
3. Choose **Start & run agents** under **Ready** to provision worktrees and dispatch specialists. Independent packages share eight slots by default. Lower Pi or project limits take precedence. A confirmed capacity rejection leaves the step queued for the next dispatch. The coordinator reserves capacity before dispatch and keeps uncertain attempts reserved. A package only becomes eligible after its dependencies are integrated.
4. Open an agent for recent activity or guidance. Plan chat uses a dedicated persisted Pi session. It can explain blockers and suggest changes. Use **Propose changes** to apply a chat-informed revision, or **Edit README** for direct changes. Revisions pause the plan and require specialists to finish. Integrated packages accept linked follow-ups.
5. Choose **View diff** to inspect files, comment on line ranges or open the editor. Requested changes become an editable task. Accepting that revision invalidates the package review. Once every task is verified, choose **Run reviews** or **Review with API docs**. Inside tmux, **Open Lazygit** inspects the package or integration worktree in a separate window when both executables are available.
6. **Needs Review** lists packages awaiting approval across running and paused plans. Open **Commit plan & draft** to see how the scout applied the incremental-commits skill. Each file belongs to one commit. A cohesive one-file change stays together. **Approve & integrate** immediately creates those local commits from the reviewed snapshot. Independent tasks may continue. Dependent work starts automatically if execution is running. Nothing is published by this action.
7. Open **Final Review → Final delivery** to inspect the combined diff. **Request changes** adds a linked follow-up package. Review the revision and choose **Resume** to run it. **Accept** creates a local `codex/final-<plan-id>` branch with the package commits in approval order. It drops internal merge commits and verifies the tree after each package. No existing branch or original checkout is advanced. **Reject** asks for confirmation before discarding the run without merging. Both decisions archive the plan and remove clean temporary checkouts. A worktree with ignored files stays on disk with its branch and is listed in the archive. Other unexpected files or edits stop cleanup. If interrupted, use **Resume accept** or **Resume reject** to finish the recorded decision. Nothing is pushed.

## GitHub draft pull requests

Pi checks GitHub access in the background. It uses the authenticated GitHub CLI (`gh`) and a readable GitHub.com remote with write access. Fetch and push must point to the same repository. Pi prefers `origin` and otherwise uses a single unambiguous remote. Choose **Refresh** after changing access. Local review and delivery work without GitHub.

1. After **Approve & integrate**, review the repository and branches in the details pane. Selecting **WP1 · Publish draft PR** immediately publishes the package branch and creates the remote `codex/final-<id>` branch from the plan base if needed. The first milestone determines the remote ID across plan revisions.
2. Review and merge that draft on GitHub. Repeat in approval order. Pi checks the merged files against the approved snapshot and replays the next package on that remote history. Selecting an existing PR shows its status and URL. If a push succeeded but PR creation failed, select the same action again.
3. After **Accept**, open **Archived**. Newly accepted plans retain the package actions. Choose **Final · Publish draft PR** after all package PRs have merged. The draft targets `master`, falling back to `main` when `master` is absent.

Pi never merges PRs. Local acceptance and rejection leave published branches and PRs alone. Keep the archived README and local final branch until publishing is complete.

## Recovery and limitations

The first window owns the project lease. Other windows follow the owner’s updates and can pause, ask questions and send specialist guidance. Use takeover only after the owner has closed. No daemon continues dispatching after Pi exits. Reopening restores registered runs and requires explicit resume with runner reconciliation. An uncertain launch, changed checkout, changed setup or partial Git operation can require manual reconciliation. Preserve worktrees and the Pi state directory.

Chat, steering, reviews and draft creation may use configured model providers. Messages and evidence are retained locally. Environment variables apply to setup commands. Setup does not run cleanup hooks. Archived READMEs should stay in place to keep them visible. Use a fresh plan path for a new run.

## Verification

Run `npm run typecheck` and `npm test`. Tests use temporary repositories, Pi fixtures and local loopback port allocation. No provider credentials are required.

## Specialist reports and recovery

Orchestrated jobs return one plain JSON object. The scheduler supplies success and failure examples with exact identifiers on every dispatch. It opts out of the extra pi-subagents acceptance fence because the runner removes that fence before returning the reply. Ordinary Pi subagents retain their configured policy.

| Role | Required fields |
| --- | --- |
| Implementation | Boolean `implemented` and a nonempty `summary` of edits or blockers |
| Independent verification | Exact `check`, boolean `passed` and observed `evidence` |
| Package stage | Exact `stage` and snapshot `digest`, booleans `passed` and `complete`, and `evidence`. A successful draft also needs `draft.commits`, matching ordered file groups in `draft.paths`, and `draft.description`. |

Missing, invalid or partial reports block progress. The parent matches the request, specialist and run, checks process exit, then sends implemented work to an independent verifier. Only a passing check verifies the task.

For an individual failed review, open **Needs Attention**, select the package and choose **Retry** or **Skip** beside the stage. Confirm that an unconfirmed runner stopped before replacing it. Skip requires a reason and remains visible in verification and approval. Choose **Resume** to continue. Scope authorization and drafting can be retried but cannot be skipped. Standards and Spec can be retried independently when both fail. Unconfirmed editing agents must be reconciled first.

For a blocked task, choose **Retry worker** to revisit the existing files or **Reverify existing work** when the files already look correct. Both preserve prior evidence and pause the plan. **Resume** dispatches the selected step. Inspect any misplaced originals before approving the diff.

## Worktree setup

Pi reads `.pi/environment.toml` from the project checkout. Under `[environment]`, list Git-ignored files in `copy` and dependency inputs such as a package manifest or lockfile in `watch`. Paths are relative to the checkout. The destination directory must exist. Pi preserves differing local copies and reports the conflict.

Changed recipes apply to idle worktrees after trust approval. Pi checks watched inputs again before dispatching debug. Creating, editing or removing a watched file reruns setup, so use repeatable commands. A failed file copy, command or input recording pauses verification. Resume to retry after fixing the cause. Removing a recipe does not undo earlier commands or delete copied files.

## Dependencies discovered during work

Package numbers never impose order. Pause, wait for specialists to finish and use **Edit README** to add `  - Blocked by: T1` under the task consuming T1’s work. Preserve any other blockers. Approving the revision retires the dependent package’s checks and reviews. Resume to continue independent work. The dependent package waits for **Approve & integrate** on every prerequisite.

On resume or integration the coordinator fast-forwards the existing checkout to the reviewed integration base if a prerequisite is missing. This includes other changes already approved on that base. Workers leave uncommitted changes, so there are no private commits to replay. Non-overlapping edits stay in place. Local commits or overlapping edits stop the update for manual inspection. Resolve the overlap in the package checkout and resume. Removing an existing prerequisite from a provisioned package is unsupported.

## Resolving blockers

Under **Needs Attention**, open a worker or debug permission finding and choose **Ask orchestrator**. Describe the outcome you want. The orchestrator can explain the issue, relaunch that specialist with one-time instructions, or offer a shell command. **Run & retry** runs the displayed command once with your local permissions in the displayed package checkout. A failed command leaves the blocker open. Running plans retry automatically. Paused plans wait for **Resume**. For a missing package or remote fixture, tell **Ask orchestrator** “Install the missing dependencies for WP1”. This directly queues `dependency-resolver` once without an additional confirmation. The coordinator window also accepts this request in plan chat when it identifies a single blocked task. Use the package finding if several are blocked. Ordinary questions stay advisory.

For a debug permission blocker, ask for a specific verification workaround (for example, “Exclude remote acquisition; verify the existing offline inputs”). Review the proposed wording. **Retry once** applies it only to the next debug launch. **Approve verification exception** retains it for this task across restarts, correction rechecks and package review. Excluded checks must be reported as unverified. This does not grant permissions, waive implementation requirements or automatically pass the task. A new approved exception replaces the previous one; revising the affected task clears it. Existing one-time guidance is not converted automatically.

The resolver uses bash with the host's network permissions in the package worktree. Its profile instructs it to use official sources and avoid global installs and lifecycle scripts. These are instructions, not OS isolation. After confirmed process exit the coordinator checks the returned SHA-256 digests against regular files in that checkout. A mismatch or failed acquisition leaves the original role blocked. Matching files permit a retry, never task acceptance. Independent verification and package review still apply.

Each specialist sees the approved objective, package constraints, task dependencies, statuses and acceptance checks. When a worker reports a conflict between tasks with `changes-requested`, debug independently checks the current implementation. A passing check clears the conflict. A confirmed defect sends the worker back into the same package worktree to repair shared code and add a regression test. The coordinator archives earlier passing verdicts and rechecks those tasks before review. Incompatible requirements need a human decision.

Workers can use Bash for authorized local checks and report results and unrun checks. Debug independently verifies acceptance.

A verifier or reviewer can return a negative verdict with `category` set to `changes-requested`. The coordinator waits for the package's active agents to finish, sends the finding to a worker and repeats independent checks. It stops after three automatic corrections for that task or package. Unresolved permission failures, ambiguity, infrastructure failures and incomplete reports require attention. Integration still requires approval.

**Needs Attention** groups unresolved findings by package. Open a finding to inspect the diff, ask the coordinator, revise the plan, give scoped instructions or request another check. Human corrections leave the plan paused until **Resume**. Expand **Corrections** under a package to inspect earlier attempts.

The coordinator can repair misplaced README-relative outputs only when the approved plan, finding and worker transcript agree. It checks creation evidence, timestamps, file identity, current bytes and Git ownership. It can move a proven output to a missing destination or remove the misplaced duplicate if the expected file has identical bytes. Missing evidence, links, tracked files or later edits prevent automatic removal. Agents cannot authorize their own deletions.

### Additional files during simplification

A blocked simplifier can request a scope review by reporting an observed defect with `category: "changes-requested"`, `requestScope: true`, `passed: false`, `complete: false` and evidence. For an older blocked simplification, choose **Needs Attention → Resolve blocker → Review additional files**, then **Resume**.

A read-only reviewer must justify each additional file against the package objective. The coordinator accepts up to five existing tracked source or test files per decision. A scope report supplies `extraPaths` as an array of `{path, reason}` objects. The scope attempt shows each justification and the cumulative number of distinct additional paths authorized for this package. The worker sees the approved paths and rationale. Only actual changes go into a fresh snapshot for verification, review and commit planning. The automatic correction limit still applies. Scope review cannot be skipped. Architectural decisions require operator guidance.
