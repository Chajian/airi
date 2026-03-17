import { Vec3 } from 'vec3'
import { describe, expect, it, vi } from 'vitest'

const { getNearestBlocks } = vi.hoisted(() => ({
  getNearestBlocks: vi.fn(),
}))

vi.mock('../world', () => ({
  getNearestBlocks,
}))

import { findTreeApproachPosition, isWithinTreeCandidateZone, selectTreeBaseCandidates } from './tree-base-selector'

function createLog(name: string, x: number, y: number, z: number) {
  return {
    name,
    position: new Vec3(x, y, z),
  }
}

function createMineflayerStub() {
  const world = new Map<string, { name: string, boundingBox: string }>()

  const setBlock = (x: number, y: number, z: number, name: string, boundingBox = 'block') => {
    world.set(`${x},${y},${z}`, { name, boundingBox })
  }

  for (let x = -32; x <= 32; x++) {
    for (let z = -32; z <= 32; z++) {
      setBlock(x, 67, z, 'stone')
      setBlock(x, 68, z, 'air', 'empty')
      setBlock(x, 69, z, 'air', 'empty')
    }
  }

  setBlock(6, 68, -3, 'oak_log')
  setBlock(6, 69, -3, 'oak_log')
  setBlock(6, 70, -3, 'oak_log')
  setBlock(6, 82, -3, 'oak_log')
  setBlock(10, 68, 4, 'oak_log')
  setBlock(10, 69, 4, 'oak_log')

  return {
    bot: {
      entity: {
        position: new Vec3(0, 68, 0),
      },
      blockAt: vi.fn((pos: Vec3) => world.get(`${pos.x},${pos.y},${pos.z}`) ?? { name: 'air', boundingBox: 'empty' }),
    },
  } as any
}

describe('tree-base-selector', () => {
  it('prefers reachable trunk bases over canopy blocks', () => {
    const mineflayer = createMineflayerStub()
    getNearestBlocks.mockReturnValue([
      createLog('oak_log', 6, 82, -3),
      createLog('oak_log', 6, 69, -3),
      createLog('oak_log', 6, 68, -3),
      createLog('oak_log', 10, 69, 4),
      createLog('oak_log', 10, 68, 4),
    ])

    const candidates = selectTreeBaseCandidates(mineflayer, 32)

    expect(candidates[0]?.baseBlock.position.toArray()).toEqual([6, 68, -3])
    expect(candidates[0]?.approachPosition?.toArray()).toEqual([7, 68, -3])
    expect(candidates[0]?.trunkHeightEstimate).toBeGreaterThanOrEqual(3)
  })

  it('computes a grounded approach position for canopy logs', () => {
    const mineflayer = createMineflayerStub()

    const approach = findTreeApproachPosition(mineflayer, createLog('oak_log', 6, 82, -3) as any)

    expect(approach?.toArray()).toEqual([7, 68, -3])
  })

  it('prefers the local surface over deeper cave floors', () => {
    const mineflayer = createMineflayerStub()
    mineflayer.bot.blockAt = vi.fn((pos: Vec3) => {
      if (pos.x === 13 && pos.z === -1 && pos.y === -15)
        return { name: 'stone', boundingBox: 'block' }
      if (pos.x === 13 && pos.z === -1 && pos.y === -14)
        return { name: 'air', boundingBox: 'empty' }
      if (pos.x === 13 && pos.z === -1 && pos.y === -13)
        return { name: 'air', boundingBox: 'empty' }
      if (pos.x === 14 && pos.z === -1 && pos.y === 9)
        return { name: 'stone', boundingBox: 'block' }
      if (pos.x === 14 && pos.z === -1 && pos.y === 10)
        return { name: 'air', boundingBox: 'empty' }
      if (pos.x === 14 && pos.z === -1 && pos.y === 11)
        return { name: 'air', boundingBox: 'empty' }
      return { name: 'air', boundingBox: 'empty' }
    })

    const approach = findTreeApproachPosition(mineflayer, createLog('oak_log', 13, 10, -1) as any)

    expect(approach?.toArray()).toEqual([14, 10, -1])
  })

  it('treats nearby failed zones as a whole-tree blacklist', () => {
    expect(isWithinTreeCandidateZone(
      { clusterCenter: new Vec3(-15, 68, -6) },
      [new Vec3(-14, 70, -5)],
    )).toBe(true)
  })
})
