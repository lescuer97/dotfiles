import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, renameSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Component, TUI, TuiMouseEvent } from '@earendil-works/pi-tui'
import { git } from './binding.ts'
import type { Context } from './host.ts'
import { show } from './panel.ts'
import { Pool } from './pool.ts'
import { projectAt, projectFrom } from './project.ts'
import { background } from './refresh.ts'

test('manual refresh leaves click and keyboard navigation live during a blocked Git read', async t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pi-refresh-')))
  const cwd = join(temp, 'project')
  const original = process.env.PATH
  git(temp, 'init', '-q', cwd)
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base', '--allow-empty')
  const project = projectFrom({...projectAt(cwd).paths, directory:join(temp, 'runs')})
  const folder = join(cwd, '.scratch', 'demo')
  mkdirSync(folder, {recursive:true})
  const reader = background(project, new Pool())
  const busy = join(temp, 'busy')
  const release = join(temp, 'release')
  t.after(async () => {
    process.env.PATH = original
    writeFileSync(release, '')
    await reader.close()
    rmSync(temp, {recursive:true, force:true})
  })
  writeFileSync(join(temp, 'git'), `#!/bin/sh
touch "${busy}"
for i in 1 2 3 4 5 6 7 8 9 10; do
  test -f "${release}" && break
  sleep .1
done
PATH="${original}" exec git "$@"
`, {mode:0o700})
  process.env.PATH = temp + ':' + original
  const before = await reader.version()
  process.env.PATH = original
  writeFileSync(join(folder, 'README.md'), '# New plan\n## WP1 — Search\n- [ ] T1 — Find records\n  - Done when: visible\n')
  assert.notEqual(await reader.version(), before)
  let view!: Component
  let finished = false
  const tui = { terminal:{rows:30}, requestRender() {} } as unknown as TUI
  const ctx = { ui: {
    custom<T>(factory: (t: TUI, theme: unknown, keys: unknown, done: (value:T) => void) => Component) {
      return new Promise<T>(resolve => { view = factory(tui, {}, {}, resolve) })
    },
  } } as unknown as Context
  const rows = [
    {id:'refresh', label:'Refresh', action:'refresh', details:['refresh details']},
    {id:'other', label:'Other', details:['other details']},
  ]
  const page = show(ctx, rows, {}, undefined, async () => {
    const next = await reader.scan(new Map(), new Map(), new Map())
    finished = true
    return [...rows, ...next.rows]
  })
  const render = () => view.render(115).join('\n')
  render()
  view.handleInput!('\r')
  for (let i=0; i<200 && !existsSync(busy); i++) await delay(10)
  assert.ok(existsSync(busy))
  assert.match(render(), /Refreshing…/)
  view.handleInput!('j')
  assert.match(render(), /other details/)
  view.handleInput!('k')
  assert.match(render(), /refresh details/)
  view.handleMouse!({type:'click',button:'left',x:8,y:2} as TuiMouseEvent)
  assert.match(render(), /other details/)
  assert.equal(finished, false)
  writeFileSync(release, '')
  await reader.version()
  assert.match(render(), /Find records/)
  assert.doesNotMatch(render(), /Refreshing…/)
  assert.match(render(), /other details/)
  view.handleInput!('\x1b')
  await page

  const path = join(cwd, 'external.md')
  const source = { cwd, path }
  writeFileSync(path, '# Outside scratch')
  const scan = () => reader.scan(new Map(), new Map(), new Map())
  project.save(source)
  const initial = await scan()
  assert.equal(await reader.version(), initial.version)
  renameSync(path, path + '.bak')
  assert.notEqual(await reader.version(), initial.version)
  const missing = await scan()
  assert.ok(missing.rows.some(row => row.label.includes('Missing plan')))
  renameSync(path + '.bak', path)
  assert.notEqual(await reader.version(), missing.version)
  assert.ok((await scan()).rows.some(row => row.label.includes('Outside scratch')))
})
