import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { ask, history } from './chat.ts'
import { chatSkills, selectedSkill } from './chat-skills.ts'
import { temporaryDirectory } from './test-fixture.ts'

test('only an explicitly selected registered skill reaches the restricted Pi session', async t => {
  const cwd = temporaryDirectory(t)
  const path = join(cwd, 'SKILL.md')
  writeFileSync(path, '---\nname: example\n---\nLook for the root cause.')
  const command = { source: 'skill', name: 'skill:example', sourceInfo: { path } }
  const skills = chatSkills({ getCommands: () => [command, command, { ...command, name: 'skill:wrong', source: 'extension' }] })
  assert.equal(skills.length, 1)
  assert.equal(selectedSkill('Quote /skill:example', skills), undefined)
  for (const name of ['wrong', '../SKILL.md', 'missing', '']) {
    await assert.rejects(ask(cwd, cwd, {}, '/skill:' + name, undefined, undefined, skills), /Unknown Pi skill/)
  }
  assert.deepEqual(history(cwd), [])
  const previous = process.env.PATH
  t.after(() => { process.env.PATH = previous })
  process.env.PATH = cwd + ':' + previous
  writeFileSync(join(cwd, 'pi'), '#!/bin/sh\necho "$@" > args\ncat > input\necho Done\n', { mode: 0o700 })
  const message = '/skill:example Diagnose WP1'
  await ask(cwd, cwd, { paused: true }, message, undefined, undefined, skills)
  assert.match(readFileSync(join(cwd, 'args'), 'utf8'), /--no-tools --no-mcp --no-extensions --no-skills/)
  const payload = JSON.parse(readFileSync(join(cwd, 'input'), 'utf8'))
  assert.equal(payload.skill.instructions, 'Look for the root cause.')
  assert.equal(payload.message, message)
  assert.deepEqual(history(cwd), ['You · ' + message, 'Orchestrator · Done'])
  await ask(cwd, cwd, {}, 'Next', undefined, undefined, skills)
  assert.equal(JSON.parse(readFileSync(join(cwd, 'input'), 'utf8')).skill, undefined)
})
