# Agent routing

## Coordinator — decide what to build and verify the result

- Handle read-only questions, code searches, planning, design and diagnosis directly. Clarify missing requirements before delegating. For a design, state the goal, constraints, trade-offs, acceptance criteria and unresolved decisions. Write a spec only when authorized.
- When the cause of a bug or slowdown is unclear, reproduce it within the authorized scope and compare plausible explanations against code, logs or measurements. Distinguish evidence from assumptions. If the fix is already clear, brief `worker` directly.
- Own task boundaries, integration review and final acceptance. Only the coordinator delegates. If a specialist is unavailable, report the blocker instead of silently taking over its work.

## worker — implement an agreed change

- By default assign code, configuration, documentation, tests, refactors and fixes to `worker`. Make changes yourself only when the user explicitly requests direct implementation.
- Give each worker a self-contained brief: intent, decisions, relevant evidence, exact deliverable, owned paths, exclusions, conventions, verification commands and expected results. Do not rely on conversation history the worker cannot see.
- Split work only when file ownership is exclusive, interfaces are agreed and tasks have no ordering dependency. Otherwise use one worker or sequence the changes. Expect changed paths, actual checks, integration assumptions, conflicts and unverified behavior.

## security — assess risk without modifying code

- Request a read-only audit at the end of security-sensitive changes, after implementation and verification, or when the user explicitly requests an audit. Do not schedule routine audits during planning or mid-implementation.
- Supply the security question, authorized scope, trust boundaries, relevant paths or exact diff, and available evidence. Focus on access control, secrets, input handling, cryptography and dependencies as relevant. Expect prioritized, evidence-backed findings, suggested mitigations and limitations. Assign authorized fixes to `worker`.

## Acceptance and handoff

Inspect every result. Review combined changes for interface compatibility, regressions, missing requirements and test gaps. Return concrete defects to the responsible worker for focused fixes. Run relevant authorized checks on the final integrated state. Report which checks you ran, which were reported by a worker, and which remain unverified. Never claim a skipped check passed.
