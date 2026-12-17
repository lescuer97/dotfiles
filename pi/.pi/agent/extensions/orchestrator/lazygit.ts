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
export const canOpenLazygit = !!lazygit

export async function openLazygit(cwd: string) {
  if (!tmux || !lazygit) throw Error('Lazygit requires tmux and lazygit on PATH inside tmux.')
  // Multiple command arguments make tmux execute directly without a shell.
  await promisify(execFile)(tmux, ['new-window', '-n', 'lazygit', '-c', cwd, '/usr/bin/env', lazygit], { timeout: 5000 })
}
