import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { Harness, type Registry } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'

// All coordinators for a project must use the same local state directory.
export async function withCoordinator<T>(directory: string, registry: Registry, run: (harness: Harness) => Promise<T>) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // Hold a separate SQLite writer lock across the entire session, including recovery.
  // The OS releases it on process death without a stale PID file or expiry timer.
  const owner = new DatabaseSync(join(directory, 'owner.sqlite'))
  try {
    try {
      owner.exec('BEGIN IMMEDIATE')
    } catch (error) {
      if ((error as { errcode?: number }).errcode === 5) throw Error('Coordinator already running', { cause: error })
      throw error
    }
    const storage = await openNodeSqliteStorage(join(directory, 'session.sqlite'))
    const harness = await Harness.open(storage, { models: createModels(), registry }, context)
    try {
      return await run(harness)
    } finally {
      await harness.close(context)
    }
  } finally {
    owner.close()
  }
}
