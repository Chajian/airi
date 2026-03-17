import { Vec3 } from 'vec3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { stripMine } from './strip-mine'

const {
  breakBlockAt,
  goToPosition,
  pickupNearbyItems,
  getInventoryCounts,
  shouldPlaceTorch,
} = vi.hoisted(() => ({
  breakBlockAt: vi.fn(),
  goToPosition: vi.fn(),
  pickupNearbyItems: vi.fn(),
  getInventoryCounts: vi.fn(),
  shouldPlaceTorch: vi.fn(),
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
  getInventoryCounts,
  shouldPlaceTorch,
}))

vi.mock('./world-interactions', () => ({
  pickupNearbyItems,
}))

function createMineflayerStub(opts: {
  items?: Array<{ name: string, count: number }>
  position?: Vec3
  yaw?: number
  blocks?: Map<string, { name: string, boundingBox: string }>
}) {
  const {
    items = [{ name: 'stone_pickaxe', count: 1 }],
    position = new Vec3(0, 16, 0),
    yaw = Math.PI, // facing north
    blocks = new Map(),
  } = opts

  // Default: fill with stone and air
  for (let x = -5; x <= 40; x++) {
    for (let z = -40; z <= 5; z++) {
      for (let y = 12; y <= 20; y++) {
        const key = `${x},${y},${z}`
        if (!blocks.has(key)) {
          if (y < 16) blocks.set(key, { name: 'stone', boundingBox: 'block' })
          else blocks.set(key, { name: 'air', boundingBox: 'empty' })
        }
      }
    }
  }

  const inventorySlots = new Array(46).fill(null)

  return {
    bot: {
      entity: {
        position,
        yaw,
      },
      inventory: {
        items: () => items,
        slots: inventorySlots,
        inventoryStart: 9,
        inventoryEnd: 45,
      },
      blockAt: vi.fn((pos: Vec3) => {
        const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`
        return blocks.get(key) ?? { name: 'air', boundingBox: 'empty' }
      }),
      chat: vi.fn(),
      equip: vi.fn(),
      placeBlock: vi.fn(),
      lookAt: vi.fn(),
    },
  } as any
}

describe('stripMine', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    goToPosition.mockResolvedValue({ ok: true, reason: 'success', message: 'Reached' })
    getInventoryCounts.mockReturnValue({})
    shouldPlaceTorch.mockReturnValue(false)
  })

  it('returns ok=false when no pickaxe is available', async () => {
    const mineflayer = createMineflayerStub({ items: [] })

    const result = await stripMine(mineflayer, {
      targetOreNames: ['coal_ore', 'deepslate_coal_ore'],
      targetY: 16,
      maxTunnelLength: 8,
    })

    expect(result.ok).toBe(false)
    expect(result.tunnelLength).toBe(0)
  })

  it('digs a tunnel of the specified length', async () => {
    const blocks = new Map<string, { name: string, boundingBox: string }>()
    // Fill the tunnel path with stone
    for (let z = -20; z <= 5; z++) {
      for (let y = 12; y <= 20; y++) {
        for (let x = -3; x <= 3; x++) {
          const key = `${x},${y},${z}`
          if (y <= 15) blocks.set(key, { name: 'stone', boundingBox: 'block' })
          else blocks.set(key, { name: 'air', boundingBox: 'empty' })
        }
      }
    }
    // Solid tunnel: feet+head level = stone
    for (let z = -10; z <= 0; z++) {
      blocks.set(`0,${16},${z}`, { name: 'stone', boundingBox: 'block' })
      blocks.set(`0,${17},${z}`, { name: 'stone', boundingBox: 'block' })
    }

    const mineflayer = createMineflayerStub({ blocks })

    const result = await stripMine(mineflayer, {
      targetOreNames: ['coal_ore'],
      targetY: 16,
      maxTunnelLength: 8,
      direction: 'north',
    })

    expect(result.tunnelLength).toBe(8)
    expect(result.ok).toBe(true)
    expect(breakBlockAt).toHaveBeenCalled()
    expect(goToPosition).toHaveBeenCalled()
  })

  it('stops when hazardous block is detected ahead', async () => {
    const blocks = new Map<string, { name: string, boundingBox: string }>()
    for (let z = -10; z <= 5; z++) {
      for (let y = 14; y <= 20; y++) {
        const key = `0,${y},${z}`
        if (y <= 15) blocks.set(key, { name: 'stone', boundingBox: 'block' })
        else blocks.set(key, { name: 'air', boundingBox: 'empty' })
      }
      // Left/right walls
      blocks.set(`-1,${16},${z}`, { name: 'stone', boundingBox: 'block' })
      blocks.set(`-1,${17},${z}`, { name: 'stone', boundingBox: 'block' })
      blocks.set(`1,${16},${z}`, { name: 'stone', boundingBox: 'block' })
      blocks.set(`1,${17},${z}`, { name: 'stone', boundingBox: 'block' })
    }

    // Tunnel with stone
    for (let z = -6; z <= 0; z++) {
      blocks.set(`0,${16},${z}`, { name: 'stone', boundingBox: 'block' })
      blocks.set(`0,${17},${z}`, { name: 'stone', boundingBox: 'block' })
    }

    // Put lava 2 blocks ahead in the path
    blocks.set('0,16,-3', { name: 'lava', boundingBox: 'empty' })

    const mineflayer = createMineflayerStub({ blocks })

    const result = await stripMine(mineflayer, {
      targetOreNames: ['coal_ore'],
      targetY: 16,
      maxTunnelLength: 10,
      direction: 'north',
    })

    // Should have stopped before reaching lava
    expect(result.tunnelLength).toBeLessThan(4)
  })

  it('mines target ores exposed in tunnel walls', async () => {
    const blocks = new Map<string, { name: string, boundingBox: string }>()
    for (let z = -10; z <= 5; z++) {
      for (let y = 14; y <= 20; y++) {
        for (let x = -3; x <= 3; x++) {
          const key = `${x},${y},${z}`
          if (y <= 15) blocks.set(key, { name: 'stone', boundingBox: 'block' })
          else blocks.set(key, { name: 'air', boundingBox: 'empty' })
        }
      }
    }

    // Tunnel with stone
    for (let z = -5; z <= 0; z++) {
      blocks.set(`0,${16},${z}`, { name: 'stone', boundingBox: 'block' })
      blocks.set(`0,${17},${z}`, { name: 'stone', boundingBox: 'block' })
      // Walls
      blocks.set(`-1,${16},${z}`, { name: 'stone', boundingBox: 'block' })
      blocks.set(`-1,${17},${z}`, { name: 'stone', boundingBox: 'block' })
      blocks.set(`1,${16},${z}`, { name: 'stone', boundingBox: 'block' })
      blocks.set(`1,${17},${z}`, { name: 'stone', boundingBox: 'block' })
    }

    // Place coal ore in left wall at step 2
    blocks.set('1,16,-2', { name: 'coal_ore', boundingBox: 'block' })
    // Place coal ore in right wall at step 3
    blocks.set('-1,17,-3', { name: 'coal_ore', boundingBox: 'block' })

    const mineflayer = createMineflayerStub({ blocks })

    // Simulate inventory changes after mining ores
    let callCount = 0
    getInventoryCounts.mockImplementation(() => {
      callCount++
      if (callCount > 2) return { coal: 2 }
      return {}
    })

    const result = await stripMine(mineflayer, {
      targetOreNames: ['coal_ore', 'deepslate_coal_ore'],
      targetY: 16,
      maxTunnelLength: 5,
      direction: 'north',
    })

    expect(result.oresFound).toBeGreaterThanOrEqual(2)
    expect(result.ok).toBe(true)
  })

  it('caps tunnel length at 64', async () => {
    const mineflayer = createMineflayerStub({})
    getInventoryCounts.mockReturnValue({})

    const result = await stripMine(mineflayer, {
      targetOreNames: ['diamond_ore'],
      targetY: 16,
      maxTunnelLength: 100,
    })

    // The tunnel length should be capped
    expect(result.tunnelLength).toBeLessThanOrEqual(64)
  })
})
