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
export const checkoutTools = new Map<string, string>()
if (lazygit) checkoutTools.set('lazygit', 'Open Lazygit')
if (nvim) checkoutTools.set('nvim', 'Open Neovim')

async function openWindow(name: string, cwd: string, args: string[]) {
  if (!tmux) throw Error('Open the orchestrator inside tmux.')
  // Multiple arguments make tmux execute directly without a shell.
  await promisify(execFile)(tmux, ['new-window', '-n', name, '-c', cwd, '/usr/bin/env', ...args], { timeout: 5000 })
}

export function openLazygit(cwd: string) {
  if (!lazygit) throw Error('Lazygit requires tmux and lazygit on PATH inside tmux.')
  return openWindow('lazygit', cwd, [lazygit])
}

export function openNeovim(cwd: string, run: { orchestratorId: string; socketPath: string }, packageId?: string, file?: string) {
  if (!nvim) throw Error('Neovim requires tmux and nvim on PATH inside tmux.')
  return openWindow((packageId ?? 'General') + ' · nvim', cwd, [
    '-u', 'PI_WORK_PACKAGE_ID',
    'PI_ORCHESTRATOR_ID=' + run.orchestratorId,
    'PI_ORCHESTRATOR_SOCKET=' + run.socketPath,
    ...(packageId ? ['PI_WORK_PACKAGE_ID=' + packageId] : []),
    nvim, '-R', ...(file ? ['--', file] : []),
  ])
}
