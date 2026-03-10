import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Vec3 } from 'vec3'

import * as skills from '../../skills'
import { breakBlockAt } from '../../skills/actions/world-interactions'
import { actionsList } from './llm-actions'

vi.mock('../../skills/actions/world-interactions', () => ({
  activateNearestBlock: vi.fn(),
  breakBlockAt: vi.fn(async () => true),
  placeBlock: vi.fn(),
}))

vi.mock('../../skills/world', () => ({
  getNearestFreeSpace: vi.fn(() => new Vec3(4, 65, -2)),
}))

function getMineBlockAtAction() {
  const action = actionsList.find(item => item.name === 'mineBlockAt')
  if (!action)
    throw new Error('mineBlockAt action missing')
  return action
}

function getGoToCoordinateAction() {
  const action = actionsList.find(item => item.name === 'goToCoordinate')
  if (!action)
    throw new Error('goToCoordinate action missing')
  return action
}

describe('llm-actions mineBlockAt', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('allows expected torch when actual block is wall_torch', async () => {
    const mineBlockAtAction = getMineBlockAtAction()
    const mineflayer = {
      bot: {
        blockAt: vi.fn(() => ({ name: 'wall_torch' })),
      },
    } as any

    const perform = mineBlockAtAction.perform(mineflayer)
    const result = await perform(1, 2, 3, 'torch')

    expect(result).toContain('Mined block at (1, 2, 3)')
    expect(breakBlockAt).toHaveBeenCalledWith(mineflayer, 1, 2, 3)
  })

  it('rejects unrelated expected block types', async () => {
    const mineBlockAtAction = getMineBlockAtAction()
    const mineflayer = {
      bot: {
        blockAt: vi.fn(() => ({ name: 'oak_log' })),
      },
    } as any

    const perform = mineBlockAtAction.perform(mineflayer)
    await expect(perform(1, 2, 3, 'torch')).rejects.toThrow(/Block type mismatch/i)
    expect(breakBlockAt).not.toHaveBeenCalled()
  })

  it('exposes skip tool with stable return value', async () => {
    const skipAction = actionsList.find(item => item.name === 'skip')
    expect(skipAction).toBeDefined()

    const perform = skipAction!.perform({} as any)
    expect(perform()).toBe('Skipped turn')
  })

  it('places blocks at the nearest free space instead of the raw player position', async () => {
    const placeAction = actionsList.find(item => item.name === 'placeHere')
    expect(placeAction).toBeDefined()

    const mineflayer = {
      bot: {
        entity: {
          position: new Vec3(0, 64, 0),
        },
      },
    } as any

    const perform = placeAction!.perform(mineflayer)
    const result = await perform('furnace')

    expect(result).toBe('Placed [furnace] here')
    const { placeBlock } = await import('../../skills/actions/world-interactions')
    expect(placeBlock).toHaveBeenCalledWith(mineflayer, 'furnace', 4, 65, -2)
  })

  it('returns interrupted when placeHere is called without a bot entity', async () => {
    const placeAction = actionsList.find(item => item.name === 'placeHere')
    expect(placeAction).toBeDefined()

    const { getNearestFreeSpace } = await import('../../skills/world')
    ;(getNearestFreeSpace as any).mockReturnValueOnce(null)

    const perform = placeAction!.perform({ bot: {} } as any)
    const result = await perform('furnace')

    expect(result).toMatchObject({
      ok: false,
      reason: 'interrupted',
    })
    const { placeBlock } = await import('../../skills/actions/world-interactions')
    expect(placeBlock).not.toHaveBeenCalled()
  })

  it('returns interrupted when goToCoordinate starts without a bot entity', async () => {
    const goToCoordinateAction = getGoToCoordinateAction()
    const perform = goToCoordinateAction.perform({ bot: {} } as any)

    const result = await perform(1, 64, 1, 2)

    expect(result).toMatchObject({
      ok: false,
      reason: 'interrupted',
      startPos: null,
      endPos: null,
    })
  })

  it('returns interrupted when bot disconnects before goToCoordinate completes', async () => {
    const goToCoordinateAction = getGoToCoordinateAction()
    const mineflayer = {
      bot: {
        entity: {
          position: new Vec3(0, 64, 0),
        },
      },
    } as any

    const goToPositionSpy = vi.spyOn(skills, 'goToPosition').mockImplementation(async () => {
      delete mineflayer.bot.entity
      return {
        ok: true,
        reason: 'success',
        message: 'arrived',
        startPos: { x: 0, y: 64, z: 0 },
        endPos: { x: 1, y: 64, z: 1 },
        distanceTraveled: 2,
        distanceToTarget: 0,
        elapsedMs: 25,
        estimatedTimeMs: 25,
        pathCost: 1,
      } as any
    })

    const perform = goToCoordinateAction.perform(mineflayer)
    const result = await perform(1, 64, 1, 2)

    expect(result).toMatchObject({
      ok: false,
      reason: 'interrupted',
      startPos: { x: 0, y: 64, z: 0 },
      endPos: null,
    })
    expect(goToPositionSpy).toHaveBeenCalledOnce()
    goToPositionSpy.mockRestore()
  })
})
