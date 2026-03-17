import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { DiscoveryService } from './discovery-service'
import { SearchMemoryStore } from './search-memory'
import type { DiscoveryContext } from './types'

function createContext(overrides: Partial<DiscoveryContext> = {}): DiscoveryContext {
  return {
    now: Date.now(),
    domain: 'food',
    botPos: { x: 0, y: 64, z: 0 },
    anchorPos: { x: 0, y: 64, z: 0 },
    health: 20,
    food: 8,
    nearbyHostiles: 0,
    lastFailureReason: null,
    strategy: {
      localScanRadius: 16,
      searchBudget: 4,
      lowHealthThreshold: 8,
    },
    ...overrides,
  }
}

describe('DiscoveryService', () => {
  it('prefers mature crop patches when they are visible', () => {
    const service = new DiscoveryService(new SearchMemoryStore(join(mkdtempSync(join(tmpdir(), 'airi-discovery-')), 'memory.json')))
    const decision = service.planFoodDiscovery({
      entity: { position: { x: 0, y: 64, z: 0 } },
      entities: {},
      findBlocks: () => [{ x: 3, y: 64, z: 3 }, { x: 4, y: 64, z: 3 }],
      blockAt: () => ({
        name: 'wheat',
        getProperties: () => ({ age: 7 }),
      }),
    } as any, createContext())

    expect(decision.mode).toBe('visible_local_scan')
    expect(decision.selectedCandidate?.kind).toBe('mature_crop_patch')
  })

  it('falls back to animal clusters when no mature crops exist', () => {
    const service = new DiscoveryService(new SearchMemoryStore(join(mkdtempSync(join(tmpdir(), 'airi-discovery-')), 'memory.json')))
    const distanceTo = function (this: { x: number, y: number, z: number }, other: { x: number, y: number, z: number }) {
      return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
    }
    const decision = service.planFoodDiscovery({
      entity: { position: { x: 0, y: 64, z: 0 } },
      entities: {
        1: { name: 'cow', position: { x: 5, y: 64, z: 5, distanceTo } },
      },
      findBlocks: () => [],
      blockAt: () => null,
    } as any, createContext())

    expect(decision.mode).toBe('visible_local_scan')
    expect(decision.selectedCandidate?.kind).toBe('animal_cluster')
  })

  it('returns ring expansion when no food candidate is visible', () => {
    const service = new DiscoveryService(new SearchMemoryStore(join(mkdtempSync(join(tmpdir(), 'airi-discovery-')), 'memory.json')))
    const decision = service.planFoodDiscovery({
      entity: { position: { x: 0, y: 64, z: 0 } },
      entities: {},
      findBlocks: () => [],
      blockAt: () => null,
    } as any, createContext())

    expect(decision.mode).toBe('ring_expansion')
    expect(decision.selectedCandidate).toBeNull()
    expect(decision.navigationTarget).toBeTruthy()
  })

  it('detects visible log blocks for log discovery', () => {
    const service = new DiscoveryService(new SearchMemoryStore(join(mkdtempSync(join(tmpdir(), 'airi-discovery-')), 'memory.json')))
    const decision = service.plan({
      entity: { position: { x: 0, y: 64, z: 0 } },
      entities: {},
      findBlocks: () => [{ x: 6, y: 64, z: 2 }, { x: 7, y: 64, z: 2 }],
      blockAt: () => ({
        name: 'oak_log',
      }),
    } as any, createContext({ domain: 'logs' }))

    expect(decision.domain).toBe('logs')
    expect(decision.mode).toBe('visible_local_scan')
    expect(decision.selectedCandidate?.kind).toBe('visible_log_block')
  })

  it('detects exposed iron ore for raw iron discovery', () => {
    const service = new DiscoveryService(new SearchMemoryStore(join(mkdtempSync(join(tmpdir(), 'airi-discovery-')), 'memory.json')))
    const decision = service.plan({
      entity: { position: { x: 0, y: 64, z: 0 } },
      entities: {},
      findBlocks: () => [{ x: 5, y: 63, z: 5 }],
      blockAt: () => ({
        name: 'iron_ore',
      }),
    } as any, createContext({ domain: 'raw_iron' }))

    expect(decision.domain).toBe('raw_iron')
    expect(decision.mode).toBe('visible_local_scan')
    expect(decision.selectedCandidate?.kind).toBe('exposed_ore')
  })
})
