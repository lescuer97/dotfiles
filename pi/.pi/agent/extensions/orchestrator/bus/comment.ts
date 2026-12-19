import { basename, relative, resolve } from 'node:path'
import { editable } from '../ui/changes.ts'
import { clean } from '../host.ts'
import { object } from './rpc.ts'

function position(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

// Scope and checkout are resolved by the owning run. The excerpt can include unsaved edits.
export function formatComment(params: unknown, cwd: string): string {
  const { packageId, file, selection, comment } = object(params)
  const { name, path } = object(file)
  const { startLine, endLine, startColumn, endColumn, text } = object(selection)
  if (Object.keys(object(params)).some(key => !['orchestratorId', 'packageId', 'file', 'selection', 'comment'].includes(key)) ||
      Object.keys(object(file)).length !== 2 || Object.keys(object(selection)).length !== 5)
    throw Error('Invalid comment fields')
  if (typeof comment !== 'string' || !comment.trim()) throw Error('Expected a nonblank comment')
  if (!position(startLine) || !position(endLine) || !position(startColumn) || !position(endColumn) ||
      startLine > endLine || (startLine === endLine && startColumn >= endColumn) ||
      typeof text !== 'string' || !text.length || text.split('\n').length !== endLine - startLine + 1) throw Error('Invalid selection')
  if (typeof path !== 'string' || basename(path) !== name || clean(path) !== path ||
      path.split('/').some(part => part.toLowerCase() === '.git')) throw Error('Invalid file path')
  const target = resolve(cwd, path)
  if (relative(cwd, target) !== path || !editable(cwd, target)) throw Error('Unsafe or missing file')

  const location = path + ':' + startLine + ':' + startColumn + '–' + endLine + ':' + endColumn
  const excerpt = text.split('\n').map(line => '> ' + line).join('\n')
  return clean('## ' + (packageId ?? 'General') + '\n\n' + location + '\n' + excerpt + '\n\n' + comment.trim())
}
