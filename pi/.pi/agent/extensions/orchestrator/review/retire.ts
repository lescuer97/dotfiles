import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { git, type Source } from '../plans/binding.ts'
import { commandContext } from '../bus/broker.ts'
import { stopAgents } from '../execution/cancel.ts'
import { integration } from '../workspace/integration.ts'
import type { Run } from '../ui/panel.ts'
import type { ParentBus } from '../bus/rpc.ts'
import { inspectExecution, pause } from '../execution/scheduler.ts'
import { checkWorkspace } from '../workspace/worktrees.ts'

// A replacement must work even when opening the old coordinator failed to bind the new README.
export async function retire(directory: string, source: Source, bus: ParentBus, run: Run | undefined,
  remove: boolean, markdown: string, owns: () => boolean) {
  const requestId = commandContext.getStore()?.requestId
  const started = !existsSync(join(directory, 'archived.json')) && existsSync(join(directory, 'session.sqlite'))
  function check() {
    if (!owns()) throw Error('Coordinator changed. Refresh first.')
    if (started) {
      const file = join(directory, 'source.json')
      if (realpathSync(file) !== file) throw Error('Unexpected registration path')
      const entry = JSON.parse(readFileSync(file, 'utf8')).source
      if (entry?.cwd !== source.cwd || entry.path !== source.path) throw Error('Plan registration changed')
    }
    if (realpathSync(source.path) !== source.path || readFileSync(source.path, 'utf8') !== markdown)
      throw Error('README changed. Refresh and select the action again.')
    if (remove && !/^\.scratch\/[^/]+\/README\.md$/.test(relative(source.cwd, source.path)))
      throw Error('Only scratch plans can be deleted')
  }
  check()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (realpathSync(directory) !== directory) throw Error('Unexpected coordinator directory')
  let state: Awaited<ReturnType<typeof inspectExecution>> | undefined
  if (started) {
    if (run) {
      await run.execution.pause()
      state = await run.execution.inspect()
      check()
      await run.worker.stopAll(state, check)
    } else {
      // The project lease owns recovery when the changed README prevents binding.
      await pause(directory)
      state = await inspectExecution(directory)
      check()
      await stopAgents(bus, state, check)
    }
    check()
  }
  await run?.close()
  const backup = remove ? join(dirname(source.path), '.cancelled-' + randomUUID() + '.md') : undefined
  check()
  writeFileSync(join(directory, 'cancelled.json'), JSON.stringify({source, backup, requestId}), {flag:'wx', mode:0o600})
  if (backup) renameSync(source.path, backup)
  const kept: string[] = []
  // A cancelled run may have unfinished edits. Never force-remove those worktrees.
  if (state && existsSync(join(directory, 'integration.json'))) {
    const root = join(directory, 'worktrees')
    try {
      const { head } = JSON.parse(readFileSync(join(directory, 'integration.json'), 'utf8'))
      const main = integration(directory, { cwd: source.cwd, path: relative(source.cwd, source.path), head },
        state.milestones.at(-1)?.tip ?? head)
      if (!main) throw Error('Missing integration')
      const removeClean = (cwd: string, branch: string, tip: string) => {
        if (git(cwd, 'status', '--porcelain', '--ignored', '--untracked-files=all')) throw Error('Local edits')
        git(source.cwd, 'worktree', 'remove', '--', cwd)
        git(source.cwd, 'update-ref', '--no-deref', '-d', 'refs/heads/' + branch, tip)
      }
      for (const w of state.workspaces) {
        try {
          if (dirname(w.cwd) !== root || !w.branch.startsWith(main.prefix + '/wp') ||
              checkWorkspace(source.cwd, w) !== w.base) throw Error('Preserve workspace')
          removeClean(w.cwd, w.branch, w.base)
        } catch { kept.push(w.cwd) }
      }
      removeClean(main.cwd, main.branch, state.milestones.at(-1)?.tip ?? head)
    } catch { kept.push(root) }
  }
  return { backup, kept }
}
