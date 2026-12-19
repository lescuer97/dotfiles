import { resolve } from 'node:path'
import { git, reviewPlan } from './plans/binding.ts'

try {
  const path = process.argv[2]
  if (!path || process.argv.length !== 3) throw Error('Usage: node preview.ts <plan README.md>')
  const cwd = git(process.cwd(), 'rev-parse', '--show-toplevel')
  const plan = reviewPlan({ cwd, path: resolve(path) })
  console.log(`Checkout: ${plan.cwd}\nPlan: ${plan.path}\nFingerprint: ${plan.fingerprint}\nIntegration base: ${plan.target} (${plan.head})`)
  for (const pkg of plan.packages) {
    const status = pkg.blockers.length ? `after integration of ${pkg.blockers.join(', ')}` : 'can start'
    console.log(`${pkg.id} — ${pkg.title} (${status})`)
    for (const task of pkg.tasks) {
      console.log(`  ${task.id} — ${task.title}`)
      if (task.blockers.length) console.log(`    Blocked by: ${task.blockers.join(', ')}`)
      console.log(`    Done when: ${task.doneWhen}`)
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
