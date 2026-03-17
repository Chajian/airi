import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { SearchMemoryStore } from './search-memory'

describe('SearchMemoryStore', () => {
  it('records and queries nearby entries by domain', () => {
    const store = new SearchMemoryStore(join(mkdtempSync(join(tmpdir(), 'airi-search-memory-')), 'memory.json'))
    store.record({
      domain: 'food',
      type: 'hotspot',
      pos: { x: 4, y: 64, z: 4 },
      radius: 8,
      score: 2,
      reason: 'harvest success',
      expiresAt: Date.now() + 60_000,
    })

    const nearby = store.getNearby('food', { x: 0, y: 64, z: 0 }, 10)

    expect(nearby).toHaveLength(1)
    expect(nearby[0]?.type).toBe('hotspot')
  })

  it('prunes expired entries', () => {
    const store = new SearchMemoryStore(join(mkdtempSync(join(tmpdir(), 'airi-search-memory-')), 'memory.json'))
    store.record({
      domain: 'food',
      type: 'coldspot',
      pos: { x: 0, y: 64, z: 0 },
      radius: 8,
      score: 1,
      reason: 'no food',
      expiresAt: Date.now() - 1,
    })

    store.prune()

    expect(store.getNearby('food', { x: 0, y: 64, z: 0 }, 4)).toHaveLength(0)
  })
})
