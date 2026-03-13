import { Vec3 } from 'vec3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { findTreeApproachPosition, gatherWood } from './gather-wood'

const {
  breakBlockAt,
  goToPosition,
  moveAway,
  getNearestBlocks,
  pickupNearbyItems,
} = vi.hoisted(() => ({
  breakBlockAt: vi.fn(),
  goToPosition: vi.fn(),
  moveAway: vi.fn(),
  getNearestBlocks: vi.fn(),
  pickupNearbyItems: vi.fn(),
}))

vi.mock('@moeru/std', () => ({
  sleep: vi.fn(async () => {}),
}))

vi.mock('../../utils/logger', () => ({
  useLogger: () => ({
    log: vi.fn(),
    error: vi.fn(),
    withError: () => ({ error: vi.fn() }),
  }),
}))

vi.mock('../blocks', () => ({
  breakBlockAt,
}))

vi.mock('../movement', () => ({
  goToPosition,
  moveAway,
}))

vi.mock('../world', () => ({
  getNearestBlocks,
}))

vi.mock('./world-interactions', () => ({
  pickupNearbyItems,
}))

function createLog(name: string, x: number, y: number, z: number) {
  return {
    name,
    position: new Vec3(x, y, z),
  }
}

function createMineflayerStub(
  inventoryItems: Array<{ name: string, count: number }>,
  customizeWorld?: (setBlock: (x: number, y: number, z: number, name: string, boundingBox?: string) => void) => void,
) {
  const world = new Map<string, { name: string, boundingBox: string }>()

  const setBlock = (x: number, y: number, z: number, name: string, boundingBox = 'block') => {
    world.set(`${x},${y},${z}`, { name, boundingBox })
  }

  for (let x = -32; x <= 32; x++) {
    for (let z = -32; z <= 32; z++) {
      setBlock(x, 67, z, 'stone')
      setBlock(x, 68, z, 'air', 'empty')
      setBlock(x, 69, z, 'air', 'empty')
    }
  }

  setBlock(6, 68, -3, 'oak_log')
  setBlock(6, 69, -3, 'oak_log')
  setBlock(6, 70, -3, 'oak_log')
  setBlock(6, 82, -3, 'oak_log')

  customizeWorld?.(setBlock)

  return {
    bot: {
      entity: {
        position: new Vec3(0, 68, 0),
      },
      inventory: {
        items: () => inventoryItems,
      },
      chat: vi.fn(),
      blockAt: vi.fn((pos: Vec3) => world.get(`${pos.x},${pos.y},${pos.z}`) ?? { name: 'air', boundingBox: 'empty' }),
    },
  } as any
}

