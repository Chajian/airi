import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  pickupNearbyItems,
  getNearbyEntities,
} = vi.hoisted(() => ({
  pickupNearbyItems: vi.fn(),
  getNearbyEntities: vi.fn(),
}))

vi.mock('@moeru/std', () => ({
  sleep: vi.fn(async () => {}),
}))

vi.mock('./actions/world-interactions', () => ({
  pickupNearbyItems,
}))

vi.mock('./world', () => ({
  getNearbyEntities,
  getNearestEntityWhere: vi.fn(),
}))

vi.mock('./base', () => ({
  log: vi.fn(),
}))

vi.mock('./patched-goto', () => ({
  patchedGoto: vi.fn(),
}))

import { attackEntity } from './combat'

describe('combat.attackEntity', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('picks up nearby drops after killing an entity', async () => {
    const entity = {
      name: 'cow',
      position: { x: 1, y: 64, z: 1 },
    } as any

    getNearbyEntities
      .mockReturnValueOnce([entity])
      .mockReturnValueOnce([])

    const mineflayer = {
      once: vi.fn(),
      bot: {
        inventory: {
          items: () => [],
        },
        entity: {
          position: {
            distanceTo: () => 0,
          },
        },
        pvp: {
          attack: vi.fn(),
          stop: vi.fn(),
        },
        equip: vi.fn(),
      },
    } as any

    const ok = await attackEntity(mineflayer, entity, true)

    expect(ok).toBe(true)
    expect(mineflayer.bot.pvp.attack).toHaveBeenCalledWith(entity)
    expect(mineflayer.bot.pvp.stop).toHaveBeenCalled()
    expect(pickupNearbyItems).toHaveBeenCalledWith(mineflayer, 6)
  })
})
