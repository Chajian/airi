import { Vec3 } from 'vec3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { harvestCrops } from './harvest-crops'

const {
  breakBlockAt,
  goToPosition,
  getNearestBlocks,
  pickupNearbyItems,
  tillAndSow,
} = vi.hoisted(() => ({
  breakBlockAt: vi.fn(),
  goToPosition: vi.fn(),
  getNearestBlocks: vi.fn(),
  pickupNearbyItems: vi.fn(),
  tillAndSow: vi.fn(),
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

vi.mock('../movement', () => ({
  goToPosition,
}))

vi.mock('../world', () => ({
  getNearestBlocks,
}))

vi.mock('./world-interactions', () => ({
  breakBlockAt,
  pickupNearbyItems,
  tillAndSow,
}))

function createCropBlock(name: string, x: number, y: number, z: number, age: number) {
  return {
    name,
    position: new Vec3(x, y, z),
    getProperties: () => ({ age }),
  }
}

function createMineflayerStub(inventoryItems: Array<{ name: string, count: number }>) {
  return {
    bot: {
      entity: { position: new Vec3(0, 64, 0) },
      inventory: { items: () => inventoryItems },
      chat: vi.fn(),
    },
  } as any
}

describe('harvestCrops', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('harvests mature crops and replants with available seeds', async () => {
    const inventoryItems = [{ name: 'wheat_seeds', count: 5 }]
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearestBlocks.mockReturnValue([
      createCropBlock('wheat', 3, 64, 2, 7),
      createCropBlock('wheat', 4, 64, 2, 7),
    ])

    goToPosition.mockResolvedValue({ ok: true })
    breakBlockAt.mockResolvedValue(undefined)
    pickupNearbyItems.mockResolvedValue(undefined)
    tillAndSow.mockResolvedValue(undefined)

    const result = await harvestCrops(mineflayer, 32, 16)

    expect(result.ok).toBe(true)
    expect(result.collected).toBe(2)
    expect(result.replanted).toBe(2)
    expect(breakBlockAt).toHaveBeenCalledTimes(2)
    expect(tillAndSow).toHaveBeenCalledTimes(2)
  })

  it('skips immature crops', async () => {
    const mineflayer = createMineflayerStub([])

    getNearestBlocks.mockReturnValue([
      createCropBlock('wheat', 3, 64, 2, 3),
      createCropBlock('carrots', 4, 64, 2, 5),
    ])

    const result = await harvestCrops(mineflayer, 32, 16)

    expect(result.ok).toBe(false)
    expect(result.collected).toBe(0)
    expect(breakBlockAt).not.toHaveBeenCalled()
  })

  it('returns false when no crops found', async () => {
    const mineflayer = createMineflayerStub([])

    getNearestBlocks.mockReturnValue([])

    const result = await harvestCrops(mineflayer, 32, 16)

    expect(result.ok).toBe(false)
    expect(result.collected).toBe(0)
    expect(result.replanted).toBe(0)
  })

  it('harvests without replanting when no seeds available', async () => {
    const mineflayer = createMineflayerStub([])

    getNearestBlocks.mockReturnValue([
      createCropBlock('wheat', 3, 64, 2, 7),
    ])

    goToPosition.mockResolvedValue({ ok: true })
    breakBlockAt.mockResolvedValue(undefined)
    pickupNearbyItems.mockResolvedValue(undefined)

    const result = await harvestCrops(mineflayer, 32, 16)

    expect(result.ok).toBe(true)
    expect(result.collected).toBe(1)
    expect(result.replanted).toBe(0)
    expect(tillAndSow).not.toHaveBeenCalled()
  })

  it('handles beetroots with maturity age 3', async () => {
    const inventoryItems = [{ name: 'beetroot_seeds', count: 3 }]
    const mineflayer = createMineflayerStub(inventoryItems)

    getNearestBlocks.mockReturnValue([
      createCropBlock('beetroots', 5, 64, 5, 3),
    ])

    goToPosition.mockResolvedValue({ ok: true })
    breakBlockAt.mockResolvedValue(undefined)
    pickupNearbyItems.mockResolvedValue(undefined)
    tillAndSow.mockResolvedValue(undefined)

    const result = await harvestCrops(mineflayer, 32, 16)

    expect(result.ok).toBe(true)
    expect(result.collected).toBe(1)
    expect(tillAndSow).toHaveBeenCalledWith(expect.anything(), 5, 63, 5, 'beetroot_seeds')
  })
})
