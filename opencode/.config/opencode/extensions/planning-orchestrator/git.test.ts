import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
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
  stageReview,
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
  const sibling = { ...stage, worktree_path: `${root}-stage-${stage.id}` }
  await assert.rejects(approvalPaths(root, sibling), /Invalid stage path/)
  await assert.rejects(taskHead(root, sibling), /Invalid stage path/)
})

test("dirty checkouts and redirected storage cannot create worktrees", async (t) => {
  const { dir, root, id, base } = await repository(t)
  process.env.XDG_DATA_HOME = "relative"
  const data = join(dir, ".local/share/opencode")
  await writeFile(join(root, "dirty"), "")
  await assert.rejects(createStage(root, "main", id), /clean/)
  assert.equal(git(root, "rev-parse", "HEAD"), base)
  await assert.rejects(lstat(data), { code: "ENOENT" })
  await commit(root, "dirty")
  await mkdir(data, { recursive: true })
  await symlink(dir, join(data, ".worktrees"))
  await assert.rejects(createStage(root, "main", id), /Redirected/)
  await assert.rejects(lstat(join(dir, `repo-stage-${id}`)), { code: "ENOENT" })
})

test("Git diagnostics are opt-in and contain only fixed outcomes", async (t) => {
  const { root, id, base } = await repository(t)
  const script = `
    import assert from "node:assert/strict"
    import { createStage, integrateStage } from "./git.ts"
    const [root, id, base] = process.argv.slice(1)
    const forged = { id, worktree_path: root + "/private-sentinel" }
    await assert.rejects(integrateStage(root, "main", forged, base), /Invalid stage path/)
    if (process.env.NODE_DEBUG) {
      const stage = { id, ...await createStage(root, "main", id) }
      await assert.rejects(integrateStage(root, "main", stage, "private-sentinel"), /reverify/)
      assert.deepEqual(await integrateStage(root, "main", stage, base), { merge_commit: base, integration_base: base })
    }
  `
  for (const section of ["", "planning-orchestrator"]) {
    const child = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script, root, id, base],
      {
        cwd: import.meta.dirname,
        encoding: "utf8",
        env: { ...process.env, NODE_DEBUG: section },
      },
    )
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, "")
    assert.equal(git(root, "rev-parse", "HEAD"), base)
    if (!section) {
      assert.equal(child.stderr, "")
      continue
    }
    const records = child.stderr
      .trimEnd()
      .split("\n")
      .map((line) => {
        const { time, extension, level, ...record } = JSON.parse(line)
        assert.equal(extension, "planning-orchestrator")
        assert.equal(new Date(time).toISOString(), time)
        assert.equal(level, "debug")
        return record
      })
    assert.deepEqual(records, [
      { event: "git.location.rejected", reason: "path_mismatch" },
      { event: "git.location.ok" },
      { event: "git.create.ok" },
      { event: "git.location.ok" },
      { event: "git.head.ok" },
      { event: "git.integrate.rejected", reason: "stale_head" },
      { event: "git.location.ok" },
      { event: "git.head.ok" },
      { event: "git.integrate.ok" },
    ])
  }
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
  const forged = { ...stage, worktree_path: root }
  await assert.rejects(integrateStage(root, "main", forged, head), /Invalid stage path/)
  assert.equal(git(root, "rev-parse", "HEAD"), base)
  await assert.rejects(integrateStage(root, "main", stage, first), /reverify/)
  assert.equal(git(root, "rev-parse", "HEAD"), base)
  assert.deepEqual(await integrateStage(root, "main", stage, head), {
    merge_commit: head,
    integration_base: base,
  })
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

test("review excludes synced target work and pins the fast-forward range", async (t) => {
  const { root, stage, path } = await fixture(t)
  const live = { ...stage, status: "ACTIVE" }
  await commit(path, "stage")
  const base = await commit(root, "target")
  git(path, "merge", "--no-edit", "main")
  const head = git(path, "rev-parse", "HEAD")
  assert.deepEqual(await stageReview(root, "main", live), { root: path, base })
  await assert.rejects(stageReview(root, "main", { ...live, worktree_path: root }), /Invalid/)
  const merged = {
    ...stage,
    status: "MERGED",
    ...(await integrateStage(root, "main", stage, head)),
  }
  await commit(root, "later")
  await commit(path, "unrelated")
  assert.deepEqual(await stageReview(root, "main", merged), { root: path, base, head })
  const legacy = { ...merged, integration_base: undefined }
  assert.deepEqual(await stageReview(root, "main", legacy), { root: path, base, head })
  git(root, "branch", "other")
  assert.equal(await stageReview(root, "other", legacy), null)
  git(root, "reset", "--keep", base)
  git(root, "merge", "--ff-only", head)
  assert.equal(await stageReview(root, "main", legacy), null)
  assert.deepEqual(await stageReview(root, "main", merged), { root: path, base, head })
  await assert.rejects(stageReview(root, "main", { ...merged, merge_commit: "HEAD" }), /hash/)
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
  const head = await commit(path, "pending")
  await writeFile(join(root, "dirty"), "")
  await assert.rejects(createStage(root, "main", randomUUID()), /clean/)
  await assert.rejects(integrateStage(root, "main", stage, head), /clean/)
  assert.equal(git(root, "rev-parse", "HEAD"), base)
  assert.equal(git(root, "status", "--porcelain"), "?? dirty")
  await writeFile(join(path, "dirty"), "")
  await assert.rejects(taskHead(root, stage), /clean/)
  git(path, "switch", "-qc", "other")
  await assert.rejects(taskHead(root, stage), /registered/)
})
