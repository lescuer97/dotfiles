import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { clean, type Host } from '../host.ts'

// Use Pi's resolved registry, including its precedence and disabled skills.
// Neither the editor nor the observer mailbox supplies a filesystem path.
export function chatSkills(pi: Pick<Host, 'getCommands'>) {
  const seen = new Set<string>()
  return (pi.getCommands?.() ?? []).flatMap(command => {
    const { name, source, sourceInfo, description } = command
    const path = sourceInfo?.path
    if (source !== 'skill' || !/^skill:[a-zA-Z0-9._-]+$/.test(name) ||
        !path || !isAbsolute(path) || seen.has(name)) return []
    seen.add(name)
    return [{ name, path, description: clean(description ?? '').replace(/\s+/g, ' ').slice(0, 160) }]
  })
}

export type ChatSkill = ReturnType<typeof chatSkills>[number]

export function selectedSkill(message: string, skills: ChatSkill[]) {
  const match = /^\/skill:([^\s]*)/.exec(message.trimStart())
  if (!match) return
  const skill = skills.find(s => s.name === 'skill:' + match[1])
  if (!skill) throw Error('Unknown Pi skill. Type / to choose a loaded skill.')
  const file = statSync(skill.path, { throwIfNoEntry: false })
  if (!file?.isFile() || file.size > 256 * 1024) throw Error('Selected skill unavailable or larger than 256 KiB.')
  const instructions = readFileSync(skill.path, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim()
  if (!instructions) throw Error('The selected skill has no instructions.')
  return { name: skill.name, baseDir: dirname(skill.path), instructions }
}
