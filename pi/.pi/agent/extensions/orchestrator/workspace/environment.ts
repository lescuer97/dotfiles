import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { parse } from 'smol-toml'
import { clean, type Context } from '../host.ts'
import { git } from '../plans/binding.ts'

type Role = 'worker' | 'orchestrator'
type Confirm = (title: string, message: string) => Promise<boolean>
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const run = promisify(execFile)

function file(path: string) {
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error('Expected regular file: ' + path)
  return readFileSync(path)
}

function config(project: string) {
  const dir = join(project, '.pi')
  const path = join(dir, 'environment.toml')
  for (const item of [dir, path]) {
    const stat = lstatSync(item, { throwIfNoEntry: false })
    if (!stat) return ''
    if (stat.isSymbolicLink()) throw Error('Refusing linked environment configuration')
  }
  return file(path).toString('utf8')
}

function settings(raw: string, role: Role) {
  const doc = parse(raw)
  function table(value: unknown, keys?: string[]) {
    if (value === undefined) return {}
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (keys && Object.keys(value).some(k => !keys.includes(k)))) throw Error('Invalid environment table or unknown option')
    return value as Record<string, unknown>
  }
  function strings(value: unknown): string[] {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.some(x => typeof x !== 'string')) throw Error('Expected array of strings')
    return value
  }
  table(doc, ['environment', 'variables', 'setup', 'worker', 'orchestrator', 'cleanup', 'scheduler'])
  const slots = table(doc.scheduler, ['slots']).slots ?? 8
  if (typeof slots !== 'number' || !Number.isSafeInteger(slots) || slots < 1) throw Error('Expected positive integer scheduler slots')
  const env = table(doc.environment, ['copy', 'inherit', 'watch'])
  const copy = strings(env.copy)
  const watch = strings(env.watch)
  const inherit = strings(env.inherit)
  const variables = table(doc.variables)
  for (const key of [...inherit, ...Object.keys(variables)]) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.startsWith('PI_')) throw Error('Invalid or reserved variable: ' + key)
  }
  for (const path of [...copy, ...watch]) for (const name of path.split("/")) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(name) || ['.', '..', '.git'].includes(name.toLowerCase())) throw Error('Unsafe copy path or watch path')
  }
  const commands = (section: string) => strings(table(doc[section], ['commands']).commands)
  if (Object.values(variables).some(value => typeof value !== 'string')) throw Error('Expected string variables')
  return { slots, copy, watch, inherit, variables: variables as Record<string, string>, commands: [...commands('setup'), ...commands(role)] }
}

export function slotLimit(project: string, agentHome?: string): number {
  let slots = settings(config(realpathSync(project)), 'worker').slots
  if (!agentHome) return slots
  const path = join(agentHome, 'extensions', 'subagent', 'config.json')
  if (!existsSync(path)) return slots
  const limits = JSON.parse(readFileSync(path, 'utf8'))
  for (const limit of [limits.maxActiveAsyncRunsPerSession, limits.globalConcurrencyLimit]) {
    if (Number.isSafeInteger(limit) && limit > 0) slots = Math.min(slots, limit)
  }
  return slots
}

const template = `[scheduler]
slots = 8

[environment]
copy = []
inherit = []

[variables]
PORT = "\${PI_PORT}"

[setup]
commands = []

[orchestrator]
commands = []

[worker]
commands = []`

export async function configure(project: string, ui: Pick<Context['ui'], 'editor'>): Promise<void> {
  project = realpathSync(project)
  const before = config(project)
  const dir = join(project, '.pi')
  const path = join(dir, 'environment.toml')
  const after = await ui.editor('Project environment · .pi/environment.toml', clean(before || template))
  if (after === undefined || after === before) return
  if (after !== clean(after)) throw Error('Unexpected control characters in configuration')
  settings(after, 'worker')
  settings(after, 'orchestrator')
  if (config(project) !== before || realpathSync(project) !== project) throw Error('Project environment changed while editing')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (realpathSync(dir) !== dir) throw Error('Invalid project environment directory')
  const temp = join(dir, randomUUID() + '.tmp')
  writeFileSync(temp, after, { flag: 'wx', mode: 0o600 })
  try { renameSync(temp, path) }
  catch (error) { unlinkSync(temp); throw error }
}

