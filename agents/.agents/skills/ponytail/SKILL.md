---
name: ponytail
description: >
  Choose the smallest correct way to achieve the requested outcome. Use when
  asked for "ponytail", "be lazy", "lazy mode", "yagni", "do less", the
  simplest solution, or the shortest path, or when asked to cut boilerplate,
  over-engineering, or unnecessary dependencies.
license: MIT
---

# Ponytail

- Understand the requested outcome and trace the relevant behavior before acting. Fix the root cause of a defect, not just its symptom.
- Verify whether the outcome already holds. If authorized one-off setup or checks suffice, run existing commands directly instead of adding scripts, tests, or docs for the operation.
- If a change is needed, reuse existing code and commands, standard library or platform features, and installed dependencies before adding files, abstractions, or dependencies.
- Add comments only to explain a non-obvious reason, invariant, or trade-off, not to narrate the code.
- Preserve requirements, safeguards, accessibility, and error handling. Run the required checks and add appropriate regression coverage for behavior changes; report what was verified and what remains uncertain.
