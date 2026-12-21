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

## Codex work packages

Use Python 3.9+, Git, Codex CLI with `codex queue`, tmux, Neovim and Lazygit. Use this checkout’s `nvim` configuration and put `~/.local/bin` on PATH. The `codex` package adds a skill, a native agent profile and two executables. It leaves `config.toml`, credentials and existing model defaults alone.

On a fresh installation create the directories below before linking. Use normal Stow folding for skills so Codex sees whole skill folders. If the shared skills are already installed, omit `agents` from the last two commands. Inspect conflicts before installing.

```sh
mkdir -p "$HOME/.agents/skills" "$HOME/.codex/agents" "$HOME/.local/bin"
stow --simulate --verbose -t "$HOME" codex agents
stow -t "$HOME" codex agents
```

1. In Codex, use `$to-plan` to create and review `.scratch/search/README.md`. Substitute your own slug for `search`.
2. From the project root in a tmux shell, run `wp run search WP1 WP2`. This opens one Codex coordinator with the ready worktrees added to its writable paths. It skips blocked packages. For an existing Codex chat, invoke `$work-packages search WP1 WP2` if it already has access to the sibling directories. `wp start search WP1` prepares a single checkout without launching Codex.
3. The coordinator uses `$handoff-prompt` to brief one Sol worker per ready package, inspects results after `$simplify-diff` and `$incremental-commits`, and runs `wp propose` in each worktree. See the [skill](codex/.agents/skills/work-packages/SKILL.md) for the proposal format. Each package starts from committed HEAD. Uncommitted files in the original checkout stay there.
4. Type `!review search WP1` inside the coordinator. Use `!review` for the current checkout. Reopening focuses the same window and restores a missing pane. A different thread cannot take over an open review. Close that window before switching its feedback destination. Wait for the worker to finish before editing.
5. Select code in Neovim, press **Space o c**, type a comment and press **Enter**. Each comment goes directly to the originating Codex queue with the package, file and line/column range. Selected code stays local. Escape cancels. Save edits before commenting if Codex needs to see them. Return with **Ctrl+b l**.
6. Review the proposed subjects, file groups and check results. To approve the exact series, run `!wp commit <token> search WP1` from the coordinator. This creates local commits only. Keep the index unstaged. Plan, file or proposal changes require a fresh proposal. Integrate separately in the original checkout after review. Dependent packages require the approved tip in HEAD, so a squash merge will not unlock them.

The helper stores package records under the common Git directory in `codex-wp/<slug>/`. Use a fresh slug for a new plan. The POC expects one commit series per package, one group per file and one coordinator per plan. Git hooks run normally. If a commit fails mid-series, inspect the branch and index manually. The helper checks the submitted evidence and snapshot. It cannot verify that a written test result is true or prevent direct Git commands.

Run `python3 -B tests/test_wp.py`, `sh tests/review.sh` and `nvim --headless -u NONE -i NONE -n -l nvim/tests/codex_review.lua` from the dotfiles root to test the workflow.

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
