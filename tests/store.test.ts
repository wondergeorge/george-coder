import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/shared/types'
import { Store, migrateLegacySettings } from '../src/main/store'
import { tempDir } from './helpers'

const { dir, cleanup } = tempDir('lc-store-')

afterAll(() => {
  cleanup()
})

function writeState(settings: Record<string, unknown>): string {
  const storeDir = path.join(dir, `state-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const state = {
    settings: { ...DEFAULT_SETTINGS, ...settings },
    recentWorkspaces: [],
    lastWorkspace: null,
    lastMode: 'develop',
    lastModel: null,
    projects: {},
    apiKeys: {},
    modelCatalog: {}
  }
  mkdirSync(storeDir, { recursive: true })
  writeFileSync(path.join(storeDir, 'state.json'), JSON.stringify(state), 'utf8')
  return storeDir
}

describe('legacy settings migration', () => {
  it('rewrites the exact legacy pair (524288 / 200) to the new defaults', () => {
    const migrated = migrateLegacySettings({ ...DEFAULT_SETTINGS, numCtx: 524288, maxSteps: 200 })
    expect(migrated.numCtx).toBe(131072)
    expect(migrated.maxSteps).toBe(60)
  })

  it('leaves deliberately custom values alone', () => {
    const migrated = migrateLegacySettings({ ...DEFAULT_SETTINGS, numCtx: 262144, maxSteps: 120 })
    expect(migrated.numCtx).toBe(262144)
    expect(migrated.maxSteps).toBe(120)
  })

  it('migrates a persisted state.json on load and rewrites the file', async () => {
    const storeDir = writeState({ numCtx: 524288, maxSteps: 200 })
    const store = new Store(storeDir)
    expect(store.state.settings.numCtx).toBe(131072)
    expect(store.state.settings.maxSteps).toBe(60)
    // The migrated pair is flushed back to disk so the next start reads it directly.
    await new Promise((resolve) => setTimeout(resolve, 100))
    const onDisk = JSON.parse(readFileSync(path.join(storeDir, 'state.json'), 'utf8'))
    expect(onDisk.settings.numCtx).toBe(131072)
    expect(onDisk.settings.maxSteps).toBe(60)
  })

  it('keeps new-default installs untouched', () => {
    const storeDir = writeState({})
    const store = new Store(storeDir)
    expect(store.state.settings.numCtx).toBe(DEFAULT_SETTINGS.numCtx)
    expect(store.state.settings.maxSteps).toBe(DEFAULT_SETTINGS.maxSteps)
  })
})