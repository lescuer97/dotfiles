import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export type GitHubAccess = { repo: string; url: string; base: 'master' | 'main' }
type Read = (program: string, ...args: string[]) => Promise<string>
const execute = promisify(execFile)
const cache = new Map<string, { expires: number; result: Promise<GitHubAccess | undefined> }>()

function repository(url: string) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+\/[a-z0-9_.-]+?)\/?$/i.exec(url)
  const repo = match?.[1].replace(/\.git$/i, '')
  if (repo && !/\/\.{0,2}$/.test(repo)) return repo
}

const query = `query($owner:String!, $name:String!) {
  repository(owner:$owner, name:$name) {
    nameWithOwner isArchived isDisabled viewerPermission
    master: ref(qualifiedName:"refs/heads/master") { name }
    main: ref(qualifiedName:"refs/heads/main") { name }
  }
}`

export async function publishingDestination(read: Read) {
  const remotes = (await read('git', 'remote')).trim().split('\n')
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined
  if (!remote || remote.startsWith('-')) return
  const [fetch, url] = await Promise.all([
    read('git', 'remote', 'get-url', '--all', remote),
    read('git', 'remote', 'get-url', '--push', '--all', remote),
  ])
  const repo = repository(url)
  if (!repo || repo.toLowerCase() !== repository(fetch)?.toLowerCase()) return
  return { repo, url }
}

// A successful authenticated query also checks the actual account's repository access.
export async function probeGitHub(read: Read): Promise<GitHubAccess | undefined> {
  const destination = await publishingDestination(read)
  if (!destination) return
  const { repo, url } = destination
  const [owner, name] = repo.split('/')
  const response = JSON.parse(await read('gh', 'api', '--hostname', 'github.com', 'graphql',
    '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'name=' + name))
  const project = response.data?.repository
  if (response.errors || project?.nameWithOwner?.toLowerCase() !== repo.toLowerCase() ||
      project.isArchived || project.isDisabled || !['ADMIN', 'MAINTAIN', 'WRITE'].includes(project.viewerPermission)) return
  const base = project.master?.name === 'master' ? 'master' : project.main?.name === 'main' ? 'main' : undefined
  if (base) return { repo: project.nameWithOwner, url, base }
}

export function githubCommands(cwd: string, timeout: number): Read {
  return async (program, ...args) => {
    const { stdout } = await execute(program, args, {
      cwd, timeout, env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
    })
    return stdout.replace(/\n$/, '')
  }
}

export function githubAccess(cwd: string, fresh = false) {
  const previous = cache.get(cwd)
  if (!fresh && previous && previous.expires > Date.now()) return previous.result
  const read = githubCommands(cwd, 5000)
  const result = probeGitHub(read).then(async access => {
    if (!access) return
    const ref = 'refs/heads/' + access.base
    const tip = await read('git', 'ls-remote', '--exit-code', '--heads', access.url, ref)
    if (tip.endsWith('\t' + ref)) return access
  }).catch(() => undefined)
  cache.set(cwd, { expires: Date.now() + 30000, result })
  return result
}
