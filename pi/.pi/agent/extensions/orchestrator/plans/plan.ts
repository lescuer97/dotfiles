type Task = { id: string; title: string; doneWhen: string; blockers: string[] }
type Package = { id: string; title: string; context: string; tasks: Task[]; blockers: string[] }

function checkGraph(nodes: { id: string; blockers: string[] }[]) {
  const pending = new Map(nodes.map(node => [node.id, node.blockers]))
  while (pending.size) {
    const before = pending.size
    for (const [id, blockers] of pending) {
      if (!blockers.some(dep => pending.has(dep))) pending.delete(id)
    }
    if (pending.size === before) throw Error(`Dependency cycle blocks ${[...pending.keys()].join(', ')}`)
  }
}

// Parse the narrow to-plan format, not arbitrary Markdown. Checkboxes aren't verification evidence.
export function parsePlan(markdown: string): Package[] {
  const packages: Package[] = []
  const shared: string[] = []
  const owners = new Map<string, Package>()
  let milestone = ''
  let pkg: Package | undefined
  let task: Task | undefined
  for (const [index, raw] of markdown.split('\n').entries()) {
    const line = raw.trim()
    if (!line) continue
    const heading = line.match(/^#{2,3} (WP[1-9]\d*) [—–-] (\S.*)$/)
    const item = line.match(/^- \[[ xX]\] (T[1-9]\d*) [—–-] (\S.*)$/)
    const check = line.match(/^- Done when: (\S.*)$/)
    const deps = line.match(/^- Blocked by: (T[1-9]\d*(?:, *T[1-9]\d*)*)$/)
    if (heading) {
      const [, id, title] = heading
      if (packages.some(p => p.id === id)) throw Error(`Duplicate ${id}`)
      const context = milestone ? milestone + '\n' : ''
      pkg = { id, title, context, tasks: [], blockers: [] }
      packages.push(pkg)
      task = undefined
    } else if (item && pkg) {
      const [, id, title] = item
      if (owners.has(id)) throw Error(`Duplicate ${id}`)
      owners.set(id, pkg)
      task = { id, title, blockers: [], doneWhen: '' }
      pkg.tasks.push(task)
    } else if (task && check && !task.doneWhen) {
      task.doneWhen = check[1]
    } else if (task && deps && !task.blockers.length) {
      task.blockers = deps[1].split(/, */)
    } else if (/^#{1,6}\s*WP|^[-*+]\s*(\[|T\d|Blocked by|Done when)/i.test(line)) {
      throw Error(`Unexpected plan syntax at line ${index + 1}: ${line}`)
    } else if (/^\*\*Gate:\*\*\s+\S/.test(line) && task?.doneWhen) {
      // Preserve the gate for reviewers. Explicit task dependencies control execution.
      pkg = task = undefined
      shared.push(line)
    } else if (line.startsWith('## ')) {
      pkg = task = undefined
      milestone = /^## Milestone\s+\d+\b/i.test(line) ? line : ''
      if (!milestone) shared.push(line)
    } else if (task) {
      throw Error(`Unexpected plan syntax at line ${index + 1}: ${line}`)
    } else if (pkg) pkg.context += `${line}\n`
    else shared.push(line)
  }
  if (!packages.length) throw Error('No work packages found')
  for (const p of packages) {
    p.context = [shared.join('\n'), `${p.id} — ${p.title}`, p.context.trim()].filter(Boolean).join('\n')
    if (!p.tasks.length) throw Error(`Empty ${p.id}`)
    for (const t of p.tasks) {
      if (!t.doneWhen) throw Error(`Missing acceptance check for ${t.id}`)
      for (const dep of t.blockers) {
        const owner = owners.get(dep)
        if (!owner) throw Error(`Unknown blocker ${dep} for ${t.id}`)
        if (owner !== p && !p.blockers.includes(owner.id)) p.blockers.push(owner.id)
      }
    }
  }
  checkGraph(packages.flatMap(p => p.tasks))
  checkGraph(packages)
  return packages
}
