import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { reviewPlan, type Source } from './binding.ts'

const receipt = (directory: string) => join(directory, 'approval.json')
export const started = (directory: string) =>
  ['session.sqlite', 'source.json', 'archived.json'].some(file => existsSync(join(directory, file)))

export function revoke(directory: string) {
  rmSync(receipt(directory), { force: true })
}

// A draft receipt only records the reviewed bytes and checkout. It never
// authorizes dispatch, Git operations or a change to an existing run.
export function approve(directory: string, source: Source, expectedFingerprint: string) {
  if (started(directory)) throw Error('Only unstarted drafts can be approved')
  const { fingerprint } = reviewPlan(source)
  if (fingerprint !== expectedFingerprint) throw Error('Plan or checkout changed. Review again.')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temp = join(directory, randomUUID() + '.tmp')
  try {
    writeFileSync(temp, JSON.stringify({ source, fingerprint }), { flag: 'wx', mode: 0o600 })
    renameSync(temp, receipt(directory))
  } finally {
    rmSync(temp, { force: true })
  }
}

// A background preview never revokes a receipt while the UI may be approving a newer draft.
export function previewApproval(directory: string, fingerprint: string): boolean {
  try {
    return !started(directory) && existsSync(receipt(directory)) &&
      JSON.parse(readFileSync(receipt(directory), 'utf8')).fingerprint === fingerprint
  } catch { return false }
}

export function approved(directory: string, source: Source): boolean {
  if (!existsSync(receipt(directory))) return false
  try {
    if (previewApproval(directory, reviewPlan(source).fingerprint)) return true
  } catch {
    // Removed or unparsable plans also invalidate a previously approved draft.
  }
  revoke(directory)
  return false
}