describe('gatherWood', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('targets the tree base instead of canopy logs and breaks logs bottom-up', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearestBlocks
      .mockReturnValueOnce([
        createLog('oak_log', 6, 82, -3),
        createLog('oak_log', 6, 69, -3),
        createLog('oak_log', 6, 68, -3),
      ])

    goToPosition.mockResolvedValue(true)
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'oak_log', count: 3 })
    })

    const result = await gatherWood(mineflayer, 1, 32)

    expect(result.ok).toBe(true)
    expect(result.collected).toBeGreaterThan(0)
    expect(goToPosition).toHaveBeenCalledWith(mineflayer, 7, 68, -3, 2)
    // collectTreeClusterLogs scans baseY..baseY+12 (68..80), so y=82 is excluded; y=70 is included from world
    expect(breakBlockAt.mock.calls.map(call => call.slice(1))).toEqual([
      [6, 68, -3],
      [6, 69, -3],
      [6, 70, -3],
    ])
    expect(moveAway).not.toHaveBeenCalled()
  })

  it('grounds canopy logs to a reachable approach position', () => {
    const mineflayer = createMineflayerStub([])

    const approach = findTreeApproachPosition(mineflayer, createLog('oak_log', 6, 82, -3) as any)

    expect(approach?.toArray()).toEqual([7, 68, -3])
  })

  it('backs off when no logs are found nearby', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = [{ name: 'oak_log', count: 0 }]
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearestBlocks.mockReturnValue([])
    moveAway.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'oak_log', count: 1 })
    })

    const result = await gatherWood(mineflayer, 1, 32)

    expect(result.ok).toBe(true)
    expect(moveAway).toHaveBeenCalledWith(mineflayer, 50)
  })

  it('tries another visible tree when the first candidate is unreachable', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems, (setBlock) => {
      setBlock(10, 69, 4, 'oak_log')
      setBlock(10, 70, 4, 'oak_log')
    })

    getNearestBlocks
      .mockReturnValueOnce([
        createLog('oak_log', 6, 68, -3),
        createLog('oak_log', 10, 69, 4),
      ])
      .mockReturnValueOnce([
        createLog('oak_log', 10, 69, 4),
      ])

    goToPosition
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'oak_log', count: 3 })
    })

    const result = await gatherWood(mineflayer, 1, 32)

    expect(result.ok).toBe(true)
    expect(goToPosition).toHaveBeenCalledTimes(2)
    // Tree at (6,-3) has 3 cluster logs; tree at (10,4) has 2 → (6,-3) sorted first by log count
    expect(goToPosition.mock.calls[0]?.slice(1)).toEqual([7, 68, -3, 2])
    // Approach offset (1,0) for base (10,69,4) → stand at (11,68,4)
    expect(goToPosition.mock.calls[1]?.slice(1)).toEqual([11, 68, 4, 2])
    expect(breakBlockAt.mock.calls.map(call => call.slice(1))).toEqual([
      [10, 69, 4],
      [10, 70, 4],
    ])
  })

  it('blacklists nearby canopy columns after a failed local tree scan and moves on to the next tree zone', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    // Add a second tree at (10,4) in the world so cluster logs are found
    const mineflayer = createMineflayerStub(inventoryItems, (setBlock) => {
      setBlock(10, 69, 4, 'oak_log')
      setBlock(10, 70, 4, 'oak_log')
    })

    // First scan: tree at (6,-3) (3 world logs) is closest with most logs.
    // Second scan after blacklist: tree at (10,4) (2 world logs).
    getNearestBlocks
      .mockReturnValueOnce([
        createLog('oak_log', 6, 68, -3),
        createLog('oak_log', 10, 69, 4),
      ])
      .mockReturnValueOnce([
        createLog('oak_log', 10, 69, 4),
      ])

    goToPosition
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
    // First tree: local cluster exists but pickupNearbyItems yields 0 logs (simulating harvested tree)
    let pickupCallCount = 0
    pickupNearbyItems.mockImplementation(async () => {
      pickupCallCount++
      if (pickupCallCount >= 2)
        inventoryItems.splice(0, inventoryItems.length, { name: 'oak_log', count: 3 })
    })
    // After first tree breaks all cluster logs and collects 0 items, loop re-enters.
    // On second tree, collects 3 logs.

    const result = await gatherWood(mineflayer, 1, 32)

    expect(result.ok).toBe(true)
    expect(goToPosition).toHaveBeenCalledTimes(2)
    expect(goToPosition.mock.calls[0]?.slice(1)).toEqual([7, 68, -3, 2])
    expect(goToPosition.mock.calls[1]?.slice(1)).toEqual([11, 68, 4, 2])
  })

  it('prioritizes the preferred tree target instead of retrying a nearer failed tree', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems, (setBlock) => {
      setBlock(10, 69, 4, 'oak_log')
      setBlock(10, 70, 4, 'oak_log')
    })

    getNearestBlocks
      .mockReturnValueOnce([
        createLog('oak_log', 6, 68, -3),
        createLog('oak_log', 10, 69, 4),
      ])

    goToPosition.mockResolvedValue(true)
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'oak_log', count: 3 })
    })

    const result = await gatherWood(mineflayer, 1, 32, {
      preferredTarget: new Vec3(10, 69, 4),
    })

    expect(result.ok).toBe(true)
    expect(goToPosition).toHaveBeenCalledTimes(1)
    // Approach offset (1,0) for base (10,69,4) → stand at (11,68,4)
    expect(goToPosition.mock.calls[0]?.slice(1)).toEqual([11, 68, 4, 2])
    expect(breakBlockAt.mock.calls.map(call => call.slice(1))).toEqual([
      [10, 69, 4],
      [10, 70, 4],
    ])
  })

  it('respects failed tree zones supplied by the caller across gatherWood retries', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems, (setBlock) => {
      setBlock(10, 69, 4, 'oak_log')
      setBlock(10, 70, 4, 'oak_log')
    })

    getNearestBlocks
      .mockReturnValueOnce([
        createLog('oak_log', 6, 68, -3),
        createLog('oak_log', 10, 69, 4),
      ])

    goToPosition.mockResolvedValue(true)
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'oak_log', count: 3 })
    })

    const result = await gatherWood(mineflayer, 1, 32, {
      failedTreeZones: [new Vec3(6, 68, -3)],
      failedTreeZoneRadius: 8,
    })

    expect(result.ok).toBe(true)
    expect(goToPosition).toHaveBeenCalledTimes(1)
    // Tree at (6,-3) excluded by failedTreeZones; only (10,4) remains
    expect(goToPosition.mock.calls[0]?.slice(1)).toEqual([11, 68, 4, 2])
  })

  it('reports success when it gathered some logs before local candidates ran out', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems, (setBlock) => {
      setBlock(10, 69, 4, 'oak_log')
      setBlock(10, 70, 4, 'oak_log')
    })

    // First scan: two trees. (6,-3) has 3 cluster logs, (10,4) has 2 → (6,-3) sorted first.
    // Second scan: only (10,4) remains after first tree harvested.
    // Third scan: empty — triggers partial-progress return via failedTreeColumns path.
    getNearestBlocks
      .mockReturnValueOnce([
        createLog('oak_log', 6, 68, -3),
        createLog('oak_log', 10, 69, 4),
      ])
      .mockReturnValueOnce([
        createLog('oak_log', 10, 69, 4),
      ])
      .mockReturnValueOnce([])

    goToPosition
      .mockResolvedValueOnce(true) // First tree (6,-3) reachable
      .mockResolvedValueOnce(false) // Second tree (10,4) unreachable
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'oak_log', count: 2 })
    })

    const result = await gatherWood(mineflayer, 3, 32)

    expect(result.ok).toBe(true)
    expect(result.collected).toBeGreaterThan(0)
  })
})
