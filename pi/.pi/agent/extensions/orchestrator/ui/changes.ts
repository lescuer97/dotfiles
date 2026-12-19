import { spawnSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { sep } from 'node:path'
import { git } from '../plans/binding.ts'
import type { Row } from './board.ts'

const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']
const sensitive = /(^|\/)(\.env($|\.)|\.npmrc$|id_rsa$|credentials\.json$)|\.(pem|key|p12)$|[\x00-\x1f\x7f]/i

export function editable(cwd: string, file: string) {
  try {
    return file.startsWith(realpathSync(cwd) + sep) && realpathSync(file) === file &&
      lstatSync(file).isFile() && !sensitive.test(file.slice(cwd.length + 1))
  } catch { return false }
}

function patch(cwd: string, head: string, tip: string, name: string) {
  if (sensitive.test(name)) return ['Sensitive or unsafe path. Preview withheld.']
  const result = spawnSync('git', ['--no-replace-objects', '--literal-pathspecs', 'diff', ...diffOptions, head, tip, '--', name],
    { cwd, encoding: 'utf8', maxBuffer: 512 * 1024 })
  if (result.error || result.status !== 0) return ['Diff unavailable or larger than 512 KiB. Inspect separately before approving.']
  return result.stdout.split('\n')
}

export function deliveryRows(cwd: string, head: string, tip: string): Row[] {
  for (const hash of [head, tip]) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) throw Error('Expected a full commit ID')
  }
  const args = ['diff', ...diffOptions]
  const names = git(cwd, ...args, '--name-only', '-z', head, tip, '--').split('\0').filter(Boolean)
  const stats = git(cwd, ...args, '--stat', head, tip, '--')
  const files = names.map(name => {
    let details: string[] | undefined
    return {
      id: 'diff:' + head + ':' + tip + ':' + name, label: name, level: 1,
      get details() { return details ??= [name, 'Read only', '', ...patch(cwd, head, tip, name)] },
    }
  })
  return [{
    id: 'delivery:' + tip, label: 'Final diff · ' + names.length, tone: 'good',
    details: ['Integrated changes', head + ' → ' + tip, '', ...stats.split('\n')],
  }, ...files]
}
