---
name: to-plan
description: Turn grill-me answers, a conversation, or supplied notes into a local implementation plan. Use when asked to break work into tasks, group tasks into work packages, or save a plan with numbered tasks and dependencies.
---

# Turn a discussion into a plan

Use the conversation directly. `grill-me` is optional; don't repeat the interview. Check relevant code, project terminology (`CONTEXT.md` or `CONTEXT-MAP.md`) and existing decisions when they affect the breakdown. Distinguish agreed decisions from suggestions. Ask only if a missing answer would materially change the plan; otherwise note the open question.

Write one file at `.scratch/<feature-slug>/README.md` in the project root. Use a short lowercase, hyphenated slug. Start with the intended outcome and why it matters. Include only relevant terms, decisions and their rationale, scope exclusions, or open questions. Don't create separate specs, tickets, glossaries or ADRs.

## Break down the work

- **Work package (WP1, WP2, …):** group related tasks into one change a human could review as a single merge request in one worktree. Split independent outcomes, not technical layers. One package is enough for a small change.
- **Task (T1, T2, …):** give each task a short, plain-language title that says what changes and for whom. A reader who missed the discussion should understand the scope and how to verify it from the task alone. Use one sentence for the outcome and a concrete `Done when` check. Add a brief scope boundary only if needed.
- **Size by outcome, not by file or step.** Keep the implementation and tests for one behavior together, even across layers. Split a task when it bundles changes that could be accepted independently. Combine steps that only make sense together. For example, “Save a named search” includes storing the filters and testing persistence; “Delete a saved search” is a separate task.
- Number tasks consecutively across the entire plan, never restarting per package. Put prerequisites first and cite direct blockers by task ID, even across packages. Omit the blocker line when none exist.
- When revising, read the existing plan first. Preserve task and package IDs, completion marks and user notes. Give new tasks the next unused number, even when inserting them earlier. Don't overwrite an unrelated plan.

## Execution format

Use the exact heading, checkbox and field syntax below. Keep each task title, `Blocked by` list and `Done when` check on one line each. Put shared requirements in the introduction, and ownership or package constraints between the `## WPn — Title` heading and its first task. Use ordinary `##` headings for supplementary notes outside packages. Do not put free-form prose between tasks.

Each specialist receives shared context, its package description and its own task, not the entire plan. Include essential contracts directly; uncommitted files are absent from new worktrees. Express dependencies with task IDs, not just prose. Cross-package blockers require reviewed, explicitly approved local integration before dependent worktrees can start. Notes never authorize commits, merges or publication.

## Example README

```markdown
# Saved searches

Let people reopen a search without rebuilding its filters. Sharing is out of scope.

## WP1 — Save and reopen a search

- [ ] T1 — Save the current filters under a name.
  - Done when: the named search is still listed after signing out and back in.
- [ ] T2 — Reopen a saved search.
  - Blocked by: T1
  - Done when: reopening restores the saved filters and refreshes the results.

## WP2 — Remove saved searches

- [ ] T3 — Delete a saved search from the list.
  - Blocked by: T1
  - Done when: the deleted search stays gone after reload and other searches remain.
```

Check that every agreed outcome is covered, IDs are unique, and blockers exist without cycles. Report the README path, package and task counts, and any unresolved decisions. Stop at planning: don't publish issues, create worktrees, commit or implement.
