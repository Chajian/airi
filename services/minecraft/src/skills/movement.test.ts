import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Vec3 } from 'vec3'

const { patchedGoto } = vi.hoisted(() => ({
  patchedGoto: vi.fn(),
}))

vi.mock('../utils/logger', () => ({
  useLogger: () => ({
    log: vi.fn(),
    withFields: () => ({ log: vi.fn() }),
  }),
}))

vi.mock('./base', () => ({
  log: vi.fn(),
}))

vi.mock('./patched-goto', () => ({
  patchedGoto,
}))

import { goToPosition } from './movement'

function createMineflayerStub() {
  return {
    allowCheats: false,
    bot: {
      entity: {
        position: new Vec3(0, 64, 0),
      },
      blockAt: vi.fn(() => ({ name: 'air' })),
    },
  } as any
}

describe('goToPosition', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('retries a transient interrupted navigation once', async () => {
    patchedGoto
      .mockResolvedValueOnce({
        ok: false,
        reason: 'interrupted',
        message: 'Path was stopped',
        startPos: { x: 0, y: 64, z: 0 },
        endPos: { x: 0, y: 64, z: 0 },
        distanceTraveled: 0,
        distanceToTarget: 12,
        elapsedMs: 1000,
        estimatedTimeMs: 1500,
        pathCost: 4,
      })
      .mockResolvedValueOnce({
        ok: true,
        reason: 'success',
        message: 'Reached the goal',
        startPos: { x: 0, y: 64, z: 0 },
        endPos: { x: 9, y: 76, z: 13 },
        distanceTraveled: 12,
        distanceToTarget: 0,
        elapsedMs: 2000,
        estimatedTimeMs: 1500,
        pathCost: 4,
      })

    const result = await goToPosition(createMineflayerStub(), 9, 76, 13, 2)

    expect(result).toMatchObject({
      ok: true,
      reason: 'success',
    })
    expect(patchedGoto).toHaveBeenCalledTimes(2)
  })
})
