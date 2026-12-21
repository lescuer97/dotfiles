---
description: Delegate a focused read-only security audit to security
argument-hint: "<security question, authorized scope, or diff artifact>"
---
Use the subagent tool with agent: "security", an explicit authorized cwd, and options: { agentScope: "user", context: "fresh", maxOutput: { bytes: 12000, lines: 160 } }. Build a self-contained brief with the security question, authorized files and trust boundaries, relevant entry points or exact diff when reviewing a change, known constraints, and actual verification evidence. Do not override the profile model or tools. Security can inspect local code but cannot run commands, edit, access network services, or delegate. Do not authorize active testing by implication. Ask if the task or authorized target is unclear. Report evidence-backed findings, limitations, and unverified checks honestly.

Task:
$ARGUMENTS