// The OS checks availability, SQLite prevents reuse between Pi trees after release.
async function freePort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  server.close()
  if (!address || typeof address === 'string') throw Error('Cannot allocate port')
  return address.port
}

export class SetupRequired extends Error {
  readonly token: string
  constructor(digest: string) {
    super('Workspace setup requires approval')
    this.token = randomUUID() + ':' + digest
  }
}

function checkoutId(project: string, cwd: string, admin: string) {
  const stat = lstatSync(admin)
  return hash(JSON.stringify([project, cwd, admin, stat.ino, stat.birthtimeMs])).slice(0, 20)
}

function approvalDigest(id: string, role: Role, raw: string) {
  return hash(JSON.stringify([id, role, raw]))
}

export function setupPreview(project: string, cwd: string, token: string) {
  const raw = config(project)
  const id = checkoutId(project, cwd, git(cwd, 'rev-parse', '--absolute-git-dir'))
  if (approvalDigest(id, 'worker', raw) !== token.split(':')[1]) return
  return clean([cwd, 'Run setup or retry incomplete setup here. Trust this recipe for future project worktrees.',
    'Commands can use local shell permissions and copy files.', '', raw].join('\n'))
}

export async function setup(project: string, cwd: string, role: Role, confirm: Confirm, verifyOnly=false,
  decision?: 'background' | { token: string }): Promise<void> {
  project = realpathSync(project)
  cwd = realpathSync(cwd)
  const raw = config(project)
  const root = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'orchestrator')
  const path = join(root, 'environments.sqlite')
  const { copy, watch, inherit, variables, commands } = settings(raw, role)
  // Pool capacity is independent of worktree setup and may change between sessions.
  const provision = parse(raw)
  delete provision.scheduler
  const recipe = Object.keys(provision).length ? JSON.stringify(provision) : ''
  if (!recipe && !existsSync(path) && typeof decision !== 'object') return
  const common = (dir: string) => git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  if (project === cwd || common(project) !== common(cwd) || git(cwd, 'rev-parse', '--show-toplevel') !== cwd) {
    throw Error('Setup requires a separate linked worktree')
  }
  const admin = git(cwd, 'rev-parse', '--absolute-git-dir')
  const id = checkoutId(project, cwd, admin)
  const expected = approvalDigest(id, role, raw)
  if (typeof decision === 'object' && decision.token.split(':')[1] !== expected)
    throw Error('Configuration or checkout changed during approval')
  const digest = hash(project + '\0' + recipe)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS setups(id TEXT PRIMARY KEY, digest TEXT, role TEXT, port INTEGER UNIQUE, ready INTEGER)')
    db.exec('CREATE TABLE IF NOT EXISTS inputs(id TEXT PRIMARY KEY, digest TEXT)')
    const previous = db.prepare('SELECT * FROM setups WHERE id=?').get(id)
    if (!recipe && !previous) return
    const signature = () => hash(JSON.stringify(watch.map(name => {
      const path = join(cwd, name)
      return lstatSync(path, {throwIfNoEntry:false}) ? hash(file(path)) : null
    })))
    const changed = watch.length && db.prepare('SELECT digest FROM inputs WHERE id=?').get(id)?.digest !== signature()
    const sources = copy.map(name => {
      const data = file(join(project, name))
      if (git(cwd, 'check-ignore', '--', name) !== name) throw Error('Copy target must be Git ignored: ' + name)
      const dest = join(cwd, name)
      if (realpathSync(dirname(dest)) !== dirname(dest)) throw Error('Unsafe copy destination: ' + name)
      const present = !!lstatSync(dest, {throwIfNoEntry:false})
      if (present && !data.equals(file(dest))) throw Error('Copied file changed: ' + name)
      return { name, data, present }
    })
    if (previous) {
      if (previous.role !== role) throw Error('Environment role changed')
      if (previous.ready === 1 && previous.digest === digest && !changed && sources.every(s => s.present)) return
    }
    if (verifyOnly) throw Error('Wait for active attempts to finish before applying environment setup.')
    if (previous?.ready === 0) throw Error('Incomplete environment setup. Inspect the worktree before retrying.')
    const trusted = db.prepare('SELECT 1 FROM setups WHERE digest=? AND ready=1').get(digest)
    if (decision === 'background' && (previous?.ready === -1 || (recipe && !trusted))) throw new SetupRequired(expected)
    if (!decision && previous?.ready === -1 && !await confirm('Incomplete environment setup. Retry in place?', cwd + '\n' + raw))
      throw Error('Incomplete environment setup. Retry declined.')
    if (!decision && recipe && !trusted && !await confirm('Trust project setup for this and future worktrees?',
      (project + '\nRuns local shell commands and copies files. Trust applies until this configuration changes.\n' + raw)
        .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?'))) {
      throw Error('Environment setup declined')
    }
    const env: NodeJS.ProcessEnv = Object.create(null)
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', ...inherit]) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
      else if (inherit.includes(key)) throw Error('Missing environment variable: ' + key)
    }
    let port = previous ? Number(previous.port) : await freePort()
    const used = db.prepare('SELECT 1 FROM setups WHERE port=? AND id<>?')
    for (let retry = 0; retry < 10 && used.get(port, id); retry++) port = await freePort()
    if (used.get(port, id)) throw Error('Cannot allocate a unique worktree port')
    const builtins: Record<string, string> = { PI_WORKTREE_ID: id, PI_PORT: String(port), PI_WORKTREE_PATH: cwd }
    Object.assign(env, builtins)
    for (const [key, value] of Object.entries(variables)) {
      env[key] = value.replace(/\$\{([^}]+)\}/g, (_, name) => {
        if (!Object.hasOwn(builtins, name)) throw Error('Unknown variable: ' + name)
        return builtins[name]
      })
    }
    if (config(project) !== raw || realpathSync(cwd) !== cwd || git(cwd, 'rev-parse', '--absolute-git-dir') !== admin ||
        checkoutId(project, cwd, admin) !== id) {
      throw Error('Configuration or checkout changed during approval')
    }
    if (previous) {
      const updated = db.prepare('UPDATE setups SET digest=?, ready=0 WHERE id=? AND digest=? AND ready=?').run(digest,id,previous.digest,previous.ready)
      if (!updated.changes) throw Error('Environment changed during setup')
    } else db.prepare('INSERT INTO setups VALUES (?, ?, ?, ?, 0)').run(id, digest, role, port)
    // A surviving coordinator can release a failed claim. A process crash leaves
    // ready=0 because a setup command may still be running.
    let step = 'copying files'
    try {
      for (const { name, data, present } of sources) if (!present) writeFileSync(join(cwd, name), data, { mode: 0o600, flag: 'wx' })
      for (const [i, command] of commands.entries()) {
        step = 'command ' + (i + 1)
        await run('/bin/sh', ['-ec', command], { cwd, env, timeout: 300000, maxBuffer: 8 * 1024 * 1024 })
      }
      step = 'recording watched inputs'
      db.prepare('INSERT OR REPLACE INTO inputs VALUES (?, ?)').run(id, signature())
      db.prepare('UPDATE setups SET ready=1 WHERE id=?').run(id)
    } catch {
      db.prepare('UPDATE setups SET ready=-1 WHERE id=?').run(id)
      throw Error('Environment setup failed at ' + step + ' in ' + cwd)
    }
  } finally { db.close() }
}
