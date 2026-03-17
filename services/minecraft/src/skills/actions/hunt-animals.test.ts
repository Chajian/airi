import { beforeEach, describe, expect, it, vi } from 'vitest'

import { huntAnimals } from './hunt-animals'

const {
  attackEntity,
  getNearbyEntities,
  pickupNearbyItems,
} = vi.hoisted(() => ({
  attackEntity: vi.fn(),
  getNearbyEntities: vi.fn(),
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

vi.mock('../combat', () => ({
  attackEntity,
}))

vi.mock('../world', () => ({
  getNearbyEntities,
}))

vi.mock('./world-interactions', () => ({
  pickupNearbyItems,
}))

function createEntity(name: string, x: number, y: number, z: number) {
  return { name, position: { x, y, z, distanceTo: () => Math.hypot(x, z) } }
}

function createMineflayerStub(inventoryItems: Array<{ name: string, count: number }>) {
  return {
    bot: {
      entity: { position: { x: 0, y: 64, z: 0, distanceTo: () => 0 } },
      inventory: { items: () => inventoryItems },
      chat: vi.fn(),
    },
  } as any
}

describe('huntAnimals', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('kills nearby animals and collects food drops', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearbyEntities.mockReturnValue([
      createEntity('cow', 5, 64, 3),
      createEntity('pig', 8, 64, 2),
    ])

    attackEntity.mockImplementation(async () => {
      inventoryItems.splice(0, inventoryItems.length, { name: 'beef', count: 2 })
      return true
    })
    pickupNearbyItems.mockResolvedValue(undefined)

    const result = await huntAnimals(mineflayer, 2, 32)

    expect(result.ok).toBe(true)
    expect(result.collected).toBeGreaterThanOrEqual(2)
    expect(result.animalsKilled).toBeGreaterThanOrEqual(1)
    expect(attackEntity).toHaveBeenCalled()
  })

  it('returns partial progress when no animals are found', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = [{ name: 'chicken', count: 1 }]
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearbyEntities.mockReturnValue([])

    const result = await huntAnimals(mineflayer, 4, 32)

    expect(result.ok).toBe(false)
    expect(result.collected).toBe(0)
    expect(result.animalsKilled).toBe(0)
  })

  it('stops when target food count is reached', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems)
    let killCount = 0

    getNearbyEntities.mockReturnValue([
      createEntity('cow', 5, 64, 3),
      createEntity('cow', 8, 64, 2),
      createEntity('sheep', 10, 64, 5),
    ])

    attackEntity.mockImplementation(async () => {
      killCount++
      inventoryItems.splice(0, inventoryItems.length, { name: 'beef', count: killCount * 2 })
      return true
    })
    pickupNearbyItems.mockResolvedValue(undefined)

    const result = await huntAnimals(mineflayer, 2, 32)

    expect(result.ok).toBe(true)
    expect(result.collected).toBeGreaterThanOrEqual(2)
  })

  it('skips animals that cause attackEntity to throw', async () => {
    const inventoryItems: Array<{ name: string, count: number }> = []
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearbyEntities
      .mockReturnValueOnce([createEntity('cow', 5, 64, 3)])
      .mockReturnValueOnce([])

    attackEntity.mockRejectedValueOnce(new Error('Entity moved'))
    pickupNearbyItems.mockResolvedValue(undefined)

    const result = await huntAnimals(mineflayer, 2, 32)

    expect(result.ok).toBe(false)
    expect(result.collected).toBe(0)
    expect(result.animalsKilled).toBe(0)
  })
})
