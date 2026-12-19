import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsePlan } from '../plans/plan.ts'

const plan = `# Example
## WP1 — Save searches
- [x] T1 — Save a search
  - Done when: It persists
## WP2 — Delete searches
- [ ] T2 — Delete a search
  - Blocked by: T1
  - Done when: It disappears
## WP3 — Preferences
- [ ] T3 — Save preferences
  - Done when: They persist`

test('derives parallel packages and treats checked tasks as specifications', () => {
  const packages = parsePlan(plan)
  assert.deepEqual(packages.map(p => p.blockers), [[], ['WP1'], []])
  assert.equal(packages[0].tasks[0].doneWhen, 'It persists')
})

for (const [label, invalid, expected] of [
  ['duplicate task', plan.replace('T3', 'T1'), /Duplicate T1/],
  ['duplicate package', plan.replace('WP3', 'WP1'), /Duplicate WP1/],
  ['missing check', plan.replace('- Done when: It persists', ''), /Missing acceptance/],
  ['unknown dependency', plan.replace('by: T1', 'by: T99'), /Unknown blocker/],
  ['malformed dependency', plan.replace('by: T1', 'by: 1'), /syntax/],
  ['task cycle', plan.replace('by: T1', 'by: T2'), /cycle blocks T2/],
  ['package cycle without task cycle', plan.replace('## WP2', '- [ ] T4 — Sync\n  - Blocked by: T2\n  - Done when: Synced\n## WP2'), /cycle blocks WP/],
] as const) {
  test(label, () => assert.throws(() => parsePlan(invalid), expected))
}

test('nested work packages retain milestone context, gates and cross-milestone dependencies', () => {
  const nested = plan.replace('## WP1', '## Milestone 1 — Local\n### WP1')
    .replace('## WP2', '**Gate:** Confirm offline parity.\n\n## Milestone 2 — Cloud\n### WP2')
    .replace('## WP3', '### WP3')
  const [first, second, third] = parsePlan(nested)
  assert.match(first.context, /Milestone 1/)
  assert.doesNotMatch(first.context, /Milestone 2/)
  for (const pkg of [second, third]) {
    assert.match(pkg.context, /Milestone 2/)
    assert.doesNotMatch(pkg.context, /Milestone 1/)
  }
  for (const pkg of [first, second, third]) assert.match(pkg.context, /Confirm offline parity/)
  assert.deepEqual(second.blockers, ['WP1'])
  assert.deepEqual(third.blockers, [])
  assert.throws(() => parsePlan(nested.replace('### WP2', '### WP1')), /Duplicate WP1/)
  assert.throws(() => parsePlan(nested.replace('**Gate:**', '**Gate**')), /Unexpected plan syntax/)
  assert.throws(() => parsePlan(nested.replace('  - Done when: It persists', '')), /Unexpected plan syntax|Missing acceptance/)
})

test('the to-plan README example parses with its cross-package dependency', () => {
  const skill = readFileSync(new URL('../../../../../../agents/.agents/skills/to-plan/SKILL.md', import.meta.url), 'utf8')
  const example = skill.split('```markdown\n')[1].split('```')[0]
  assert.deepEqual(parsePlan(example).map(p => p.blockers), [[], ['WP1']])
})
