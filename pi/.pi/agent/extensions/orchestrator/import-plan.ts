import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Context } from './host.ts'
import { parsePlan } from './plan.ts'

export async function importPlan(cwd: string, ui: Pick<Context['ui'], 'input'>): Promise<string | undefined> {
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
  const slug = (await ui.input('New plan folder', 'short-kebab-case'))?.trim()
  if (!slug) return
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw Error('Use lowercase words separated by hyphens')
  const target = join('.scratch', slug, 'README.md')
  const scratch = join(root, '.scratch')
  if (!existsSync(scratch)) mkdirSync(scratch, { mode: 0o700 })
  if (realpathSync(scratch) !== scratch) throw Error('Refusing to write through a .scratch symlink')
  mkdirSync(join(scratch, slug), { mode: 0o700 })
  const destination = join(root, target)
  writeFileSync(destination, markdown, { flag: 'wx', mode: 0o600 })
  return destination
}
