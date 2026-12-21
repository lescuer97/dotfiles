---
name: work-packages
description: Implement approved $to-plan work packages with Codex subagents, isolated Git worktrees and a human-reviewed incremental commit proposal. Use for a named plan slug and package IDs or a request to execute ready packages.
---

# Coordinate work packages

Read the original checkout's `.scratch/<slug>/README.md`. If planning is still needed, use $to-plan and stop for plan review. Implementation requires a user request to start the package(s). Stay in the original checkout as coordinator.

## Dispatch

Run `wp start <slug> WP1` for each requested package. It prints an absolute path, reuses existing worktrees and checks integrated prerequisites. Defer blocked packages. Run independent ready packages in parallel within the client's concurrency limit. Keep one writer per worktree. Check for existing changes and reuse a live worker for follow-ups.

For each package, apply Mitchell Hashimoto's $handoff-prompt. Write a self-contained Markdown brief in a fresh private temporary directory outside the checkout. Include the absolute plan path, worktree, expected branch, package scope and dependencies, task IDs and acceptance checks, relevant user decisions, existing edits and expected verification. Reference long artifacts by path. Omit secrets. Use that brief for every fresh agent or model change, updating it with progress and unresolved findings.

Spawn one native `package_worker` per ready package. Pass its Markdown handoff path and assigned directory. Use fresh context when available. Wait for results. If the assigned path is unavailable to the sandbox, report the path and the required permission. Never move implementation back to the coordinator checkout.

## Review

Inspect each returned diff including untracked files. Verify task evidence, the $simplify-diff pass and the $incremental-commits grouping. Follow up with the same worker for missing work. Hold the proposal if checks failed or are incomplete. In the package worktree run `wp propose` with JSON on stdin, for example:

```json
{
  "simplify": "Removed a redundant wrapper before rerunning the tests",
  "checks": {"T1": "pytest tests/test_search.py passed 6 tests including empty input"},
  "commits": [
    {"subject": "Save searches", "files": ["search.py", "tests/test_search.py"]},
    {"subject": "Document saved searches", "files": ["README.md"]}
  ]
}
```

Include every task ID and assign every changed path exactly once. Keep tests with the behavior they verify. Use one commit when the outcome is indivisible. Present the actual proposal, results, risks and the commands `!review <slug> WP1` and `!wp commit <token> <slug> WP1`. Stop for the user's decision.

Each Neovim message contains one comment and a file range. Collect feedback by package in Codex and read the referenced lines in that worktree. Preserve the user's edits, send changes to its worker, reverify and repropose. Only the user runs the commit command. Integration needs separate explicit approval. Never merge, push, publish or remove worktrees as a side effect of this workflow.
