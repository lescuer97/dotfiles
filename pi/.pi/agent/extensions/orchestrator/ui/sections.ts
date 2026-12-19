import type { reviewPlan } from '../plans/binding.ts'
import type { Row } from './board.ts'

type Item = {
  key: string
  title: string
  phase: 'review' | 'ready' | 'running' | 'paused' | 'final' | 'archived'
  rows: Row[]
  reviews: Row[]
  attention?: Row[]
}

const groups: [Item['phase'] | 'queue', string, Row['tone'], string][] = [
  ['review', 'PLAN REVIEW', 'accent', 'Inspect the proposed packages, dependencies and acceptance checks.'],
  ['ready', 'READY', 'accent', 'Approved plans waiting to start.'],
  ['queue', 'NEEDS REVIEW', 'warn', 'Open plan chat or inspect each package before local integration.'],
  ['running', 'RUNNING', 'accent', 'Inspect progress and guide active specialists.'],
  ['paused', 'PAUSED', 'warn', 'Inspect interrupted work before resuming execution.'],
  ['final', 'FINAL REVIEW', 'warn', 'Review the complete implementation and choose how to deliver it.'],
  ['archived', 'ARCHIVED', 'muted', 'Browse past orchestration history.'],
]

function planRows({ key, title, rows, attention }: Item): Row[] {
  if (!attention || !rows.length) return rows
  const [header, ...rest] = rows
  const group: Row = {
    id: key + ':attention', label: 'NEEDS ATTENTION · ' + attention.length, level: 1,
    tone: attention.length ? 'warn' : 'muted',
    details: [title, '', ...(attention.length ? attention.map(row => row.label) : ['No outstanding findings.'])],
  }
  return [header, group, ...attention.map(row => ({ ...row, level: 2 })), ...rest]
}

export function sections(items: Item[], findings: import('../coordinator/health.ts').Finding[] = []): Row[] {
  const rows: Row[] = []
  if (findings.length) {
    rows.push({ id: 'section:project-health', label: 'PROJECT HEALTH · ' + findings.length,
      tone: 'warn', details: findings.map(f => f.label) })
    for (const { id, label, details } of findings)
      rows.push({ id: 'project:' + id, label, details, level: 1, tone: 'warn' })
  }
  for (const [phase, label, tone, description] of groups) {
    const plans = items.filter(item => item.phase === phase)
    const children = phase === 'queue' ? items.flatMap(item => item.reviews) : plans.flatMap(planRows)
    const titles = phase === 'queue' ? children.filter(r => !r.level).map(r => r.label) : plans.map(p => p.title)
    const header: Row = {
      id: 'section:' + phase, label: label + ' · ' + titles.length, level: 0,
      tone: titles.length ? tone : 'muted', details: [description, '', ...titles],
    }
    rows.push(header, ...children.map(row => ({ ...row, level: (row.level ?? 0) + 1 })))
  }
  return rows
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
