import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'
import { Vec3 } from 'vec3'

import { ReflexManager } from './reflex-manager'

function createLogger() {
  const logger = {
    log: vi.fn(),
    error: vi.fn(),
    withError: vi.fn(),
    withFields: vi.fn(),
  } as any
  logger.withError.mockReturnValue(logger)
  logger.withFields.mockReturnValue(logger)
  return logger
}

describe('ReflexManager', () => {
  it('records recent task activity from action lifecycle events', () => {
    vi.useFakeTimers()
    try {
      const eventBus = {
        subscribe: vi.fn(() => () => {}),
        emitChild: vi.fn(),
      } as any
      const taskExecutor = new EventEmitter() as any
      const manager = new ReflexManager({
        eventBus,
        taskExecutor,
        logger: createLogger(),
      })

      const bot = {
        bot: {
          entity: {
            position: new Vec3(0, 64, 0),
          },
        },
      } as any

      manager.init(bot)

      vi.setSystemTime(new Date('2026-03-10T14:40:00.000Z'))
      taskExecutor.emit('action:started', { action: { tool: 'goToCoordinate' } })
      expect(manager.getContextSnapshot().autonomy.lastTaskActivityAt).toBe(Date.now())

      vi.setSystemTime(new Date('2026-03-10T14:40:12.000Z'))
      taskExecutor.emit('action:completed', { action: { tool: 'goToCoordinate' } })
      expect(manager.getContextSnapshot().autonomy.lastTaskActivityAt).toBe(Date.now())

      manager.destroy()
    }
    finally {
      vi.useRealTimers()
    }
  })
})
