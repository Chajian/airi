import { Vec3 } from 'vec3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { findRawIronApproachPosition, gatherRawIron } from './gather-raw-iron'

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

  setBlock(6, 64, -3, 'iron_ore')
  setBlock(6, 65, -3, 'air', 'empty')
  setBlock(6, 66, -3, 'air', 'empty')
  setBlock(6, 65, -4, 'iron_ore')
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

describe('gatherRawIron', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('grounds a visible ore wall to a reachable mining position', () => {
    const mineflayer = createMineflayerStub([])

    const approach = findRawIronApproachPosition(mineflayer, createOre('iron_ore', 6, 64, -3) as any)

    expect(approach?.toArray()).toEqual([7, 64, -3])
  })

  it('finds a lower nearby mining face for ore embedded in a ledge', () => {
    const mineflayer = createMineflayerStub([], (setBlock) => {
      setBlock(12, 64, 0, 'stone')
      setBlock(12, 65, 0, 'stone')
      setBlock(12, 66, 0, 'stone')
      setBlock(12, 67, 0, 'stone')
      setBlock(12, 68, 0, 'iron_ore')
      setBlock(12, 69, 0, 'air', 'empty')
      setBlock(12, 70, 0, 'air', 'empty')
      setBlock(10, 63, 0, 'stone')
      setBlock(10, 64, 0, 'air', 'empty')
      setBlock(10, 65, 0, 'air', 'empty')
    })

    const approach = findRawIronApproachPosition(mineflayer, createOre('iron_ore', 12, 68, 0) as any)

    expect(approach?.distanceTo(new Vec3(12, 68, 0)) ?? Infinity).toBeLessThanOrEqual(4.5)
    expect(approach?.y).toBe(64)
  })

  it('falls back to a diggable near-face when no open air stand exists', () => {
    const mineflayer = createMineflayerStub([], (setBlock) => {
      setBlock(14, 63, 0, 'stone')
      setBlock(14, 64, 0, 'stone')
      setBlock(14, 65, 0, 'stone')
      setBlock(14, 64, 1, 'stone')
      setBlock(14, 65, 1, 'stone')
      setBlock(15, 64, 0, 'iron_ore')
      setBlock(15, 65, 0, 'stone')
      setBlock(15, 66, 0, 'stone')
      setBlock(16, 64, 0, 'stone')
      setBlock(16, 65, 0, 'stone')
    })

    const approach = findRawIronApproachPosition(mineflayer, createOre('iron_ore', 15, 64, 0) as any)

    expect(approach).not.toBeNull()
    expect(approach?.distanceTo(new Vec3(15, 64, 0)) ?? Infinity).toBeLessThanOrEqual(4.5)
  })

  it('mines a nearby ore cluster and treats raw iron gain as progress', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearestBlocks.mockImplementation(() => [
      createOre('iron_ore', 6, 64, -3),
      createOre('iron_ore', 6, 65, -4),
    ])

    goToPosition.mockResolvedValue({
      ok: true,
      reason: 'success',
      message: 'Reached ore approach',
    })
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'raw_iron', count: 3 })
    })

    const result = await gatherRawIron(mineflayer, 3, 32)

    expect(result.ok).toBe(true)
    expect(result.collected).toBeGreaterThan(0)
    expect(goToPosition).toHaveBeenCalledWith(mineflayer, 7, 64, -3, 2)
    expect(breakBlockAt.mock.calls.map(call => call.slice(1))).toEqual([
      [6, 64, -3],
    ])
  })

  it('tries another nearby ore cluster when the first approach is unreachable', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearestBlocks
      .mockReturnValueOnce([
        createOre('iron_ore', 6, 64, -3),
        createOre('deepslate_iron_ore', 10, 64, 4),
      ])
      .mockReturnValueOnce([
        createOre('iron_ore', 6, 64, -3),
        createOre('deepslate_iron_ore', 10, 64, 4),
      ])
      .mockReturnValueOnce([
        createOre('deepslate_iron_ore', 10, 64, 4),
      ])
      .mockReturnValueOnce([
        createOre('deepslate_iron_ore', 10, 64, 4),
      ])

    goToPosition
      .mockResolvedValueOnce({ ok: false, reason: 'interrupted', message: 'Path was stopped' })
      .mockResolvedValueOnce({ ok: true, reason: 'success', message: 'Reached alternate ore approach' })
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'raw_iron', count: 2 })
    })

    const result = await gatherRawIron(mineflayer, 2, 32)

    expect(result.ok).toBe(true)
    expect(goToPosition).toHaveBeenCalledTimes(2)
    expect(goToPosition.mock.calls[0]?.slice(1)).toEqual([7, 64, -3, 2])
    expect(goToPosition.mock.calls[1]?.slice(1)).toEqual([10, 64, 4, 2])
  })

  it('requires newly mined raw iron beyond the starting stack', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = [{ name: 'raw_iron', count: 1 }]
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearestBlocks
      .mockReturnValueOnce([
        createOre('iron_ore', 6, 64, -3),
      ])
      .mockReturnValueOnce([
        createOre('iron_ore', 6, 64, -3),
        createOre('iron_ore', 6, 65, -4),
      ])

    goToPosition.mockResolvedValue({
      ok: true,
      reason: 'success',
      message: 'Reached ore approach',
    })
    pickupNearbyItems.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'raw_iron', count: 2 })
    })

    const result = await gatherRawIron(mineflayer, 1, 32)

    expect(result.ok).toBe(true)
    expect(goToPosition).toHaveBeenCalled()
    expect(breakBlockAt).toHaveBeenCalledTimes(1)
  })
})
