import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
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

const reviewOption = '@pi-orchestrator-review'
const paneIdentity = '#{pane_id}:#{pane_pid}'

export async function openNeovim(cwd: string, run: { orchestratorId: string; socketPath: string }, packageId?: string) {
  if (!tmux || !nvim || !lazygit) throw Error('Open Pi inside tmux with nvim and lazygit on PATH.')
  const command = promisify(execFile)
  const execute = async (...args: string[]) => (await command(tmux, args, { timeout: 5000 })).stdout
  // Resolve Git from the selected checkout, even when tmux inherited another repository.
  const env = ['/usr/bin/env', '-u', 'GIT_DIR', '-u', 'GIT_WORK_TREE', '-u', 'GIT_COMMON_DIR',
    '-u', 'GIT_INDEX_FILE', '-u', 'PI_WORK_PACKAGE_ID']
  const address = run.socketPath.startsWith('\0') ? '@' + run.socketPath.slice(1) : run.socketPath
  const editor = [...env, 'PI_ORCHESTRATOR_ID=' + run.orchestratorId, 'PI_ORCHESTRATOR_SOCKET=' + address,
    ...(packageId === undefined ? [] : ['PI_WORK_PACKAGE_ID=' + packageId]), nvim, '-R']
  const status = [...env, '-u', 'PI_ORCHESTRATOR_ID', '-u', 'PI_ORCHESTRATOR_SOCKET', lazygit]
  const signature = createHash('sha256').update(JSON.stringify([cwd, editor, status])).digest('hex')

  const source = process.env.TMUX_PANE ?? ''
  const listed = await execute('list-panes', '-s', ...(/^%\d+$/.test(source) ? ['-t', source] : []),
    '-F', `#{session_id} #{window_id} ${paneIdentity} #{pane_dead} #{pane_current_command} #{${reviewOption}}`)
    .catch(() => '')
  const panes = listed.split('\n').map(line => line.split(' '))
  const session = panes.find(row => /^\$\d+$/.test(row[0]))?.[0]
  const sessionTarget = session ? ['-t', session + ':'] : []
  for (const [owner, window, identity, dead, app, review] of panes) {
    if (owner !== session || !/^@\d+$/.test(window) || dead !== '0' || app !== 'nvim' ||
      !/^%\d+:\d+$/.test(identity) || !review?.endsWith(':' + signature)) continue
    const git = panes.find(([s, w, gitIdentity, gitDead, gitApp]) => s === session && w === window &&
      gitDead === '0' && gitApp === 'lazygit' && /^%\d+:\d+$/.test(gitIdentity) &&
      review === `${identity}:${gitIdentity}:${signature}`)
    if (!git) continue
    const pane = identity.split(':')[0]
    const gitPane = git[2].split(':')[0]
    const atCheckout = (id: string) => execute('display-message', '-p', '-t', id, '#{pane_current_path}')
      .then(path => path === cwd + '\n', () => false)
    if (isAbsolute(cwd) && await atCheckout(pane) && await atCheckout(gitPane)) {
      if (await execute('select-window', '-t', `${session}:${window}`, ';', 'select-pane', '-t', pane)
        .then(() => true, () => false)) return
    }
  }

  // tmux parses trailing semicolons as commands and expands formats in -c even without a shell.
  const launch = (...args: string[]) => execute(...args.map(arg => arg.replace(/;$/, '\\;')))
  const directory = cwd.replaceAll('#', '##')
  const identity = (await launch('new-window', ...sessionTarget, '-P', '-F', paneIdentity,
    '-n', (packageId ?? 'General') + ' · nvim', '-c', directory, ...editor)).trim()
  // Target the new pane even if focus changed while Neovim was starting.
  const pane = identity.split(':')[0]
  if (!/^%\d+$/.test(pane)) throw Error('tmux did not identify the new Neovim pane')
  let gitIdentity: string
  try {
    gitIdentity = (await launch('split-window', '-h', '-d', '-t', pane, '-c', directory,
      '-P', '-F', paneIdentity, ...status)).trim()
  } catch (error) {
    // The pane may already have exited. Never close another pane in the window.
    await execute('kill-pane', '-t', pane).catch(() => {})
    throw error
  }
  // Pane IDs survive respawn. Bind both launch PIDs and argv without reading process environments.
  if (/^%\d+:\d+$/.test(identity) && /^%\d+:\d+$/.test(gitIdentity))
    await execute('set-option', '-p', '-t', pane, reviewOption, `${identity}:${gitIdentity}:${signature}`).catch(() => {})
}
