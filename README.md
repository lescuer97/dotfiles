# Install dotfiles

From the repository root, create the config directory and preview the links:

```sh
mkdir -p "$HOME/.config" "$HOME/.agents/skills"
stow --simulate --verbose -t "$HOME" alacritty ghostty nono nvim opencode terminal tmux agents
stow --simulate --verbose --no-folding -t "$HOME" pi
```

Creating `~/.config` first prevents Stow from folding it into a single symlink. Back up or move any existing conflicting files instead of overwriting them, then install:

```sh
stow -t "$HOME" alacritty ghostty nono nvim opencode terminal tmux agents
stow --no-folding -t "$HOME" pi
```

## JSON planning

Create a JSON plan with the [`to-plan` skill](agents/.agents/skills/to-plan/SKILL.md). See the [planning orchestrator guide](opencode/.config/opencode/extensions/planning-orchestrator/README.md) for the workflow.

## Shared agents and skills

Edit profiles in [`agents/.agents/subagents/`](agents/.agents/subagents/). The `agents` package installs them under `~/.agents/subagents/` alongside `~/.agents/skills/`. The `pi` package keeps Pi's instructions, settings, models, prompts and extension configuration under `~/.pi/agent/`. Use `--no-folding` for `pi` to keep credentials and session files in your home. Keep skill directories linked as a unit for Codex. Don't use `--adopt`.

| Profile | Used by | When to use it |
| --- | --- | --- |
| `scout` | Pi | Locate code, trace dependencies and identify existing tests without executing anything. |
| `worker` | Pi and OpenCode | Implement a scoped change, including tests and documentation. |
| `dependency-resolver` | Pi | Fetch and verify public project dependencies and fixtures on explicit request. |
| `debug` | Pi | Reproduce a failure, measure behavior or run authorized checks. Fix only on request. |
| `reviewer` | Pi | Independently assess a plan or patch for correctness, regressions and coverage gaps. |
| `security` | Pi and OpenCode | Assess trust boundaries and security risks read-only; recommend mitigations. |

OpenCode links to the shared files and uses their model defaults. Pi discovers profiles with a `name` field and uses their model and thinking defaults unless overridden in `subagents.agentOverrides` in `settings.json`. Both workers can run authorized local shell checks. Pi enables optional Code Mode for Worker, Debug, Scout and Reviewer through tool overrides. Scout and Reviewer retain read-only tools. Security and the coordinator keep their existing tool selections. The coordinator owns planning, design decisions and final acceptance.

Migrate shared profiles and Pi settings together. Preserve local settings and merge the complete `subagents.agentOverrides` and `subagents.modelScope` entries. Only Worker needs a Pi model override because its shared model default falls outside the Pi allowlist. Back up any old copies of these profiles in `~/.pi/agent/agents/` and any standalone OpenCode `coding.md` outside the discovery directories to avoid duplicates. Don't move unrelated profiles.

Sign in to OpenAI with `/login` in Pi. For Numes, supply `NUMES_API_KEY` through your environment, never as a literal in `models.json`. Keep `auth.json`, MCP configuration, skill-manager state and backups local. Check `settings.json` before committing: Pi can write a device ID and changelog state back through the link.
