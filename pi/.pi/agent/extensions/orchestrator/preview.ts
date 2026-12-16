import { resolve } from 'node:path'
import { baseOf, git, reviewPlan } from './binding.ts'

try {
  const path = process.argv[2]
  if (!path) throw Error('Usage: node preview.ts <plan README.md> [integration-branch]')
  const cwd = git(process.cwd(), 'rev-parse', '--show-toplevel')
  const plan = reviewPlan({ cwd, path: resolve(path), integrationBranch: process.argv[3] })
  const base = baseOf(plan)
  console.log(`Checkout: ${plan.cwd}\nPlan: ${plan.path}\nFingerprint: ${plan.fingerprint}\nIntegration base: ${plan.target} (${base})`)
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
