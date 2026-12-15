---
description: Debug an issue with GPT-6.1 Sol, agent-browser, and diagnostic tools
argument-hint: "<issue or URL>"
---
Use the subagent tool with agent: "debug", an explicit authorized cwd, and options: { agentScope: "user", context: "fresh", maxOutput: { bytes: 12000, lines: 160 } }. Do not override the profile's model, tools, or skills. Default to diagnosis only unless the task explicitly requests a fix. Include the authorized project directory and target URL in the self-contained task when known; otherwise ask before accessing ambiguous targets. Follow the profile security considerations. Report the actual result and any failures, including whether commands ran without a sandbox. If no task is supplied, ask what issue to debug.

Task:
$ARGUMENTS
