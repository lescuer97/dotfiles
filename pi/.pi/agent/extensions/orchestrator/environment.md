# Pi worktree setup

Put this optional file in the source checkout at `.pi/environment.toml`. Preview the commands before trusting the project. Commands run locally with your account's permissions. They may execute project code, including dependency scripts. Trust covers both roles and subsequent worktrees with the same configuration. Keep secrets out of TOML.

```toml
[scheduler]
slots = 8

[environment]
copy = [".env.local"]
inherit = ["NPM_TOKEN"]

[variables]
PORT = "${PI_PORT}"
DATABASE_NAME = "app_${PI_WORKTREE_ID}"

[setup]
commands = ["pnpm install --frozen-lockfile"]

[orchestrator]
commands = ["pnpm generate"]

[worker]
commands = ["pnpm generate"]
```

All sections are optional. The shared project pool defaults to eight slots, capped by Pi’s concurrency limits. Changes apply when the coordinator restarts. Copied files must be regular files under the source root and ignored by Git at the destination. Nested destination folders must exist. Matching copies are reused and local edits block setup. Copies are private to the user. An ignored file is still readable by agents working in that directory.

Each command runs separately in the new checkout under `/bin/sh -ec`, first shared commands, then role commands. Each gets up to five minutes. Pi supplies PATH, HOME, TMPDIR and LANG when available, the requested inherited variables, PI_WORKTREE_PATH, PI_WORKTREE_ID and PI_PORT. The port is checked on loopback and recorded per checkout. A separate process could claim it before your server starts. Variables apply to setup commands only. To persist values for tools that read dotenv, write them to an ignored file from a trusted setup command.

Pi remembers successful setup under the Pi agent directory. Changed setup instructions require trust, and changed watched inputs trigger setup again when idle. After a copy, command or input recording failure, inspect partial changes and stop any remaining setup processes before approving an in-place retry. Setup starts again from the first command, so make commands safe to repeat. If the coordinator crashes while a setup may still be running, Pi blocks reuse to avoid overlapping processes. Inspect the worktree and preserve edits before replacing it.
