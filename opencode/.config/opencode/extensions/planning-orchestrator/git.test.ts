import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type TestContext, test } from "node:test"
import {
  approvalPaths,
  checkout,
  createStage,
  integrateStage,
  taskCommits,
  taskHead,
} from "./git.ts"

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
}

async function commit(path: string, name: string) {
  await writeFile(join(path, name), name)
  git(path, "add", "--", name)
  git(path, "commit", "-qm", name)
  return git(path, "rev-parse", "HEAD")
}

async function repository(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "planning git ")))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const home = process.env.HOME
  const xdg = process.env.XDG_DATA_HOME
  process.env.HOME = dir
  delete process.env.XDG_DATA_HOME
  t.after(() => {
    if (home === undefined) delete process.env.HOME
    else process.env.HOME = home
    if (xdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = xdg
  })
  const root = join(dir, "repo")
  git(dir, "init", "-q", "-b", "main", root)
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  git(root, "config", "commit.gpgsign", "false")
  const base = await commit(root, "base")
  const id = randomUUID()
  return { dir, root, base, id }
}

async function fixture(t: TestContext) {
  const { dir, root, base, id } = await repository(t)
  const stage = { id, ...(await createStage(root, "main", id)) }
  assert.equal(
    stage.worktree_path,
    join(dir, ".local/share/opencode/.worktrees", `repo-stage-${id}`),
  )
  return { root, base, stage, path: stage.worktree_path }
}

test("approval paths add only the validated worktree for a stage", async (t) => {
  const { root, stage, path } = await fixture(t)
  const paths = [
    root,
    join(root, ".opencode-plans"),
    join(root, ".git", "info", "exclude"),
    join(root, ".git"),
  ]
  assert.deepEqual(await approvalPaths(root), paths)
  assert.deepEqual(await approvalPaths(root, stage), [...paths, path])
  await assert.rejects(approvalPaths(root, { ...stage, worktree_path: `${path}-other` }), /Invalid/)
})

test("legacy approval and validation accept only the recorded sibling", async (t) => {
  const { dir, root, base, id } = await repository(t)
  const worktree_path = join(dir, `repo-stage-${id}`)
  const branch = `stage/${id}`
  git(root, "worktree", "add", "-q", "-b", branch, worktree_path)
  const stage = { id, branch, worktree_path, base_commit: base }
  assert.ok((await approvalPaths(root, stage)).includes(worktree_path))
  assert.equal(await taskHead(root, stage), base)
  const forged = { ...stage, worktree_path: `${worktree_path}-other` }
  await assert.rejects(approvalPaths(root, forged), /Invalid/)
  await assert.rejects(taskHead(root, forged), /Invalid/)
  await assert.rejects(approvalPaths(root, { id, worktree_path }), /Invalid/)
})

test("dirty checkouts and redirected storage cannot create worktrees", async (t) => {
  const { dir, root, id } = await repository(t)
  process.env.XDG_DATA_HOME = "relative"
  const data = join(dir, ".local/share/opencode")
  await writeFile(join(root, "dirty"), "")
  await assert.rejects(createStage(root, "main", id), /clean/)
  await assert.rejects(lstat(data), { code: "ENOENT" })
  await commit(root, "dirty")
  await mkdir(data, { recursive: true })
  await symlink(dir, join(data, ".worktrees"))
  await assert.rejects(createStage(root, "main", id), /Redirected/)
  await assert.rejects(lstat(join(dir, `repo-stage-${id}`)), { code: "ENOENT" })
})

test("lists task commits oldest first and fast-forwards only the verified head", async (t) => {
  const { root, base, stage, path } = await fixture(t)
  assert.equal(base, stage.base_commit)
  await mkdir(join(path, "nested"))
  assert.deepEqual(await checkout(join(path, "nested")), { root: path, branch: stage.branch })
  assert.deepEqual(await taskCommits(root, stage, base), [])
  const first = await commit(path, "one")
  const head = await commit(path, "two")
  assert.deepEqual(await taskCommits(root, stage, base), [first, head])
  await assert.rejects(integrateStage(root, "main", stage, first), /reverify/)
  assert.equal(git(root, "rev-parse", "HEAD"), base)
  assert.equal(await integrateStage(root, "main", stage, head), head)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("a verified rewind cannot drop a recorded task tip or stage base", async (t) => {
  const { root, stage, path, base } = await fixture(t)
  const first = await commit(path, "one")
  const tip = await commit(path, "two")
  const recorded = { ...stage, tasks: [{ commits: [first, tip] }, { commits: [] }] }
  assert.equal(await taskHead(root, recorded), tip)
  git(path, "reset", "--keep", first)
  const verifiedHead = git(path, "rev-parse", "HEAD")
  assert.equal(verifiedHead, first)
  await assert.rejects(integrateStage(root, "main", recorded, verifiedHead), /recorded task tip/)
  assert.equal(git(root, "rev-parse", "HEAD"), base)
  await assert.rejects(taskHead(root, { ...stage, base_commit: tip }), /stage base/)
  await assert.rejects(
    taskHead(root, { ...stage, tasks: [{ commits: ["--all"] }] }),
    /full commit hash/,
  )
})

test("divergence requires intervention without changing either tip", async (t) => {
  const { root, stage, path } = await fixture(t)
  const head = await commit(path, "stage")
  const target = await commit(root, "target")
  await assert.rejects(taskCommits(root, stage, target), /ancestor/)
  await assert.rejects(
    integrateStage(root, "main", stage, head),
    /merge main into stage\/.*reverify/,
  )
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(await taskHead(root, stage), head)
})

test("rejects forged refs, duplicate locations, dirty trees and wrong branches", async (t) => {
  const { root, stage, path, base } = await fixture(t)
  await assert.rejects(createStage(root, "main", "../escape"))
  await assert.rejects(createStage(root, "main", stage.id), /already exists/)
  await assert.rejects(taskHead(root, { ...stage, worktree_path: root }), /Invalid/)
  await assert.rejects(taskHead(root, { ...stage, branch: "main" }), /Invalid/)
  await assert.rejects(integrateStage(root, "other", stage, base), /Expected other/)
  await writeFile(join(root, "dirty"), "")
  await assert.rejects(createStage(root, "main", randomUUID()), /clean/)
  await assert.rejects(integrateStage(root, "main", stage, base), /clean/)
  await writeFile(join(path, "dirty"), "")
  await assert.rejects(taskHead(root, stage), /clean/)
  git(path, "switch", "-qc", "other")
  await assert.rejects(taskHead(root, stage), /registered/)
})
