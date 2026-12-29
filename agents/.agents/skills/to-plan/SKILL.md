---
name: to-plan
description: Turn grill-me answers, a conversation, or supplied notes into a JSON plan for implementation or operational work. Use when asked to break work into tasks, group tasks into work packages, or save a plan with numbered tasks and dependencies.
---

# Turn a discussion into a plan

Always draft one complete `plan_save` JSON object in chat without side effects, even without the extension.

Use prior answers and decisions. Check relevant code, tests and project terminology (`CONTEXT.md` or `CONTEXT-MAP.md`). Trace behavior from entry point to output. Verify existing paths, symbols, commands and fields; label proposed additions. Identify missing evidence and what inspecting it would settle. Ask only about decisions that materially affect the plan.

## Draft format

Before drafting, read [references/plan-save.schema.json](references/plan-save.schema.json), the strict `plan_save` input from `planning-orchestrator/index.ts` and `DraftSchema` in `plan.ts`. Check dependencies and revision rules separately.

```json
{
  "draft": {
    "title": "Reopen saved catalog filters",
    "description": "Let users repeat a search after reload. Sharing is out of scope.",
    "stages": [{
      "name": "WP1",
      "description": "Replace transient filters with an option to save and reopen a named snapshot.",
      "scope": "Change the catalog filter panel and its integration tests, not ranking.",
      "contracts": "Store a copy of the filters by trimmed name in the current user's preferences.",
      "review": "Save size 42, switch to 40, reload and reopen. Expect 42. A second account must see no entry.",
      "blocked_by": [],
      "tasks": [{
        "name": "T1",
        "agent": "worker",
        "purpose": "Preserve filters across sessions.",
        "instructions": "Add Save to the panel and test snapshot storage and blank-name rejection.",
        "done_when": "Save ' Shoes ' at size 42, then select 40. After reload preferences show Shoes at 42. Spaces alone cause no write.",
        "checks": [],
        "blocked_by": []
      }, {
        "name": "T2",
        "purpose": "Restore a search without retaining stale filters.",
        "instructions": "List the user's snapshots in the panel. Replace active filters on selection and test account isolation.",
        "done_when": "Open Shoes with blue active. Observe one refresh for size 42 without blue. Switch accounts and verify Shoes is absent.",
        "checks": [],
        "blocked_by": ["T1"]
      }]
    }]
  }
}
```

Use globally unique names. Number new tasks consecutively across packages, prerequisites first. List each direct blocker once by name: stages reference stages, tasks reference tasks. Check both graphs for missing references and cycles, including stage dependencies implied by cross-stage task blockers.

## Work packages and tasks

Put the goal, rationale, shared requirements, decisions, exclusions and open questions in the draft description. Distinguish suggestions from agreements. Keep the plan self-contained; don't create companion artifacts.

Each stage delivers one independently reviewable outcome in one worktree. Keep related implementation and tests together across layers. One stage can suffice. Describe the starting state, deliverable and beneficiary; scope the entry points, reuse and exclusions. Specify inputs, outputs, failure behavior, invariants and capabilities consumed from or provided to other stages. Give reviewers an end-to-end scenario, expected evidence and a regression case.

Plan one-off setup in the consuming worktree using existing commands, not a separate stage or script. Operational work may require no patch. Uncommitted checkout files won't carry over. Cross-stage blockers require reviewed, explicitly approved local integration before dependent worktrees start.

Give each task one verifiable outcome and its tests. Explain why in `purpose`. Start `instructions` with a concrete verb and target. Specify the input, operation, result and relevant edge cases or compatibility constraints. In `done_when`, describe a reproducible fixture, action, expected result and observation point, not a claimed pass. Put verified commands in `checks`, or use `[]` for explicit manual checks in `done_when`.

Assign `explore` to read-only search, `worker` to implementation and verification, and `security` to read-only audits after implementation and verification. Omission defaults to `worker` on creation and preserves existing assignments on edits. Change only pending assignments.

## Review and save

Read each task with only the shared context and stage brief. Could a fresh worker deliver it and an independent verifier detect a wrong result? Rewrite until yes. Check that the combined checks demonstrate every agreed outcome.

The extension owns `.opencode-plans/`, generates runtime fields and maps blocker names to UUIDs on save. Never submit runtime fields, a stored plan or the sidebar overview to `plan_save`.

Save only on explicit request through `plan_save` in the authorized local main Build session. Call `plan_read {}` before revising or saving. Confirm the intended plan and owning session; never overwrite another plan or treat a failed read as an empty result.

- For creation, confirm no current plan and omit `revision`.
- For edits, rebuild the full draft from authored fields, mapping stage and task blocker UUIDs back to names. Preserve names, notes, unaffected scope and started work; use the next unused numbers for additions. Put the exact current `revision` beside `draft`, never inside it. Never guess a revision.
- On conflict, reread and reconcile before any authorized retry. Never bypass restrictions or write plan or state files directly.

If saving wasn't requested, tools are absent or restricted, ownership or revision can't be confirmed, or saving fails, return the JSON in chat. Mark it **Unsaved** and explain why outside the JSON. Report the confirmed revision on success, package and task counts, and unresolved decisions. Stop. Never start execution, create worktrees, implement, commit, merge or publish.
