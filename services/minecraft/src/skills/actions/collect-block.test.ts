import { Vec3 } from 'vec3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getNearestBlocks } = vi.hoisted(() => ({
  getNearestBlocks: vi.fn(),
}))

const { patchedGoto } = vi.hoisted(() => ({
  patchedGoto: vi.fn(),
}))

vi.mock('../../utils/logger', () => ({
  useLogger: () => ({
    log: vi.fn(),
    error: vi.fn(),
    withError: () => ({ error: vi.fn() }),
  }),
}))

vi.mock('../world', () => ({
  getNearestBlocks,
}))

vi.mock('../blocks', () => ({
  breakBlockAt: vi.fn(),
}))

vi.mock('../patched-goto', () => ({
  patchedGoto,
}))

vi.mock('./ensure', () => ({
  ensurePickaxe: vi.fn(),
}))

vi.mock('./world-interactions', () => ({
  pickupNearbyItems: vi.fn(),
}))

import { collectBlock } from './collect-block'

function createMineflayerStub() {
  return {
    bot: {
      entity: {
        position: new Vec3(0, 64, 0),
      },
      game: {
        gameMode: 'survival',
      },
      tool: {
        equipForBlock: vi.fn(async () => {}),
      },
      heldItem: {
        type: 1,
      },
      inventory: {
        emptySlotCount: () => 8,
      },
      registry: {
        blocksByName: {
          coal_ore: { id: 1 },
          deepslate_coal_ore: { id: 2 },
          iron_ore: { id: 3 },
          deepslate_iron_ore: { id: 4 },
          oak_log: { id: 5 },
        },
      },
      blockAt: vi.fn(() => null),
    },
  } as any
}

describe('collectBlock', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getNearestBlocks.mockReturnValue([])
    patchedGoto.mockResolvedValue({ ok: true, reason: 'success', message: 'ok' })
  })

  it('resolves coal item requests into mineable coal ore blocks', async () => {
    const mineflayer = createMineflayerStub()

    await collectBlock(mineflayer, 'coal', 1, 16)

    expect(getNearestBlocks).toHaveBeenCalledWith(mineflayer, ['coal_ore', 'deepslate_coal_ore'], 16)
  })

  it('resolves iron item requests into mineable iron ore blocks', async () => {
    const mineflayer = createMineflayerStub()

    await collectBlock(mineflayer, 'iron', 1, 16)

    expect(getNearestBlocks).toHaveBeenCalledWith(mineflayer, ['iron_ore', 'deepslate_iron_ore'], 16)
  })

  it('stops after bounded navigation failures instead of retrying forever', async () => {
    const mineflayer = createMineflayerStub()
    const block = {
      name: 'oak_log',
      position: new Vec3(2, 65, 2),
      canHarvest: vi.fn(() => true),
    }
    getNearestBlocks.mockReturnValue([block])
    patchedGoto.mockResolvedValue({ ok: false, reason: 'noPath', message: 'No path' })

    const collected = await collectBlock(mineflayer, 'oak_log', 3, 16)

    expect(collected).toBe(0)
    expect(patchedGoto).toHaveBeenCalledTimes(2)
  })
})
