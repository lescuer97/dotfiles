import { constants, lstat, mkdir, open, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { simpleGit } from "simple-git"
import { z } from "zod"
import { planningLogger as logger } from "../shared/log.ts"

const log = logger.debug

export type StageRef = {
  id: string
  worktree_path?: string
  branch?: string
  base_commit?: string
  tasks?: readonly { commits: readonly string[] }[]
}

async function git(directory: string, ...args: string[]) {
  return (await simpleGit(directory).raw(args)).replace(/\n$/, "")
}

export async function checkout(directory: string) {
  const root = await realpath(await git(directory, "rev-parse", "--show-toplevel"))
  const ref = await git(root, "symbolic-ref", "-q", "HEAD")
  if (!ref.startsWith("refs/heads/")) throw new Error("Expected a checked-out local branch")
  return { root, branch: ref.slice("refs/heads/".length) }
}

async function gitDirectory(root: string): Promise<string> {
  return realpath(await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"))
}

function stageLocation(root: string, stage: StageRef) {
  let id: string
  try {
    id = z.uuidv4().parse(stage.id).toLowerCase()
  } catch (error) {
    log("git.location.rejected", { reason: "invalid_id" })
    throw error
  }
  const name = `${basename(root)}-stage-${id}`
  const xdg = process.env.XDG_DATA_HOME
  const data = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share")
  const worktree_path = join(data, "opencode", ".worktrees", name)
  if (stage.worktree_path !== undefined && stage.worktree_path !== worktree_path) {
    log("git.location.rejected", { reason: "path_mismatch" })
    throw new Error("Invalid stage path")
  }
  log("git.location.ok")
  return { worktree_path, branch: `stage/${id}` }
}

export async function approvalPaths(directory: string, stage?: StageRef): Promise<string[]> {
  const root = await realpath(directory)
  const paths = [
    root,
    join(root, ".opencode-plans"),
    await git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"),
    await gitDirectory(root),
  ]
  if (stage) paths.push(stageLocation(root, stage).worktree_path)
  return paths
}

async function checkoutHead(
  path: string,
  expected: string,
  role: "target" | "stage",
  clean = true,
) {
  const { root, branch } = await checkout(path)
  if (root !== path || branch !== expected) {
    log("git.checkout.rejected", { role, reason: "checkout_mismatch" })
    throw new Error(`Expected ${expected} checked out at ${path}`)
  }
  if (
    clean &&
    (await git(root, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"))
  ) {
    log("git.checkout.rejected", { role, reason: "dirty" })
    throw new Error(`Expected a clean worktree at ${path}`)
  }
  return git(root, "rev-parse", "--verify", "HEAD")
}

async function requireCanonical(path: string) {
  if ((await realpath(path)) !== path) {
    log("git.location.rejected", { reason: "redirected" })
    throw new Error(`Redirected stage path: ${path}`)
  }
}

async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  await requireCanonical(path)
}

export async function createStage(directory: string, targetBranch: string, stageId: string) {
  const root = await realpath(directory)
  const { worktree_path, branch } = stageLocation(root, { id: stageId })
  const base_commit = await checkoutHead(root, targetBranch, "target")
  await ensureDirectory(dirname(worktree_path))
  const existing = await lstat(worktree_path).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  if (existing) {
    log("git.create.rejected", { reason: "occupied" })
    throw new Error(`Stage path already exists: ${worktree_path}`)
  }
  await git(root, "worktree", "add", "-b", branch, "--", worktree_path, base_commit)
  log("git.create.ok")
  return { worktree_path, branch, base_commit }
}

export async function taskHead(directory: string, stage: StageRef): Promise<string> {
  const root = await realpath(directory)
  const head = await registeredHead(root, stage, true)
  await verifyHistory(root, stage, head)
  return head
}

async function registeredHead(root: string, stage: StageRef, clean: boolean) {
  const { worktree_path, branch } = stageLocation(root, stage)
  if (stage.worktree_path !== worktree_path || stage.branch !== branch) {
    log("git.head.rejected", { reason: "metadata_mismatch" })
    throw new Error("Invalid stage path or branch")
  }
  const records = await git(root, "worktree", "list", "--porcelain", "-z")
  const registered = records
    .split("\0\0")
    .some(
      (record) =>
        record.startsWith(`worktree ${worktree_path}\0`) &&
        record.split("\0").includes(`branch refs/heads/${branch}`),
    )
  if (!registered) {
    log("git.head.rejected", { reason: "unregistered" })
    throw new Error("Stage is not a registered worktree on the expected branch")
  }
  await requireCanonical(worktree_path)
  // A stale registration can outlive a directory replaced by another repository.
  if ((await gitDirectory(root)) !== (await gitDirectory(worktree_path))) {
    log("git.head.rejected", { reason: "repository_mismatch" })
    throw new Error("Stage belongs to a different repository")
  }
  return checkoutHead(worktree_path, branch, "stage", clean)
}

async function verifyHistory(root: string, stage: StageRef, head: string) {
  const required = new Set<string>()
  if (stage.base_commit !== undefined) required.add(stage.base_commit)
  for (const { commits } of stage.tasks ?? []) {
    if (commits.length) required.add(commits[commits.length - 1])
  }
  required.delete(head)
  for (const hash of required) checkHash(hash, head)
  // HEAD alone must cover the history of every recorded tip.
  if (
    required.size &&
    (await git(root, "merge-base", "--independent", head, ...required)) !== head
  ) {
    log("git.head.rejected", { reason: "missing_history" })
    throw new Error("Stage HEAD no longer contains the stage base or a recorded task tip")
  }
  log("git.head.ok")
}

// Read the old OID from the same update: adjacent reflog entries can have gaps.
async function integrationBase(root: string, ref: string, head: string) {
  if ((await git(root, "rev-parse", "--show-ref-format")) !== "files") return null
  await git(root, "show-ref", "--verify", "--quiet", ref)
  const path = join(await gitDirectory(root), "logs", ref)
  await requireCanonical(path)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile()) return null
    const log = await file.readFile("utf8")
    if (!log.endsWith("\n")) return null
    const matches = log.split("\n").filter((line) => line.endsWith(`\tmerge ${head}: Fast-forward`))
    if (matches.length !== 1) return null
    const record = /^([a-f0-9]+) ([a-f0-9]+) [^<>\t]+ <[^<>\t]*> \d+ [+-]\d{4}\t[^\t]+$/
    const [, old, next] = record.exec(matches[0]) ?? []
    if (next !== head || old === head) return null
    return old
  } finally {
    await file.close()
  }
}

export async function stageReview(
  root: string,
  targetBranch: string,
  stage: StageRef & { status: string; integration_base?: string; merge_commit?: string },
) {
  if (!stage.worktree_path || !stage.base_commit || stage.status === "NOT_STARTED") return null
  const ref = `refs/heads/${targetBranch}`
  if (targetBranch === stage.branch) return null
  await git(root, "check-ref-format", ref)
  const current = await registeredHead(root, stage, false)
  let head = current
  let base
  if (stage.status === "MERGED") {
    if (!stage.merge_commit) return null
    head = stage.merge_commit
    await requireAncestor(root, head, current, "Stage no longer contains integrated HEAD")
    base = stage.integration_base ?? (await integrationBase(root, ref, head).catch(() => null))
    if (!base) return null
    await requireAncestor(root, base, head, "Invalid integration range")
  } else {
    if (stage.merge_commit !== undefined || stage.integration_base !== undefined) return null
    const target = await git(root, "show-ref", "--verify", "--hash", ref)
    base = await git(root, "merge-base", "--all", target, current)
    checkHash(base, current)
  }
  await verifyHistory(root, stage, head)
  await requireAncestor(root, stage.base_commit, base, "Target history changed")
  return stage.status === "MERGED"
    ? { root: stage.worktree_path, base, head }
    : { root: stage.worktree_path, base }
}

function checkHash(hash: string, head: string) {
  if (typeof hash !== "string" || hash.length !== head.length || !/^[a-f0-9]+$/.test(hash)) {
    log("git.history.rejected", { reason: "invalid_hash" })
    throw new Error("Expected a full commit hash")
  }
}

async function requireAncestor(root: string, base: string, head: string, message: string) {
  checkHash(base, head)
  const common = await git(root, "merge-base", base, head).catch(() => undefined)
  if (common !== base) {
    log("git.history.rejected", { reason: "ancestry_unverified" })
    throw new Error(message)
  }
}

export async function taskCommits(root: string, stage: StageRef, base: string): Promise<string[]> {
  const head = await taskHead(root, stage)
  await requireAncestor(root, base, head, "Task base is not an ancestor of stage HEAD")
  const commits = await git(root, "rev-list", "--reverse", "--date-order", `${base}..${head}`)
  return commits ? commits.split("\n") : []
}

export async function integrateStage(
  directory: string,
  targetBranch: string,
  stage: StageRef,
  verifiedHead: string,
) {
  const root = await realpath(directory)
  const target = await checkoutHead(root, targetBranch, "target")
  const head = await taskHead(root, stage)
  if (head !== verifiedHead) {
    log("git.integrate.rejected", { reason: "stale_head" })
    throw new Error("Stage HEAD changed; reverify before integration")
  }
  await requireAncestor(
    root,
    target,
    head,
    `Cannot fast-forward. Main agent must merge ${targetBranch} into ${stage.branch}, then reverify the stage.`,
  )
  if ((await checkoutHead(root, targetBranch, "target")) !== target)
    throw new Error("Target HEAD changed before integration")
  await git(root, "merge", "--ff-only", "--no-squash", "--no-overwrite-ignore", head)
  const result = await checkoutHead(root, targetBranch, "target")
  if (result !== head) {
    log("git.integrate.failed", { reason: "result_mismatch" })
    throw new Error("Target HEAD does not match verified stage HEAD")
  }
  log("git.integrate.ok")
  return { merge_commit: result, integration_base: target }
}
