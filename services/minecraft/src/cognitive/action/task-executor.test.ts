import { describe, expect, it, vi } from 'vitest'

import { TaskExecutor } from './task-executor'

describe('TaskExecutor', () => {
  it('treats explicit ok=false action results as failures instead of completed actions', async () => {
    const logger = {
      log: vi.fn(),
      error: vi.fn(),
      withError: vi.fn(),
    } as any
    logger.withError.mockReturnValue(logger)

    const executor: any = new TaskExecutor({ logger })
    await executor.initialize()
    executor.actionRegistry.performAction = vi.fn(async () => ({
      ok: false,
      reason: 'noPath',
      message: 'No path to the goal',
    }))

    const completed = vi.fn()
    const failed = vi.fn()
    const cancelled = vi.fn()
    executor.on('action:completed', completed)
    executor.on('action:failed', failed)
    executor.on('action:cancelled', cancelled)

    await expect(executor.executeActionWithResult({
      tool: 'goToCoordinate',
      params: { x: 1, y: 64, z: 1, closeness: 2 },
    })).rejects.toThrow(/No path to the goal/)

    expect(completed).not.toHaveBeenCalled()
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({
      action: expect.objectContaining({
        tool: 'goToCoordinate',
      }),
      error: expect.any(Error),
    }))
  })

  it('treats explicit interrupted results as cancellations instead of failures', async () => {
    const logger = {
      log: vi.fn(),
      error: vi.fn(),
      withError: vi.fn(),
    } as any
    logger.withError.mockReturnValue(logger)

    const executor: any = new TaskExecutor({ logger })
    await executor.initialize()
    executor.actionRegistry.performAction = vi.fn(async () => ({
      ok: false,
      reason: 'interrupted',
      message: 'Path was stopped',
    }))

    const completed = vi.fn()
    const failed = vi.fn()
    const cancelled = vi.fn()
    executor.on('action:completed', completed)
    executor.on('action:failed', failed)
    executor.on('action:cancelled', cancelled)

    await expect(executor.executeActionWithResult({
      tool: 'goToCoordinate',
      params: { x: 1, y: 64, z: 1, closeness: 2 },
    })).resolves.toMatchObject({
      ok: false,
      reason: 'interrupted',
    })

    expect(completed).not.toHaveBeenCalled()
    expect(failed).not.toHaveBeenCalled()
    expect(cancelled).toHaveBeenCalledWith(expect.objectContaining({
      action: expect.objectContaining({
        tool: 'goToCoordinate',
      }),
      error: expect.any(Error),
    }))
  })
})
