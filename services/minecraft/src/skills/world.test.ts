import { describe, expect, it } from 'vitest'
import { Vec3 } from 'vec3'

import { getNearestFreeSpace } from './world'

describe('getNearestFreeSpace', () => {
  it('does not return the block occupied by the bot body', () => {
    const occupiedFeet = new Vec3(2, 72, 48)
    const candidate = new Vec3(3, 72, 48)
    const airBlocks = [occupiedFeet, candidate]
    const blockAt = (pos: Vec3) => {
      if (pos.y === 71)
        return { name: 'grass_block', drops: [{}], diggable: true }
      if (airBlocks.some(block => block.x === pos.x && block.y === pos.y && block.z === pos.z))
        return { name: 'air', drops: [], diggable: false }
      return { name: 'stone', drops: [{}], diggable: true }
    }

    const result = getNearestFreeSpace({
      bot: {
        entity: {
          position: new Vec3(2.5, 72, 48.5),
        },
        findBlocks: () => airBlocks,
        blockAt,
      },
    } as never)

    expect(result).toEqual(candidate)
  })
})
