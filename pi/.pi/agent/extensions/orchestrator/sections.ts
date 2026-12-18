import type { reviewPlan } from './binding.ts'
import type { Row } from './board.ts'

type Item = {
  key: string
  title: string
  phase: 'review' | 'ready' | 'running' | 'paused' | 'final' | 'archived'
  rows: Row[]
  reviews: Row[]
  attention?: Row[]
}

const groups: [Item['phase'] | 'queue' | 'attention', string, Row['tone'], string][] = [
  ['review', 'PLAN REVIEW', 'accent', 'Inspect the proposed packages, dependencies and acceptance checks.'],
  ['ready', 'READY', 'accent', 'Approved plans waiting to start.'],
  ['attention', 'NEEDS ATTENTION', 'warn', 'Inspect blockers and decide how to continue each package.'],
  ['queue', 'NEEDS REVIEW', 'warn', 'Open plan chat or inspect each package before local integration.'],
  ['running', 'RUNNING', 'accent', 'Inspect progress and guide active specialists.'],
  ['paused', 'PAUSED', 'warn', 'Inspect interrupted work before resuming execution.'],
  ['final', 'FINAL REVIEW', 'warn', 'Review the complete implementation and choose how to deliver it.'],
  ['archived', 'ARCHIVED', 'muted', 'Browse past orchestration history.'],
]

export function sections(items: Item[], findings: import('./health.ts').Finding[] = []): Row[] {
  return groups.flatMap(([phase, label, tone, description]) => {
    const plans = items.filter(item => item.phase === phase)
    const children = phase === 'attention' ? items.flatMap(item => item.attention ?? []) :
      phase === 'queue' ? items.flatMap(item => item.reviews) : plans.flatMap(item => item.rows)
    if (phase === 'attention') for (const finding of findings) {
      children.push({ ...finding, id: 'project:' + finding.id, tone: 'warn' })
    }
    const titles = phase === 'queue' || phase === 'attention' ? children.filter(r => !r.level).map(r => r.label) : plans.map(p => p.title)
    const header: Row = {
      id: 'section:' + phase, label: label + ' · ' + titles.length, level: 0,
      tone: titles.length ? tone : 'muted', details: [description, '', ...titles],
    }
    return [header, ...children.map(row => ({ ...row, level: (row.level ?? 0) + 1 }))]
  })
}

export function scope(plan: ReturnType<typeof reviewPlan>): Row[] {
  const dependencies = (ids: string[]) => 'Dependencies · ' + (ids.join(', ') || 'None')
  const rows: Row[] = []
  for (const pkg of plan.packages) {
    rows.push({
      id: pkg.id, label: pkg.id + ' ' + pkg.title, level: 0, tone: 'accent',
      details: [pkg.title, dependencies(pkg.blockers), '', ...pkg.tasks.map(t => t.id + ' ' + t.title), '', pkg.context],
    })
    for (const task of pkg.tasks) {
      rows.push({
        id: task.id, label: task.id + ' ' + task.title, level: 1,
        details: [task.title, dependencies(task.blockers), '', 'Done when · ' + task.doneWhen],
      })
    }
  }
  return rows
}
