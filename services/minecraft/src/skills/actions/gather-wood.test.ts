import { Vec3 } from 'vec3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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

import { gatherWood } from './gather-wood'

function createLog(name: string, x: number, y: number, z: number) {
  return {
    name,
    position: new Vec3(x, y, z),
  }
}

function createMineflayerStub(inventoryItems: Array<{ name: string, count: number }>) {
  return {
    bot: {
      entity: {
        position: new Vec3(0, 68, 0),
      },
      inventory: {
        items: () => inventoryItems,
      },
      chat: vi.fn(),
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
      .mockReturnValueOnce([
        createLog('oak_log', 6, 82, -3),
        createLog('oak_log', 6, 69, -3),
        createLog('oak_log', 6, 68, -3),
      ])

    goToPosition.mockResolvedValue(true)
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'oak_log', count: 3 })
    })

    const ok = await gatherWood(mineflayer, 1, 32)

    expect(ok).toBe(true)
    expect(goToPosition).toHaveBeenCalledWith(mineflayer, 6, 68, -3, 2)
    expect(breakBlockAt.mock.calls.map(call => call.slice(1))).toEqual([
      [6, 68, -3],
      [6, 69, -3],
      [6, 82, -3],
    ])
    expect(moveAway).not.toHaveBeenCalled()
  })

  it('backs off when no logs are found nearby', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = [{ name: 'oak_log', count: 0 }]
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearestBlocks.mockReturnValue([])
    moveAway.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'oak_log', count: 1 })
    })

    const ok = await gatherWood(mineflayer, 1, 32)

    expect(ok).toBe(true)
    expect(moveAway).toHaveBeenCalledWith(mineflayer, 50)
  })
})
