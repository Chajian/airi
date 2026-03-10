import { describe, expect, it } from 'vitest'

import { BaseManager } from './base-manager'

function createBot(options: {
  selfPos?: { x: number, y: number, z: number }
  blocks?: Array<{ x: number, y: number, z: number, name: string }>
  omitEntity?: boolean
  throwOnFindBlocks?: boolean
} = {}) {
  const blocks = options.blocks ?? []
  return {
    bot: {
      entity: options.omitEntity
        ? undefined
        : {
            position: {
              ...(options.selfPos ?? { x: 0, y: 64, z: 0 }),
            },
          },
      findBlocks: ({ matching }: any) => {
        if (options.throwOnFindBlocks)
          throw new Error('world not ready')

        return blocks
          .filter(block => matching({ name: block.name }))
          .map(block => ({ x: block.x, y: block.y, z: block.z }))
      },
      blockAt: (pos: { x: number, y: number, z: number }) => {
        const block = blocks.find(item => item.x === pos.x && item.y === pos.y && item.z === pos.z)
        return block ? { name: block.name, position: pos } : null
      },
    },
  } as any
}

describe('BaseManager', () => {
  it('discovers a nearby ready base from bed plus infrastructure blocks', () => {
    const manager = new BaseManager()
    const state = manager.refresh(createBot({
      selfPos: { x: 1, y: 64, z: 1 },
      blocks: [
        { x: 0, y: 64, z: 0, name: 'red_bed' },
        { x: 2, y: 64, z: 0, name: 'furnace' },
        { x: 0, y: 64, z: 2, name: 'chest' },
      ],
    }), { status: 'safe' })

    expect(state.anchor).toEqual({ x: 0, y: 64, z: 0 })
    expect(state.hasBed).toBe(true)
    expect(state.hasFurnace).toBe(true)
    expect(state.hasChest).toBe(true)
    expect(state.isReady).toBe(true)
    expect(state.isNearBase).toBe(true)
  })

  it('preserves last known state when runtime entity is unavailable', () => {
    const manager = new BaseManager()
    manager.refresh(createBot({
      selfPos: { x: 1, y: 64, z: 1 },
      blocks: [
        { x: 0, y: 64, z: 0, name: 'red_bed' },
        { x: 2, y: 64, z: 0, name: 'furnace' },
        { x: 0, y: 64, z: 2, name: 'chest' },
      ],
    }), { status: 'safe' })

    expect(() => manager.refresh(createBot({
      omitEntity: true,
      throwOnFindBlocks: true,
    }), { status: 'recovering' })).not.toThrow()

    const state = manager.getState()
    expect(state.anchor).toEqual({ x: 0, y: 64, z: 0 })
    expect(state.hasBed).toBe(true)
    expect(state.hasChest).toBe(true)
    expect(state.hasFurnace).toBe(true)
    expect(state.reason).toContain('runtime position unavailable')
  })
})
