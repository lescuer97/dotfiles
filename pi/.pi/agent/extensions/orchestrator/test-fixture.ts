import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { setImmediate } from 'node:timers/promises'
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

export async function socketRequest(path: string, frame: string | Buffer, tail?: Buffer) {
  const client = connect(path)
  client.setTimeout(3000, () => client.destroy(Error('No command reply')))
  client.write(frame)
  if (tail) {
    await setImmediate()
    client.end(tail)
  }
  let reply = ''
  for await (const chunk of client.setEncoding('utf8')) reply += chunk
  assert.match(reply, /^[^\n]+\n$/)
  return JSON.parse(reply)
}
