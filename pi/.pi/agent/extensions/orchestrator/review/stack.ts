import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Create unreachable commits from reviewed object IDs. Publishing a ref is a
// separate operation after the caller revalidates the integration base.
export function commitStack(cwd: string, head: string, tree: string, groups: { title: string; paths: string[] }[]): string[] {
  const temp = mkdtempSync(join(tmpdir(), 'pi-stack-'))
  const env = { ...process.env, GIT_INDEX_FILE: join(temp, 'index') }
  function git(args: string[], input?: string) {
    return execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.splitIndex=false', ...args],
      { cwd, env, input, encoding: 'utf8', stdio: 'pipe', maxBuffer: 16 * 1024 * 1024 }).trimEnd()
  }
  try {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (!oid.test(head) || !oid.test(tree) || git(['cat-file', '-t', head]) !== 'commit' || git(['cat-file', '-t', tree]) !== 'tree') {
      throw Error('Expected exact reviewed commit and tree IDs')
    }
    const diff = ['diff-tree', '--no-commit-id', '-r', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none']
    const raw = git([...diff, '--raw', '--no-abbrev', head, tree, '--']).split('\0')
    const edits = new Map<string, string>()
    for (let i = 0; i < raw.length - 1; i += 2) {
      const [, mode, , id] = raw[i].split(' ')
      const path = raw[i + 1]
      if (!path || path.includes('\ufffd') || !oid.test(id) || edits.has(path)) throw Error('Unsupported reviewed path')
      edits.set(path, mode + ' ' + id + '\t' + path + '\0')
    }
    const paths = groups.flatMap(group => group.paths)
    if (!groups.length || groups.some(g => !g.title.trim() || /[\0\r\n]/.test(g.title) || !g.paths.length) ||
        paths.length !== edits.size || new Set(paths).size !== paths.length || paths.some(path => !edits.has(path))) {
      throw Error('Commit groups must cover every reviewed path exactly once')
    }
    git(['read-tree', head])
    let parent = head
    const commits: string[] = []
    for (const group of groups) {
      // Deletions precede additions for a file becoming a directory or vice versa.
      const records = group.paths.map(path => edits.get(path)!).sort()
      git(['update-index', '-z', '--index-info'], records.join(''))
      const next = git(['write-tree'])
      const changed = git([...diff, '--name-only', parent, next, '--']).split('\0').filter(Boolean).sort()
      if (JSON.stringify(changed) !== JSON.stringify([...group.paths].sort())) throw Error('Commit exceeds reviewed group scope')
      parent = git(['commit-tree', next, '-p', parent, '-m', group.title])
      commits.push(parent)
    }
    if (git(['rev-parse', parent + '^{tree}']) !== tree) throw Error('Final commit differs from reviewed tree')
    return commits
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
