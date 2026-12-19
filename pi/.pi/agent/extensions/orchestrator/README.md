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

Stuck on a task or review? See [Troubleshooting](#troubleshooting) for common errors, diagnostic commands and recovery steps.

## Code map

- Start at `index.ts` for Pi commands and events, then `coordinator/run.ts` for per-run services and `bus/broker.ts` for their local bus.
- Read `coordinator/turns.ts` for chat routing, `coordinator/chat.ts` for decisions and `coordinator/actions.ts` for action guards.
- Find plan parsing, approval binding and saved state in `plans/plan.ts`, `plans/binding.ts` and `plans/durable.ts`.
- Follow specialist reports from `execution/native.ts` to `execution/settlement.ts`, then recovery triage in `coordinator/run.ts` and decisions in `execution/recovery.ts` before `execution/dispatch.ts` selects the next work.
- Start the UI at `ui/panel.ts`; use `review/` for acceptance and delivery checks, `workspace/` for checkout and environment management, and `tests/` for workflow examples.

## Starting a plan

Use the sidebar for the full workflow. Each new run uses the current committed HEAD, one integration checkout and one checkout per eligible package. Run state uses version 2. Earlier coordinator databases cannot resume. Preserve any unfinished edits before starting a fresh run from a new scratch folder.

## Replacing or cancelling a plan

While the sidebar is open, it checks for new or changed `.scratch/<folder>/README.md` files every second. If a replacement uses the same path as a saved coordinator, open **Plan Review → Changed**. **Cancel old & use README** retires the previous run and loads the replacement for fresh approval. **Reconcile existing run** keeps compatible work and pauses the run. Archived plans also offer **Use README as new plan**.

**Cancel & delete plan** stops dispatch, requests shutdown of identified active specialists and checks for exit before retiring the coordinator. **Delete plan** removes a draft. Both move the scratch README to a hidden `.cancelled-<id>.md` file in the same folder. Clean temporary checkouts can be removed. Uncommitted work, saved evidence and published branches remain recoverable. If a runner cannot be identified or its exit verified, the run stays paused.

Cancelling an old run, deleting a plan and rejecting a delivery require confirmation. Choose Cancel or press Escape to leave the plan unchanged. Other dashboard actions take effect on click or Enter. Read the right pane before selecting an action, especially a warning or publication action. New project setup permissions still require trust. For an uncertain runner, select **Verified stopped** only after checking that it exited.

## Running a plan

1. Choose a discovered `.scratch/<feature>/README.md`, start a new draft or review conversation text to send to the planner. The planner uses a tool-free Pi invocation and the repository's numbered plan format.
2. In **Plan Review**, inspect each work package, task, dependency and acceptance check. **Approve plan** records the exact README and committed HEAD without creating worktrees or starting agents. The plan stays in **Ready** across restarts. Choose **Return to review** to edit it. Changes to HEAD or the README invalidate approval. The README is intentionally read from disk. The integration checkout and eligible package worktrees start from committed code. See [environment setup](environment.md) for trusted project commands, copied files, ports and scheduling.
3. Choose **Start & run agents** under **Ready** to provision worktrees and dispatch specialists. Independent packages share eight slots by default. Lower Pi or project limits take precedence. When Pi rejects a launch because it is full, **Waiting for capacity** appears. Pi retries after 2 seconds, then 5 seconds, then 15 seconds. After that, choose **Retry dispatch** when a slot is free. Pausing cancels the timer. The coordinator reserves capacity before dispatch and keeps uncertain attempts reserved. A package only becomes eligible after its dependencies are integrated.
4. Open an agent for recent activity or guidance. One chat per plan follows it from draft through review. Open it from the plan or **Needs Review**. The right pane shows history and accepts new messages. PgUp and PgDn scroll history. Esc returns to navigation. In the owner window, ask the coordinator to guide a specific running specialist. Authorized guidance is sent without another click. A queued receipt is not a check result: guidance can take effect after the current tool call and does not interrupt a shell process. To end a stuck tool, explicitly ask chat to stop the specialist or select **Stop specialist & tools** in its activity view. Confirming stops the entire selected runner. The coordinator checks exit evidence before releasing its slot. Inspect partial edits before retrying. Use **Propose changes** to apply a chat-informed revision, or **Edit README** for direct changes. Revisions pause the plan and require specialists to finish. Integrated packages accept linked follow-ups.
5. Once every task passes independent verification, an active run automatically starts its first package review. A clean pinned checkout with full clean-base evidence goes directly to human review without a commit draft. Use **Include API docs** before package review reaches final checks to add documentation; **Review with API docs** remains available for an explicit new round. Open Neovim alongside Lazygit at any time and send selected lines to plan chat for feedback. Pausing prevents new review dispatches. A completed independent finding can trigger a bounded repair on the same approved scope; stale or noncorrectable reviews require operator attention.
6. **Needs Review** lists packages awaiting human acceptance across running and paused plans. For changes, inspect **Commit plan & draft** or open Neovim/Lazygit for the full diff. **Approve & integrate** shows the pinned worktree, diff digest, reviewed diff preview, commit groups and evidence. Confirming accepts only that exact snapshot and draft; newer or pending package/General feedback, changed files, changed evidence or a changed integration base requires a new decision. Each file belongs to one commit. When every task's full check passed independently on the clean pinned checkout, **Run reviews** instead makes **Verification evidence** available. **Approve without changes** requires the same explicit human decision and records a milestone without creating a commit, branch or PR. Neither acceptance action publishes anything. Agents cannot accept, commit, integrate or publish.
7. Open **Final Review → Final delivery** to inspect the combined diff. **Request changes** adds a linked follow-up package. Review the revision and choose **Resume** to run it. **Accept** creates a local `codex/final-<plan-id>` branch when there are commits to deliver. It replays only the reviewed commits in approval order, dropping internal merge commits and verifying the resulting trees. An all-no-change plan is archived with its receipts and no delivery branch. No existing branch or original checkout is advanced. **Reject** asks for confirmation before discarding the run without merging. Both decisions archive the plan and remove clean temporary checkouts. A worktree with ignored files or unchanged pinned submodules stays on disk with its branch and is listed in the archive. Other unexpected files or edits stop cleanup, and delivery does not support adding or removing submodules or changing their pins. If interrupted, use **Resume accept** or **Resume reject** to finish the recorded decision. Nothing is pushed.

## Using skills in plan chat

Type `/` at the start of the message to search Pi’s loaded skills. Select with the arrow keys, press Tab to insert the command, add your request and press Enter. For example, try `/skill:code-review Review the evidence for WP2 and identify the next check`. Esc closes the picker first. Up recalls previous messages in this plan. The chat renders Markdown replies alongside the sidebar.

The coordinator resolves the name from its own Pi registry and includes the selected skill instructions in that turn’s model input. A skill can advise but cannot order actions. The tool-free coordinator can request up to two distinct scoped inspections through the local broker: worktree paths and diff summary, exact runner status, or lockfile/setup indicators. Current plan, attempts and a bounded, redacted excerpt of recent plan chat are supplied as data. The separate intent check reads only the current message and proposed action identity; no earlier message can order a new effect or grant authority. The local Activity and diff panes are for reading transcripts and full patches. Chat has no shell, filesystem tools, MCP or extension commands. Direct guidance to a specialist remains literal text.

## Reviewing with Neovim

Start Pi inside tmux with both `nvim` and `lazygit` on PATH and this repository's Neovim configuration active. Choose **Open Neovim · integration** for general feedback or **Open Neovim** under a package for scoped feedback. Both panes start in the selected worktree. Focus stays on Neovim on the left, with files read-only by default. Lazygit shows changes on the right. Workers keep running. Pause and wait for them to finish before changing files or Git state.

Open the same checkout again to focus its existing Neovim pane if both review panes are still running in this tmux session with the same orchestrator, socket and package scope. If the pair no longer matches, Pi opens a fresh window and leaves the old panes alone.

1. Check the connection with `:OrchestratorStatus`.
2. Select characters or whole lines and press **Space o c** or run `:OrchestratorComment` on the selection. Type a comment. Enter appends it to the draft and Escape cancels. If acknowledgement is lost, check the draft before retrying.
3. Return to **Chat with orchestrator** or a package's **Request changes** in the owning Pi dashboard. Both use the same draft and history. General and package comments appear together with the file, range and selected text. Edit the draft and press Enter to submit once. Escape keeps the draft until the run closes.

Before sending selected text, Neovim checks that the socket answers a ping for this orchestrator. Each reply must match the request ID, orchestrator ID and action. On Linux, before sending either the ping or the comment over an abstract socket, Neovim checks that the connected peer's kernel-reported UID matches its own effective UID. This blocks another user from receiving the ID or selection if they bind a stale address. It does not distinguish processes running as your user. If abstract connections or peer credentials are unsupported by the editor, it reports offline and does not send anything.

- **Comment not sent** means the connection check failed. The note stays editable. Check `:OrchestratorStatus`. After upgrading Pi, run `/reload` in the coordinator and reopen Neovim from the dashboard.
- **Comment rejected** means Pi declined the request. Check that the selected file still belongs to the package.
- **No acknowledgement** means the note may already be in the draft. Check the draft before sending it again. Neovim never resends automatically.

The launcher passes `PI_ORCHESTRATOR_ID` and `PI_ORCHESTRATOR_SOCKET` to the editor process and sets `PI_WORK_PACKAGE_ID` for package windows only. Linux uses an independently randomized abstract socket (`@name` in the environment). The name is visible in `/proc/net/unix`, contains no broker ID, and is released by the kernel even if Pi is killed. Other users in the same network namespace can connect; Pi limits the listener to 32 simultaneous connections, and the broker requires the matching orchestrator ID to accept a request. Other systems retain a short pathname in a private temporary directory. Reopen Neovim from the dashboard after a coordinator restart.

### Requesting changes before integration

In the coordinator window, choose **Request changes** under a package in review or under **Needs Review**. In ordinary plan chat, start the message with `/changes WP1 <feedback>` (substitute the package ID). Remove General and other packages' comment blocks before submitting. If package specialists are still active, wait for their exit or reconcile unconfirmed launches, then retry with the retained draft.

The coordinator uses that package's approved requirements, dependencies, attempt history and validated diff excerpts. Questions do not queue work. For a scoped correction, review the exact worker instructions and package before confirming. Declining or a stale-review error keeps the submitted draft. Excerpts are bounded and may be truncated; do not put credentials in the plan, diff or comments.

Confirmation retires the old review and draft, keeps existing edits, and queues work in the same checkout. Independent task checks and all required review stages, including requested API docs, run again with the confirmed feedback as evidence, not new authority. A clean outcome can also be reworked within the approved requirements: it needs fresh checks and human acceptance even if it stays clean. A fixable defect found during a task recheck goes back to the scoped worker under the same automatic retry limits. Other packages keep running; an already paused plan waits for **Resume**. Nothing is approved, committed or published by this action. Use **Propose changes** when the approved requirements or scope must change. After integration use a linked follow-up instead.

## GitHub draft pull requests

Pi checks GitHub access in the background. It uses the authenticated GitHub CLI (`gh`) and a readable GitHub.com remote with write access. Fetch and push must point to the same repository. Pi prefers `origin` and otherwise uses a single unambiguous remote. Choose **Refresh** after changing access. Local review and delivery work without GitHub.

1. After **Approve & integrate**, review the repository and branches in the details pane. Selecting **WP1 · Publish draft PR** immediately publishes the package branch and creates the remote `codex/final-<id>` branch from the plan base if needed. The first milestone with commits determines the remote ID across plan revisions. No-change milestones have no PR.
2. Review and merge that draft on GitHub. Repeat in approval order. Pi checks the merged files against the approved snapshot and replays the next package on that remote history. Selecting an existing PR shows its status and URL. If a push succeeded but PR creation failed, select the same action again.
3. After **Accept**, open **Archived**. Newly accepted plans retain the package actions. Choose **Final · Publish draft PR** after all package PRs have merged. The draft targets `master`, falling back to `main` when `master` is absent.

Pi never merges PRs. Local acceptance and rejection leave published branches and PRs alone. Keep the archived README and local final branch until publishing is complete.

## Recovery and limitations

Each coordinator generation resets the transient observer mailbox. Reconnect observers after a takeover; queued requests from the previous generation are not replayed.

The first window owns the project lease. Other windows follow the owner’s updates and can pause, ask questions and send specialist guidance. An observer waiting for a model reply does not block pause or guidance from another window. Messages for one plan stay ordered. A request can wait up to 120 seconds in the queue. Once accepted, a chat has 195 seconds to return. For an unconfirmed request, inspect the transcript before sending it again. Late replies carry the original request ID in `conversation.jsonl`. Use takeover only after the owner has closed. No daemon continues dispatching after Pi exits. Reopening restores registered runs and requires explicit resume with runner reconciliation. An uncertain launch, changed checkout, changed setup or partial Git operation can require manual reconciliation. Preserve worktrees and the Pi state directory.

Chat, steering, reviews and draft creation may use configured model providers. Messages and evidence are retained locally. Environment variables apply to setup commands. Setup does not run cleanup hooks. Archived READMEs should stay in place to keep them visible. Use a fresh plan path for a new run.

## Troubleshooting

Expand the affected plan and open its **Needs Attention** group. Note the package, stage, latest error and checkout path. Pause before changing files and wait for active specialists to finish. A completion notification can describe an earlier attempt; check the current sidebar state before retrying. Preserve the worktrees, review artifacts and Pi state.

### Work is missing or Git shows the wrong changes

The original checkout, integration checkout and package checkout have different jobs. Workers edit the **package** worktree. A clean original checkout does not mean the worker failed. Run `git worktree list` in the project, then run these read-only checks from the package root shown in the sidebar:

```sh
git rev-parse --show-toplevel
git status --short --branch
git diff --stat HEAD
git ls-files --others --exclude-standard | head -40
```

`git diff` alone omits untracked files. If the implementation is present, choose **Reverify existing work** rather than starting another writer. If required inputs exist only in the original checkout, check [worktree setup](#worktree-setup).

### `spawnSync git ENOBUFS` or `Too many paths for a review snapshot`

These are different limits. `ENOBUFS` means the process produced more output than the caller could capture. Review path enumeration allows 16 MiB per Git command. `E2BIG` means the OS rejected the argument list when launching the snapshot helper. Increasing the output buffer does not fix `E2BIG`.

```sh
# Measure the untracked path list in bytes, not the size of the files.
git ls-files -z --others --exclude-standard | wc -c
# Show directories with the most untracked paths.
git ls-files --others --exclude-standard | cut -d/ -f1-2 | sort | uniq -c | sort -rn | head -20
# Substitute an actual generated path to see which ignore rule applies.
git check-ignore -v -- path/to/generated/output
```

Move future build output outside the checkout or add narrow project ignore rules for confirmed generated files. For a local-only rule, remember that `.git/info/exclude` is normally shared by linked worktrees. Ignore rules do not untrack committed files. Do not blanket-ignore the plan folder, fixtures or evidence, and do not run `git clean` to clear this error. Recheck the counts and the file list in Lazygit. If the paths are all deliverables, split the work into smaller packages. Never review a truncated list.

### `Incomplete review coverage`, binary files or `unrecognized arguments: --manifest`

- **Helper mismatch:** run `python3 ~/.agents/skills/review-loop/scripts/review_snapshot.py --help` and look for `--manifest`. Update the helper and extension together. If the old binary-file rejection persists, check which extension Pi loaded and run `/reload` in that session.
- **Snapshot paths differ from the approved scope:** compare the file list in Lazygit with `snapshot.json` → `files` in the review directory shown in the stage details. Renames appear as removal plus addition. Check for files created, removed or newly ignored during capture. Stop the writer, inspect the new scope and start a fresh review.
- **Unsupported object:** inspect `git ls-files --stage -- path/to/file`. Modes `120000` and `160000` denote a symlink and a Git link. The manifest supports regular files only. Resolve the scope with the operator; do not hide an intended change or bypass the guard.
- **Reviewer reports incomplete evidence:** a binary file is not itself a failure. Its recorded hashes and sizes identify the content but do not establish correctness. Supply relevant project evidence such as tests, reproducible generation instructions or provenance, then retry the affected stage if the snapshot is still current.

### `Stale review artifacts` or `Stale snapshot; review again`

A reviewed file, Git state or review artifact may have changed. Check the package path, branch, HEAD, staged and unstaged changes, and untracked paths. Wait for any generators to finish. Never edit the snapshot or copy a digest from an older attempt. If the snapshot is stale, use **Run reviews** on the current scope. Retry a single stage only when its snapshot remains valid.

No-change approval needs checks recorded against the clean pinned base, not just a checkout that is clean now. If the previous checks used uncommitted changes, ran before this feature, or excluded required coverage, use an approved plan revision or a fresh run to verify the intended outcome again.

### The same task keeps coming back

Open **Corrections** and compare the latest finding with the previous one. A corrective edit can affect earlier tasks, so a fresh independent check is expected. Repeating an unchanged permission failure is not useful.

- **Missing authority or inputs:** open the specific permission finding → **Ask orchestrator**. Request acquisition only if authorized. A fresh compilation cache with prepopulated sources does not prove a clean dependency download.
- **A one-time workaround was forgotten:** for a debug permission finding, describe exactly which check to exclude and what to verify instead. Choose **Approve verification exception** to retain it for that task. **Retry once** does not persist. Previously issued one-time guidance is not migrated. See [Resolving blockers](#resolving-blockers).
- **The same defect persists:** compare the evidence and supply a different correction or revise conflicting requirements. Matching failure evidence on an unchanged checkout stops early. Recovery has separate limits for substantive interventions and temporary infrastructure retries. Do not reset progress just to bypass a limit.

### A build passed but verification failed

Compare the exact commands, target, build mode, environment and exit status. A successful build does not prove runtime behavior, and a passing test target does not cover a different failing target. Ask debug to reproduce the failing check in the assigned checkout. If a failure appears unrelated, compare with the same check on the approved base in an isolated checkout before calling it pre-existing. Record reused evidence separately from fresh execution.

### Health warnings in Needs Attention

The coordinator checks attached plans every 15 seconds. The private health service reads scheduler state under the project queue, then releases the queue before requesting worker transcripts. Observers see findings in the same sidebar snapshot.

- **Repeated failure** appears after three consecutive matching errors for a command on the same broker. Success clears the warning. Matching specialist blockers with no observed worktree progress can stop automatic correction sooner. Inspect the evidence and supply new guidance. Other packages can continue.
- **Scheduler stalled** appears after a minute of seeing the same eligible work and available project capacity without a launch. Waiting for setup, merge verification or a capacity retry does not count. Select the finding to reconcile and resume.
- **No worker activity** appears after five minutes without a change in the selected runner’s transcript. Five minutes of failed transcript checks produces a separate **Worker activity unavailable** warning with the latest error. A successful check clears it and starts a fresh inactivity timer. Select it to inspect the runner. A long tool call can be quiet. The monitor never stops workers.

The monitor keeps command error fingerprints, transcript digests and timers in memory. Reloading resets those observations. The package correction history survives reload. Checks require a responsive coordinator and scheduler queue.

### Nothing launches, or an installed fix seems absent

Check for a paused plan, unmet package dependencies, exhausted slots or an uncertain runner. Confirm the previous runner exited before choosing **Verified stopped**. Use **Resume** after resolving the blocker. If another window owns the project, return to that window rather than starting a second coordinator.

Editing a dotfiles worktree does not necessarily update the active extension. Compare the worktree with the installed copy, check for an explicit `-e` path, then run `/reload` in the owning Pi session after updating the intended copy. Reopen `/orchestrations` and reconcile the existing run. If extension tests fail with `fatal: not a git repository`, run them from the extension directory **inside the dotfiles Git checkout**; the test fixtures clone the current repository.

## Verification

Run `npm run typecheck` and `npm test`. Tests use temporary repositories, Pi fixtures and local loopback port allocation. No provider credentials are required.

From this directory, run `node --test tests/gateway.test.ts tests/rpc.test.ts tests/chat.test.ts ../../../../../nvim/tests/orchestrator.test.mjs` to exercise failed connections, malformed requests, mismatched replies and worker receipts against temporary local fixtures.

Run `npm run smoke:neovim` from this extension directory for the review flow. It needs tmux, Lazygit and Neovim. It uses a private tmux server, temporary checkouts, the repository's Neovim review module without other plugins, and a stub Pi responder.

## Specialist reports and recovery

Orchestrated jobs return one plain JSON object. The scheduler supplies success and failure examples with exact identifiers on every dispatch. It opts out of the extra pi-subagents acceptance fence because the runner removes that fence before returning the reply. Ordinary Pi subagents retain their configured policy.

| Role | Required fields |
| --- | --- |
| Implementation | Boolean `implemented` and a nonempty `summary` of edits or blockers |
| Independent verification | Exact `check`, boolean `passed` and observed `evidence` |
| Package stage | Exact `stage` and snapshot `digest`, booleans `passed` and `complete`, and `evidence`. A successful draft also needs `draft.commits`, matching ordered file groups in `draft.paths`, and `draft.description`. |

A missing, invalid or truncated report is not a failed check. After exact runner exit the coordinator keeps existing worker edits and runs the original independent check. An incomplete read-only verifier or review report can trigger one fresh attempt on the same check or digest, with corrected reporting guidance. A wrong identity/check/digest, explicit failure, rejection, stop or skip is never successful evidence. Unknown exits keep their reservations. If a completion envelope was lost, **Resume** reconciles by the original runner alias; terminal status without an attributable result is not a pass.

For an individual failed review, open **Needs Attention**, select the package and choose **Retry** or **Skip** where available. Confirm that an unconfirmed runner stopped before replacing it. Skip records an explicit gap; it cannot substitute for Final, Standards, Spec or Security evidence at acceptance. Choose **Resume** to continue. Scope authorization and drafting cannot be skipped. Standards and Spec can be retried independently when both fail. Unconfirmed editing agents must be reconciled first.

For a blocked task, choose **Retry worker** to revisit the existing files or **Reverify existing work** when the files already look correct. Both preserve prior evidence and pause the plan. **Resume** dispatches the selected step. Inspect any misplaced originals before approving the diff.

## Worktree setup

Pi reads `.pi/environment.toml` from the project checkout. Under `[environment]`, list Git-ignored files in `copy` and dependency inputs such as a package manifest or lockfile in `watch`. Paths are relative to the checkout. The destination directory must exist. Pi preserves differing local copies and reports the conflict.

If background verification needs setup approval, Pi releases the unstarted reservation and adds **Review workspace setup** under **Needs Attention**. Finish your current chat or edit, then review the checkout and recipe. **Trust setup and continue** approves that recipe for the project. A paused plan still requires Resume. Esc leaves the request pending. **Decline setup and pause plan** clears the request. If the recipe changed, discard the stale request and review the current recipe on Resume.

Changed recipes apply to idle worktrees after trust approval. Pi checks watched inputs again before dispatching debug. Creating, editing or removing a watched file reruns setup, so use repeatable commands. A failed file copy, command or input recording pauses verification. Resume to retry after fixing the cause. Removing a recipe does not undo earlier commands or delete copied files.

## Dependencies discovered during work

Package numbers never impose order. Pause, wait for specialists to finish and use **Edit README** to add `  - Blocked by: T1` under the task consuming T1’s work. Preserve any other blockers. Approving the revision retires the dependent package’s checks and reviews. Resume to continue independent work. The entire dependent package waits for **Approve & integrate** on every prerequisite, even if its first task is independent. When the fetch and push URLs of `origin` (or the sole remote) point to the same GitHub repository, publish and merge those package PRs into the remote final branch, then select **Check merges & resume** (or **Resume** if paused). The coordinator verifies the PR destination, ancestry and reviewed file trees. Pi checks again when a slot becomes available for the dependent package’s first worker. The remote check releases the slot while waiting. Missing access or changed history keeps dependent packages waiting. Projects without a matching destination or existing publication binding use local integration. Unrelated GitHub remotes do not block them.

No-change prerequisites need local acceptance, not a PR. Any changed prerequisites they depend on still require remote merge proof where applicable. Local setup, installs and ignored files are not transferred; consumers must verify their own workspace inputs.

On resume or integration the coordinator fast-forwards the existing checkout to the reviewed integration base if a prerequisite is missing. This includes other changes already approved on that base. Workers leave uncommitted changes, so there are no private commits to replay. Non-overlapping edits stay in place. Local commits or overlapping edits stop the update for manual inspection. Resolve the overlap in the package checkout and resume. Removing an existing prerequisite from a provisioned package is unsupported.

## Command routing and recovery

The dashboard uses a private Moleculer broker for sidebar queries, observer requests and project commands such as draft edits, approval, publishing and final delivery. The project mailbox connects observer windows to the coordinator. Each attached plan has its own broker for plan execution, workspaces, reviews, blockers, chat, workers and the editor. Nested choices and individual chat submissions use these same services. The coordinator checks project trust at dispatch. The editor socket accepts only `orchestrator.ping` and `orchestrator.comment`, each with a request ID.

The receiving plan authorizes each `scheduler.dispatch` grant, including when another plan frees a slot. Native events enter `worker.native`; `worker.status` checks the parent runtime, and `worker.settle` matches the exact report to process exit. `worker.reconcile` uses the original request when reattaching. `dependencies.verify` checks the resolver’s files before the original role retries. Recovery checks the existing `review.correctAutomatic` lane first. A repair records intent before touching files. If interrupted, inspect the affected paths and choose the appropriate manual correction or verification. Pi will not automatically repeat that repair.

Private brokers emit `command.receipt` events with request and parent IDs, actor, target, action and outcome. These events omit arguments and results. The durable run retains execution evidence. A failed attachment can still be cancelled by the project owner after rechecking the registration, README and runner exit.

Keep new commands in the project or plan services and call their typed clients from the UI. Pi subagent RPC carries specialist requests and notifications. The scheduler serializes durable writes across plans. Rendering, navigation and unsent drafts stay local.

## Resolving blockers

Implementation workers can install required dependencies in their worktree using the project package manager and official public registries. They prefer locked versions and disable lifecycle scripts. Host permissions still apply. Debug and review stages have no install grant.

Under **Needs Attention**, open a finding and choose **Ask orchestrator** to keep its package selected. “Why is WP3 blocked?” explains the evidence. “Can you fix WP3?” can guide its live specialist or queue a worker retry. “Recheck the existing edits” queues the full original independent check for an eligible idle task. The coordinator checks the direct request separately from evidence, validates the selected package and attempt, and reports what actually queued or ran. Negations, questions for information, quotes and skills don't grant authority. Name the package or task when several match. Paused plans wait for **Resume**. Chat cannot run a proposed shell command.

“WP2 T4: have the worker install the locked dependencies here and rerun the existing check” routes within the worker’s existing grant. A direct acquisition order such as “Install the missing dependencies for WP1” can queue the separate `dependency-resolver` only for one current permission blocker, after owner confirmation. The resolver is not inferred from a report or question. Plain feedback on an idle current review uses the same scoped snapshot and confirmation gate as `/changes WPn <feedback>`.

Ask to inspect an owned worktree without changing it, apply an evidence-backed owned-file repair, or **restart** an idle package from the approved plan. Restart archives that package’s attempts and reviews but stays in the same checkout. For a specific change to the approved plan, ask the coordinator to propose the revision. The existing README proposal editor displays it for human review and submission; chat cannot silently change a check or grant.

**Recreate worktree** is a separate, explicitly confirmed action under an idle package or through chat (for example, “Recreate the missing WP3 worktree”). It verifies the recorded branch, admin directory and pinned base, then makes a new checkout on a unique branch. An intact original keeps its files and Git state. The coordinator transfers and verifies supported unstaged regular-file changes, tracked deletions and nonignored untracked files. Staged changes, links, unsafe paths and oversized transfers require manual reconciliation. Ignored files and empty directories are not copied. If the recorded directory is missing, its local contents cannot be recovered; confirmation makes a fresh checkout from the pinned base instead. Foreign or ambiguous ownership is refused. The new checkout needs its own setup and independent checks. The old receipt remains in **Corrections** and the old path is listed under the package. A failed transfer leaves the old receipt in use and reports any partial new checkout; there is no pruning or automatic deletion.

For a debug permission blocker, ask for a specific diagnostic workaround (for example, “Exclude remote acquisition; verify the existing offline inputs”). **Retry once** keeps the original check required. **Approve verification exception** retains the limitation across restarts, but the result is diagnostic only: a narrower check cannot verify the task or authorize acceptance. Choose **Reverify existing work** for a fresh full check with the exception removed.

The resolver uses bash with the host's network permissions in the package worktree. Its profile instructs it to use official sources and avoid global installs and lifecycle scripts. These are instructions, not OS isolation. After confirmed process exit the coordinator checks the returned SHA-256 digests against regular files in that checkout. A mismatch or failed acquisition leaves the original role blocked. Matching files permit a retry, never task acceptance. Independent verification and package review still apply.

Review snapshots require the matching `review-loop/scripts/review_snapshot.py` helper with `--manifest`. The digest covers `snapshot.json`, whose `files` list must match the approved paths. Git classifies each regular-file change; renames appear as removal and addition. Binary entries include before/after Git blob IDs, byte sizes and SHA-256 digests (null on the absent side). These identify the captured content, not its safety or suitability. Reviewers assess project evidence and must report incomplete coverage if it is insufficient. Unsupported object types, including symlinks and submodules, block capture.

Each specialist sees the approved objective, package constraints, task dependencies, statuses and acceptance checks. When a worker reports a conflict between tasks with `changes-requested`, debug independently checks the current implementation. A passing check clears the conflict. A confirmed defect sends the worker back into the same package worktree to repair shared code and add a regression test. The coordinator archives earlier passing verdicts and rechecks those tasks before review. Incompatible requirements need a human decision.

Workers verify the requested outcome before editing. Use authorized direct commands for one-off setup and checks; don't add scripts, docs, tests or other files merely to record evidence. Required tests still apply. Report commands, actual results and unrun checks, even when no edits are necessary. Debug independently verifies acceptance in the assigned checkout.

A task verifier or an independent Final, Standards, Spec, or Security reviewer can return `changes-requested` with concrete findings. A review repair requires complete, correctable evidence against the current snapshot and exact exit proof for the affected specialists. It keeps existing human feedback, cannot expand scope, and reruns the original independent task checks and full package review before returning to human acceptance. Stale or incomplete evidence, ambiguous or denied work, and stopped or unconfirmed runners cannot authorize a repair. An unusable report may still get one read-only retry on the same check or digest. For known temporary local errors, a persisted deadline triggers a one-shot wake; the checkout and original check are revalidated before retry. Unknown local failures can get a read-only Debug reproduction, then a different scoped worker strategy based on that evidence. The bounded reasoning call does not hold the scheduler queue.

Automatic setup uses only an existing worker grant: missing npm dependencies can be tied to the exact locked module version; recognized pnpm/Yarn, uv and Cargo blockers can use existing lockfiles. The lane cannot change repository files or unlock a new setup recipe. Only a fresh independent check can certify the original result. At most three substantive automatic interventions and two separate infrastructure retries are available per failure lane, with earlier escalation on repeated evidence or no progress. Other packages keep running.

Each attached plan has its own **Needs Attention** group directly below its title. It lists only that plan’s setup approvals, blockers and health warnings. Project-wide bus errors appear separately under **Project Health** without plan controls. Open a finding to inspect the diff, ask the coordinator, revise the plan, give scoped instructions or request another check. Manual blocker corrections leave the plan paused until **Resume**. Review feedback submitted through **Request changes** preserves the current pause state. Expand **Corrections** under a package to inspect earlier attempts.

The coordinator can repair misplaced README-relative outputs only when the approved plan, finding and worker transcript agree. It checks creation evidence, timestamps, file identity, current bytes and Git ownership. After explicit owner confirmation, it can move a proven output to a missing destination or remove the misplaced duplicate if the expected file has identical bytes. Missing evidence, links, tracked files or later edits prevent repair. Agents cannot authorize their own deletions.

### Additional files during simplification

A blocked simplifier can explain why a scope review is needed by reporting an observed defect with `category: "changes-requested"`, `requestScope: true`, `passed: false`, `complete: false` and evidence. Choose **Needs Attention → Resolve blocker → Review additional files**, then **Resume** if that review is warranted.

A read-only reviewer must justify each additional file against the package objective. The coordinator accepts up to five existing tracked source or test files per decision. A scope report supplies `extraPaths` as an array of `{path, reason}` objects. The scope attempt shows each justification and the cumulative number of distinct additional paths authorized for this package. The worker sees the approved paths and rationale. Only actual changes go into a fresh snapshot for verification, review and commit planning. The automatic correction limit still applies. Scope review cannot be skipped. Architectural decisions require operator guidance.
