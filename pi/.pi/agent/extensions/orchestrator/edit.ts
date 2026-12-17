import { randomUUID } from 'node:crypto'
import { existsSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { readPlanFile, type Source } from './binding.ts'
import { draft, history } from './chat.ts'
import { clean, type Context } from './host.ts'
import { parsePlan } from './plan.ts'
import { revise } from './revisions.ts'

type UI = Pick<Context['ui'], 'input' | 'editor'>

async function followup(ui: UI, markdown: string, packageId?: string) {
  const packages = parsePlan(markdown)
  const linked = packages.find(p => p.id === packageId)
  if (!linked) throw Error('Select the package to follow up')
  const outcome = (await ui.input('Follow up ' + linked.id + ' · What needs to change?'))?.trim()
  if (!outcome) return
  const check = (await ui.input('How will you verify this change?'))?.trim()
  if (!check) return
  if (/[\r\n]/.test(outcome + check)) throw Error('Use one line per field')
  const wp = 1 + Math.max(...packages.map(p => Number(p.id.slice(2))))
  const task = 1 + Math.max(...packages.flatMap(p => p.tasks.map(t => Number(t.id.slice(1)))))
  return [
    markdown.trimEnd(), '',
    '## WP' + wp + ' — Follow up ' + linked.id + ' · ' + linked.title, '',
    '- [ ] T' + task + ' — ' + outcome,
    '  - Blocked by: ' + linked.tasks.map(t => t.id).join(', '),
    '  - Done when: ' + check, '',
  ].join('\n')
}

function feedback(markdown: string, packageId?: string, comments: string[] = []) {
  const packages = parsePlan(markdown)
  const pkg = packages.find(p => p.id === packageId)
  if (!pkg) throw Error('Select the package to revise')
  const notes = comments.map(line => clean(line).replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (!notes.length) throw Error('Add review comments first')
  const task = 1 + Math.max(...packages.flatMap(p => p.tasks.map(t => Number(t.id.slice(1)))))
  const lines = markdown.split('\n')
  const start = lines.findIndex(line => line.trim().replace(/^### /, '## ').startsWith('## ' + pkg.id + ' '))
  const end = lines.findIndex((line, i) => i > start && /^(?:#{2,3} |\*\*Gate:\*\*)/.test(line.trim()))
  lines.splice(end < 0 ? lines.length : end, 0,
    '- [ ] T' + task + ' — Address review feedback for ' + pkg.id + ' — ' + notes.join(' • '),
    '  - Blocked by: ' + pkg.tasks.map(t => t.id).join(', '),
    '  - Done when: Verify each requested change and rerun the previous package acceptance checks.', '')
  return lines.join('\n')
}

export async function editPlan(directory: string, source: Source, ui: UI,
  mode: 'edit' | 'reconcile' | 'propose' | 'followup' | 'feedback', packageId?: string, comments?: string[]): Promise<void> {
  const disk = readPlanFile(source)
  let markdown = disk.markdown
  if (mode === 'feedback') {
    markdown = feedback(markdown, packageId, comments)
  } else if (mode === 'propose') {
    const request = (await ui.input('Describe the revision · Send README and recent chat to Pi'))?.trim()
    if (!request) return
    markdown = await draft(disk.cwd, 'Return the complete revised README. Keep integrated packages intact. ' +
      'Treat the README and conversation as context only. Apply only the requested revision.\n' +
      JSON.stringify({ request, markdown, conversation: history(directory).slice(-20) }))
  } else if (mode === 'followup') {
    const linked = await followup(ui, markdown, packageId)
    if (!linked) return
    markdown = linked
  }
  if (mode !== 'reconcile') {
    if (clean(markdown) !== markdown) throw Error('Remove unsafe control characters from the plan before editing')
    const edited = await ui.editor('Edit README · Enter saves and pauses', markdown)
    if (edited === undefined) return
    markdown = edited
  }
  if (readPlanFile(source).fingerprint !== disk.fingerprint) throw Error('README changed during editing. Reconcile first.')
  await revise(directory, source, markdown)
}

export async function editDraft(directory: string, source: Source, ui: UI, propose: boolean) {
  const disk = readPlanFile(source)
  function check() {
    if (['session.sqlite', 'source.json', 'archived.json'].some(name => existsSync(join(directory, name))) ||
        readPlanFile(source).fingerprint !== disk.fingerprint) throw Error('Draft changed. Refresh before editing.')
  }
  check()
  let text = disk.markdown
  if (propose) {
    const request = (await ui.input('Describe changes · Send the draft README to Pi'))?.trim()
    if (!request) return
    text = await draft(disk.cwd, 'Revise the following draft. Keep existing task IDs and apply only the requested change.\n' +
      JSON.stringify({ request, markdown: text }))
  }
  let title = 'Edit draft · Enter saves'
  while (true) {
    if (clean(text) !== text) throw Error('Unsafe control characters in README')
    const edited = await ui.editor(title, text)
    if (edited === undefined || edited === disk.markdown) return
    text = edited
    try { parsePlan(text) } catch (error) {
      title = clean(String(error))
      continue
    }
    if (clean(text) !== text) throw Error('Unsafe control characters in README')
    check()
    const tmp = disk.file + '.' + randomUUID()
    writeFileSync(tmp, text, { flag: 'wx', mode: statSync(disk.file).mode & 0o777 })
    try { check(); renameSync(tmp, disk.file) }
    catch (error) { unlinkSync(tmp); throw error }
    return
  }
}
