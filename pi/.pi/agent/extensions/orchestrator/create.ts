import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { draft, question } from './chat.ts'
import { clean } from './host.ts'
import { parsePlan } from './plan.ts'

type UI = {
  input(title: string, placeholder?: string): Promise<string | undefined>
  editor(title: string, prefill?: string): Promise<string | undefined>
  select(title: string, choices: string[]): Promise<string | undefined>
}

export async function createPlan(cwd: string, conversation: string, ui: UI): Promise<string | undefined> {
  const brief = await ui.editor('Plan brief · review before sending to Pi', conversation)
  if (!brief?.trim()) return
  let notes = brief
  const mode = await ui.select('Plan from this brief', ['Generate now', 'Ask planning questions'])
  if (!mode) return
  while (mode === 'Ask planning questions') {
    const prompt = await question(cwd, notes)
    if (prompt === 'READY') break
    const reply = await ui.editor(prompt + ' · Leave blank to generate now')
    if (reply === undefined) return
    if (!reply.trim()) break
    notes += '\n' + prompt + '\n' + reply
  }
  let markdown = await draft(cwd, notes)
  let title = 'Review plan · edit before saving'
  while (true) {
    const edited = await ui.editor(title, markdown)
    if (!edited?.trim()) return
    markdown = edited.trim() + '\n'
    try {
      parsePlan(markdown)
      break
    } catch (error) {
      title = clean(String(error))
    }
  }
  const slug = (await ui.input('New plan folder', 'short-kebab-case'))?.trim()
  if (!slug) return
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw Error('Use lowercase words separated by hyphens')
  const scratch = join(realpathSync(cwd), '.scratch')
  if (!existsSync(scratch)) mkdirSync(scratch, { mode: 0o700 })
  if (realpathSync(scratch) !== scratch) throw Error('Refusing to write through a .scratch symlink')
  const folder = join(scratch, slug)
  mkdirSync(folder, { mode: 0o700 })
  const path = join(folder, 'README.md')
  writeFileSync(path, markdown, { flag: 'wx', mode: 0o600 })
  return path
}
