import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { git } from './binding.ts'

export function temporaryDirectory(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

export function testCheckout(t: TestContext) {
  const temp = temporaryDirectory(t)
  const cwd = join(temp, 'project')
  git(temp, 'clone', '-q', '--shared', '--no-checkout', '--', git(process.cwd(), 'rev-parse', '--show-toplevel'), cwd)
  return { temp, cwd }
}
