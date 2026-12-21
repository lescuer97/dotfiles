---
description: Delegate read-only codebase exploration or synthesis of supplied research materials to scout
argument-hint: "<task>"
---
Use the subagent tool with agent: "scout", an explicit authorized cwd, and options: { agentScope: "user", context: "fresh", maxOutput: { bytes: 12000, lines: 160 } }. Build a self-contained task from the request below and only the relevant known constraints. Do not override the profile model or tools. Report actual results and failures honestly. If no task or authorized target is known, ask before launching.

Task:
$ARGUMENTS
