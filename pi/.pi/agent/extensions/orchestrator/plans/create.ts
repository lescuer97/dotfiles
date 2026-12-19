import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { draft, question } from '../coordinator/chat.ts'
import { clean, type Context } from '../host.ts'
import { parsePlan } from './plan.ts'

type UI = Context['ui']

async function saveDraft(root: string, markdown: string, ui: Pick<UI, 'input'>) {
  const slug = (await ui.input('New plan folder', 'short-kebab-case'))?.trim()
  if (!slug) return
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw Error('Use lowercase words separated by hyphens')
  const scratch = join(root, '.scratch')
  if (!existsSync(scratch)) mkdirSync(scratch, { mode: 0o700 })
  if (realpathSync(scratch) !== scratch) throw Error('Refusing to write through a .scratch symlink')
  const folder = join(scratch, slug)
  mkdirSync(folder, { mode: 0o700 })
  const path = join(folder, 'README.md')
  writeFileSync(path, markdown, { flag: 'wx', mode: 0o600 })
  return path
}

export async function createPlan(cwd: string, conversation: string, ui: Pick<UI, 'input' | 'editor' | 'select'>) {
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
  return saveDraft(realpathSync(cwd), markdown, ui)
}

export async function importPlan(cwd: string, ui: Pick<UI, 'input'>) {
  const name = (await ui.input('Import plan · project-relative Markdown path', 'docs/feature/README.md'))?.trim()
  if (!name) return
  const root = realpathSync(cwd)
  if (isAbsolute(name) || name.split(sep).includes('..') || !name.endsWith('.md')) {
    throw Error('Choose a project-relative Markdown file')
  }
  const file = realpathSync(resolve(root, name))
  const path = relative(root, file)
  if (path.startsWith('..' + sep) || isAbsolute(path) || !path.endsWith('.md') || !statSync(file).isFile()) {
    throw Error('Select a Markdown file inside this project')
  }
  const markdown = readFileSync(file, 'utf8')
  parsePlan(markdown)
  return saveDraft(root, markdown, ui)
}
