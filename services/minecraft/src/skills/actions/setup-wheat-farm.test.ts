import { Vec3 } from 'vec3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { setupWheatFarm } from './setup-wheat-farm'

const {
  breakBlockAt,
  goToPosition,
  placeBlock,
  tillAndSow,
} = vi.hoisted(() => ({
  breakBlockAt: vi.fn(),
  goToPosition: vi.fn(),
  placeBlock: vi.fn(),
  tillAndSow: vi.fn(),
}))

vi.mock('../../utils/logger', () => ({
  useLogger: () => ({
    log: vi.fn(),
    error: vi.fn(),
    withError: () => ({ error: vi.fn() }),
  }),
}))

vi.mock('../movement', () => ({
  goToPosition,
}))

vi.mock('./world-interactions', () => ({
  breakBlockAt,
  placeBlock,
  tillAndSow,
}))

function createMineflayerStub(
  inventoryItems: Array<{ name: string, count: number }>,
  worldBlocks?: Map<string, { name: string }>,
) {
  const defaultWorld = new Map<string, { name: string }>()
  // Fill 5x5 grid with dirt + air above
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      defaultWorld.set(`${100 + dx},64,${100 + dz}`, { name: 'dirt' })
      defaultWorld.set(`${100 + dx},65,${100 + dz}`, { name: 'air' })
    }
  }

  const world = worldBlocks ?? defaultWorld

  return {
    bot: {
      entity: { position: new Vec3(100, 65, 100) },
      inventory: { items: () => inventoryItems },
      chat: vi.fn(),
      blockAt: vi.fn((pos: Vec3) => world.get(`${pos.x},${pos.y},${pos.z}`) ?? { name: 'air' }),
    },
  } as any
}

describe('setupWheatFarm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('tills and plants a 5x5 wheat farm', async () => {
    const inventoryItems = [
      { name: 'wooden_hoe', count: 1 },
      { name: 'wheat_seeds', count: 25 },
    ]
    const mineflayer = createMineflayerStub(inventoryItems)

    goToPosition.mockResolvedValue({ ok: true })
    tillAndSow.mockResolvedValue(undefined)

    const result = await setupWheatFarm(mineflayer, 100, 64, 100)

    expect(result.ok).toBe(true)
    expect(result.tilesPlanted).toBe(25) // 5x5 = 25 tiles (no water bucket)
    expect(result.waterPlaced).toBe(false)
    expect(tillAndSow).toHaveBeenCalledTimes(25)
  })

  it('places water at center when water bucket available', async () => {
    const inventoryItems = [
      { name: 'wooden_hoe', count: 1 },
      { name: 'wheat_seeds', count: 25 },
      { name: 'water_bucket', count: 1 },
    ]
    const mineflayer = createMineflayerStub(inventoryItems)

    goToPosition.mockResolvedValue({ ok: true })
    breakBlockAt.mockResolvedValue(undefined)
    placeBlock.mockResolvedValue(undefined)
    tillAndSow.mockResolvedValue(undefined)

    const result = await setupWheatFarm(mineflayer, 100, 64, 100)

    expect(result.ok).toBe(true)
    expect(result.waterPlaced).toBe(true)
    expect(result.tilesPlanted).toBe(24) // 25 - 1 center for water
    expect(breakBlockAt).toHaveBeenCalledWith(expect.anything(), 100, 64, 100)
    expect(placeBlock).toHaveBeenCalledWith(expect.anything(), 'water_bucket', 100, 64, 100)
  })

  it('returns false when no hoe available', async () => {
    const inventoryItems = [{ name: 'wheat_seeds', count: 10 }]
    const mineflayer = createMineflayerStub(inventoryItems)

    const result = await setupWheatFarm(mineflayer, 100, 64, 100)

    expect(result.ok).toBe(false)
    expect(result.tilesPlanted).toBe(0)
    expect(tillAndSow).not.toHaveBeenCalled()
  })

  it('returns false when no wheat seeds available', async () => {
    const inventoryItems = [{ name: 'wooden_hoe', count: 1 }]
    const mineflayer = createMineflayerStub(inventoryItems)

    const result = await setupWheatFarm(mineflayer, 100, 64, 100)

    expect(result.ok).toBe(false)
    expect(result.tilesPlanted).toBe(0)
    expect(tillAndSow).not.toHaveBeenCalled()
  })

  it('skips non-tillable blocks', async () => {
    const inventoryItems = [
      { name: 'wooden_hoe', count: 1 },
      { name: 'wheat_seeds', count: 25 },
    ]
    const world = new Map<string, { name: string }>()
    // Only some blocks are dirt, rest are stone
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        const blockName = (dx === 0 || dz === 0) ? 'dirt' : 'stone'
        world.set(`${100 + dx},64,${100 + dz}`, { name: blockName })
        world.set(`${100 + dx},65,${100 + dz}`, { name: 'air' })
      }
    }
    const mineflayer = createMineflayerStub(inventoryItems, world)

    goToPosition.mockResolvedValue({ ok: true })
    tillAndSow.mockResolvedValue(undefined)

    const result = await setupWheatFarm(mineflayer, 100, 64, 100)

    expect(result.ok).toBe(true)
    // Cross shape: 5 (row) + 4 (column minus center) = 9
    expect(result.tilesPlanted).toBe(9)
  })
})
