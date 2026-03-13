import { Vec3 } from 'vec3'
import { describe, expect, it, vi } from 'vitest'

import { selectSurfaceEscapeCandidates } from './surface-escape-selector'

function createMineflayerStub() {
  const world = new Map<string, { name: string, boundingBox: string, position: Vec3 }>()

  const setBlock = (x: number, y: number, z: number, name: string, boundingBox = 'block') => {
    world.set(`${x},${y},${z}`, { name, boundingBox, position: new Vec3(x, y, z) })
  }

  for (let x = -32; x <= 32; x++) {
    for (let z = -32; z <= 32; z++) {
      setBlock(x, 20, z, 'stone')
      setBlock(x, 21, z, 'air', 'empty')
      setBlock(x, 22, z, 'air', 'empty')
      setBlock(x, 23, z, 'air', 'empty')
    }
  }

  setBlock(6, 42, 0, 'grass_block')
  setBlock(6, 43, 0, 'air', 'empty')
  setBlock(6, 44, 0, 'air', 'empty')
  setBlock(6, 45, 0, 'air', 'empty')

  setBlock(8, 44, 2, 'oak_leaves')
  setBlock(8, 45, 2, 'air', 'empty')
  setBlock(8, 46, 2, 'air', 'empty')
  setBlock(8, 47, 2, 'air', 'empty')

  return {
    bot: {
      entity: {
        position: new Vec3(0, 21, 0),
      },
      blockAt: vi.fn((pos: Vec3) => world.get(`${pos.x},${pos.y},${pos.z}`) ?? null),
    },
  } as any
}

describe('surface-escape-selector', () => {
  it('returns nearby surface stand positions that are above the bot', () => {
    const candidates = selectSurfaceEscapeCandidates(createMineflayerStub(), 12, { minGain: 6 })

    expect(candidates[0]?.standPosition.toArray()).toEqual([6, 43, 0])
    expect(candidates[0]?.verticalGain).toBe(22)
  })

  it('ignores unsafe leaf columns when picking a surface target', () => {
    const candidates = selectSurfaceEscapeCandidates(createMineflayerStub(), 12, { minGain: 6 })

    expect(candidates.some(candidate => candidate.surfaceBlock.name.includes('leaves'))).toBe(false)
  })
})
