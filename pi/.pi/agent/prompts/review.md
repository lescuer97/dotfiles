---
description: Delegate an independent read-only review to reviewer
argument-hint: "<task, plan, or diff artifact>"
---
Use the subagent tool with agent: "reviewer", an explicit authorized cwd, and options: { agentScope: "user", context: "fresh", maxOutput: { bytes: 12000, lines: 160 } }. Include the requirements, review scope, exact diff or readable patch artifact for code changes, and actual verification evidence. Do not override the profile model or tools. Reviewer cannot run shell commands or change files. If the code diff is unavailable, obtain it through an authorized debug task or ask for it; do not pretend current files prove the change. Report findings, evidence, and unverified checks honestly.

Task:
$ARGUMENTS
