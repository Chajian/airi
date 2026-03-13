import { Vec3 } from 'vec3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { findCoalApproachPosition, gatherCoal } from './gather-coal'

const {
  breakBlockAt,
  goToPosition,
  getNearestBlocks,
  pickupNearbyItems,
} = vi.hoisted(() => ({
  breakBlockAt: vi.fn(),
  goToPosition: vi.fn(),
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
}))

vi.mock('../world', () => ({
  getNearestBlocks,
}))

vi.mock('./world-interactions', () => ({
  pickupNearbyItems,
}))

function createOre(name: string, x: number, y: number, z: number) {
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
      setBlock(x, 63, z, 'stone')
      setBlock(x, 64, z, 'air', 'empty')
      setBlock(x, 65, z, 'air', 'empty')
    }
  }

  setBlock(6, 64, -3, 'coal_ore')
  setBlock(6, 65, -3, 'air', 'empty')
  setBlock(6, 66, -3, 'air', 'empty')
  setBlock(6, 65, -4, 'coal_ore')
  customizeWorld?.(setBlock)

  return {
    bot: {
      entity: {
        position: new Vec3(0, 64, 0),
      },
      inventory: {
        items: () => inventoryItems,
      },
      chat: vi.fn(),
      blockAt: vi.fn((pos: Vec3) => world.get(`${pos.x},${pos.y},${pos.z}`) ?? { name: 'air', boundingBox: 'empty' }),
    },
  } as any
}

describe('gatherCoal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('grounds a visible coal wall to a reachable mining position', () => {
    const mineflayer = createMineflayerStub([])

    const approach = findCoalApproachPosition(mineflayer, createOre('coal_ore', 6, 64, -3) as any)

    expect(approach?.toArray()).toEqual([7, 64, -3])
  })

  it('mines a nearby coal cluster and treats coal gain as progress', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearestBlocks.mockImplementation(() => [
      createOre('coal_ore', 6, 64, -3),
      createOre('coal_ore', 6, 65, -4),
    ])

    goToPosition.mockResolvedValue({
      ok: true,
      reason: 'success',
      message: 'Reached ore approach',
    })
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'coal', count: 3 })
    })

    const result = await gatherCoal(mineflayer, 2, 32)

    expect(result.ok).toBe(true)
    expect(result.collected).toBeGreaterThan(0)
    expect(goToPosition).toHaveBeenCalledWith(mineflayer, 7, 64, -3, 2)
    expect(breakBlockAt.mock.calls.map(call => call.slice(1))).toEqual([
      [6, 64, -3],
    ])
  })

  it('tries another nearby coal cluster when the first approach is unreachable', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearestBlocks
      .mockReturnValueOnce([
        createOre('coal_ore', 6, 64, -3),
        createOre('deepslate_coal_ore', 10, 64, 4),
      ])
      .mockReturnValueOnce([
        createOre('coal_ore', 6, 64, -3),
        createOre('deepslate_coal_ore', 10, 64, 4),
      ])
      .mockReturnValueOnce([
        createOre('deepslate_coal_ore', 10, 64, 4),
      ])
      .mockReturnValueOnce([
        createOre('deepslate_coal_ore', 10, 64, 4),
      ])

    goToPosition
      .mockResolvedValueOnce({ ok: false, reason: 'interrupted', message: 'Path was stopped' })
      .mockResolvedValueOnce({ ok: true, reason: 'success', message: 'Reached alternate ore approach' })
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'coal', count: 2 })
    })

    const result = await gatherCoal(mineflayer, 2, 32)

    expect(result.ok).toBe(true)
    expect(goToPosition).toHaveBeenCalledTimes(2)
    expect(goToPosition.mock.calls[0]?.slice(1)).toEqual([7, 64, -3, 2])
    expect(goToPosition.mock.calls[1]?.slice(1)).toEqual([10, 64, 4, 2])
  })
})
