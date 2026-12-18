---
name: to-plan
description: Turn grill-me answers, a conversation, or supplied notes into a local plan for implementation or operational work. Use when asked to break work into tasks, group tasks into work packages, or save a plan with numbered tasks and dependencies.
---

# Turn a discussion into a plan

Use the conversation directly. If the user already answered planning questions, use those answers. Check relevant code, tests, project terminology (`CONTEXT.md` or `CONTEXT-MAP.md`) and prior decisions. Trace the current behavior from its entry point to the output before specifying the change. Separate agreed decisions from suggestions.

Name existing files, functions, commands and data fields only when verified. Label proposed additions as new. If evidence is missing, identify what to inspect and what decision it will settle. Ask only when the answer would materially change the plan.

Write one file at `.scratch/<feature-slug>/README.md` in the project root. Use a short lowercase, hyphenated slug. Start with the intended outcome and why it matters. Put shared requirements, decisions, exclusions and unresolved questions here. Keep the plan self-contained. Don't create separate specs, tickets, glossaries or ADRs.

## Work packages

Give each package one outcome that a human can review in one worktree. For code changes, keep the scope reviewable as a single pull request and keep related implementation and tests together across layers. An operational outcome may need only existing commands and verification, not a patch. Split packages when their outcomes can be delivered independently. One package is enough for a small change.

Use a short outcome heading. Before the first checkbox, write a compact brief covering these points in concrete terms.

- **Deliverable.** Describe the starting state, intended result and who can use it. Name the artifact, interface, observable behavior or verified operational state the package delivers.
- **Scope.** Identify the relevant modules, entry points and tests. Explain what to reuse, what to change and which adjacent behavior must stay intact.
- **Contracts.** Name the inputs, output shape, failure behavior and invariants shared by tasks. When a package depends on earlier work, name the exact capability it consumes and what it provides to the next package.
- **Review.** Give the reviewer a realistic end-to-end scenario, expected result and evidence to inspect. Include a meaningful failure or regression case. Explain how to tell the package is complete even if every checkbox is ticked.

Use only details that affect implementation or review. Put shared facts here once. Every task in the package receives this brief.

## Tasks

Each task owns one independently verifiable outcome and any required tests. Give the implementer enough detail to act with only the shared context, package brief and this task. Sibling tasks provide context. Keep each instruction self-contained without relying on the original conversation.

- Start with a concrete verb and target. Name the relevant location, symbol or existing command, the input, the operation and the expected result. A short second sentence on the same line can specify the edge case, constraint or test to add.
- Specify only the implementation decisions that matter. Include exact field names, units, defaults, ordering, error handling or compatibility requirements when relevant. Avoid vague instructions like “handle errors” or “add tests”. Say which error, what must happen and what must remain unchanged.
- Give each task a reproducible `Done when` check. State the setup or fixture, action, expected value or visible result and where to observe it. Include a boundary case when it changes the implementation. Name the focused test or verified command when available. Describe the check as expected work, never as a result already obtained.
- Split a task if part of it can pass or fail independently and deliver a separate outcome. Keep inseparable steps together. A task should never require guessing what “as discussed”, “finish the integration” or “works correctly” means.
- For a new plan, number tasks consecutively across all packages. Put prerequisites first. List only direct blockers by task ID, including across packages. Explain the required input in the task or package brief. Omit the blocker line when there are none.

## Execution format

Use the exact heading, checkbox and field syntax below. Keep the task instruction, optional `Blocked by` list and mandatory `Done when` check on one line each. Put package details before the first task. Do not insert extra fields, nested checklists or free-form prose between tasks. Use ordinary `##` headings for supplementary notes outside packages.

Each package uses one worktree. Plan one-off setup in the worktree that consumes it, rather than as a separate package or a new script. Uncommitted files in the original checkout will be absent. Cross-package blockers require reviewed, explicitly approved local integration before dependent worktrees can start. Notes never authorize commits, merges or publication.

When revising, read the existing plan first. Preserve package and task IDs, completion marks, user notes and unaffected scope. Give new tasks the next unused number, even when inserting them earlier. Don't overwrite an unrelated plan.

## Example README

```markdown
# Saved searches

Let a signed-in user return to a filtered catalog without rebuilding the query. Saved searches are private. Sharing and renaming are out of scope.

## WP1 — Save and reopen a filtered catalog

**Deliverable.** The catalog currently loses filters on navigation. Add a named search list that survives a new session.

**Scope and contract.** Reuse the catalog filter serializer and the authenticated preferences store. Add a saved-search record with a stable ID, trimmed name and a snapshot of the filter values. Scope reads and writes to the signed-in user. Leave the existing search ranking unchanged.

**Review.** Save “Red shoes” with color red and size 42. Sign out, sign back in and reopen it. The controls and results must match the saved query. A second account must see no saved entry.

- [ ] T1 — In the catalog filter panel, add Save search and persist a copy of the serialized filters under the trimmed name. Reject a blank name inline before writing.
  - Done when: In the preferences integration test, save “ Red shoes ” with size 42, then change the active size to 40. Reloading lists one “Red shoes” record with size 42. Submitting spaces makes no write.
- [ ] T2 — In the saved-search list, load the selected record by ID for the current user, replace the active filters and trigger one catalog refresh. Leave the query untouched if the record is unavailable.
  - Blocked by: T1
  - Done when: With a blue filter active, reopen “Red shoes”. The catalog test observes one request for red and size 42 with no blue filter. An unknown ID shows an unavailable message and sends no search request.

## WP2 — Delete one saved search

**Deliverable.** Let the owner remove an obsolete saved search without changing the open catalog.

**Scope and contract.** Use WP1’s saved-search list, stable ID and owner-scoped store. Change the list and deletion operation only. Preserve the active filters and every other record.

**Review.** With two saved searches, remove one and reload. Only the other remains. A failed deletion must leave both entries available for retry.

- [ ] T3 — Add Delete to each saved-search row. Remove the owner’s record by ID and update the list only after the store succeeds. On failure keep the row and display an inline retry action.
  - Blocked by: T2
  - Done when: In the list integration test, fail the first delete of ID A and verify A and B remain. Retry successfully and reload. Only B remains and the active query is unchanged.
```

Before saving, read each task with its package brief and hide the sibling tasks. Could a fresh worker identify the target and deliver the outcome? Could a different verifier reproduce the check and identify a wrong result? Rewrite any task that fails either test. Check that the task checks collectively demonstrate the package outcome, every agreed outcome is covered, IDs are unique and dependencies exist without cycles.

Report the README path, package and task counts, and unresolved decisions. Stop after planning. Do not publish issues, create worktrees, commit or implement.
