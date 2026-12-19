import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { temporaryDirectory } from './test-fixture.ts'
import { join } from 'node:path'
import { git } from '../plans/binding.ts'
import { allowedExpansion } from '../review/review.ts'

test('expansion is limited to five exact tracked source files without links or sensitive paths', t => {
  const cwd = temporaryDirectory(t)
  git(cwd,'init','-q')
  mkdirSync(join(cwd,'src'))
  const files = Array.from({length:6}, (_, i) => 'src/helper' + i + '.ts')
  for (const path of [...files,'src/secrets.ts','src/config.ts','src/.env','src/settings.json'])
    writeFileSync(join(cwd,path),'fixture')
  symlinkSync('helper0.ts',join(cwd,'src/link.ts'))
  git(cwd,'add','-f','src')
  git(cwd,'-c','user.name=Test','-c','user.email=test@example.com','commit','-m','fixture')
  const tree = {cwd,base:'HEAD',branch:'fixture',gitDir:join(cwd,'.git'),packageId:'WP1'}
  assert.ok(allowedExpansion(tree,[],files.slice(0,5)))
  writeFileSync(join(cwd,'src/new.ts'),'untracked')
  for (const extra of [files,[files[0],files[0]],['src/new.ts'],['src/link.ts'],['src/../src/helper0.ts'],
    ['src/secrets.ts'],['src/config.ts'],['src/.env'],['src/settings.json'],['src/*.ts']])
    assert.equal(allowedExpansion(tree,[],extra), false, extra.join(','))
})
