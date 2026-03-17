import { DiscoveryService } from '../src/cognitive/discovery/discovery-service'
import type { DiscoveryContext } from '../src/cognitive/discovery/types'

const service = new DiscoveryService()

function buildContext(domain: DiscoveryContext['domain'], overrides: Partial<DiscoveryContext> = {}): DiscoveryContext {
  const base: DiscoveryContext = {
    now: Date.now(),
    domain,
    botPos: { x: 0, y: 64, z: 0 },
    anchorPos: { x: 0, y: 64, z: 0 },
    health: 16,
    food: 10,
    nearbyHostiles: 0,
    lastFailureReason: null,
    strategy: {
      localScanRadius: 24,
      searchBudget: 4,
      lowHealthThreshold: 8,
    },
  }
  return { ...base, ...overrides }
}

function simulateFood(): void {
  const context = buildContext('food')
  const decision = service.planFoodDiscovery({
    entity: { position: { x: 0, y: 64, z: 0 } },
    findBlocks: () => [{ x: 3, y: 64, z: 2 }],
    blockAt: () => ({
      name: 'wheat',
      getProperties: () => ({ age: 7 }),
    }),
    entities: {},
  } as any, context)
  console.log('food discovery:', decision.mode, decision.selectedCandidate?.kind)
}

function simulateLogs(): void {
  const context = buildContext('logs')
  const decision = service.plan({
    entity: { position: { x: 0, y: 64, z: 0 } },
    findBlocks: () => [{ x: 4, y: 64, z: 2 }],
    blockAt: () => ({ name: 'oak_log' }),
    entities: {},
  } as any, context)
  console.log('logs discovery:', decision.mode, decision.selectedCandidate?.kind)
}

function simulateRawIron(): void {
  const context = buildContext('raw_iron')
  const decision = service.plan({
    entity: { position: { x: 0, y: 64, z: 0 } },
    findBlocks: () => [{ x: 5, y: 63, z: 4 }],
    blockAt: () => ({ name: 'iron_ore' }),
    entities: {},
  } as any, context)
  console.log('raw iron discovery:', decision.mode, decision.selectedCandidate?.kind)
}

console.log('=== discovery simulation ===')
simulateFood()
simulateLogs()
simulateRawIron()
