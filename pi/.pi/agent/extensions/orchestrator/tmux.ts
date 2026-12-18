import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

function executable(name: string) {
  for (const dir of process.env.PATH?.split(delimiter) ?? []) {
    if (!isAbsolute(dir)) continue
    const path = join(dir, name)
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch { /* Continue searching PATH. */ }
  }
}

const tmux = process.env.TMUX && executable('tmux')
const lazygit = tmux && executable('lazygit')
const nvim = tmux && executable('nvim')
export const canOpenNeovim = Boolean(tmux && nvim && lazygit)

export async function openNeovim(cwd: string, run: { orchestratorId: string; socketPath: string }, packageId?: string) {
  if (!tmux || !nvim || !lazygit) throw Error('Open Pi inside tmux with nvim and lazygit on PATH.')
  const execute = promisify(execFile)
  const options = { timeout: 5000 }
  // Resolve Git from the selected checkout, even when tmux inherited another repository.
  const env = ['/usr/bin/env', '-u', 'GIT_DIR', '-u', 'GIT_WORK_TREE', '-u', 'GIT_INDEX_FILE', '-u', 'PI_WORK_PACKAGE_ID']
  const { stdout } = await execute(tmux, [
    'new-window', '-P', '-F', '#{pane_id}', '-n', (packageId ?? 'General') + ' · nvim', '-c', cwd,
    ...env, 'PI_ORCHESTRATOR_ID=' + run.orchestratorId, 'PI_ORCHESTRATOR_SOCKET=' + run.socketPath,
    ...(packageId ? ['PI_WORK_PACKAGE_ID=' + packageId] : []), nvim, '-R',
  ], options)
  // Target the new pane even if focus changed while Neovim was starting.
  const pane = stdout.trim()
  if (!/^%\d+$/.test(pane)) throw Error('tmux did not identify the new Neovim pane')
  try {
    await execute(tmux, ['split-window', '-h', '-d', '-t', pane, '-c', cwd,
      ...env, '-u', 'PI_ORCHESTRATOR_ID', '-u', 'PI_ORCHESTRATOR_SOCKET', lazygit], options)
  } catch (error) {
    // The pane may already have exited. Never close another pane in the window.
    await execute(tmux, ['kill-pane', '-t', pane], options).catch(() => {})
    throw error
  }
}
