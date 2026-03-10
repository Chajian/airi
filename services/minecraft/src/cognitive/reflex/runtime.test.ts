import { describe, expect, it, vi } from 'vitest'
import { Vec3 } from 'vec3'

import { ReflexRuntime } from './runtime'

function createLogger() {
  const logger = {
    log: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    withError: vi.fn(),
  } as any
  logger.withError.mockReturnValue(logger)
  return logger
}

describe('ReflexRuntime', () => {
  it('expires short assist follow leases back to independent state', () => {
    vi.useFakeTimers()
    try {
      const runtime = new ReflexRuntime({ logger: createLogger() })
      const bot = {
        bot: {
          username: 'AIRI',
          entity: {
            position: new Vec3(0, 64, 0),
          },
          players: {},
          time: { timeOfDay: 1000 },
          isRaining: false,
        },
      } as any

      vi.setSystemTime(new Date('2026-03-10T15:00:00.000Z'))
      runtime.setAutoFollowTarget('BlackSnick', 2, 5_000)
      expect(runtime.getContext().getSnapshot().autonomy.followPlayer).toBe('BlackSnick')

      vi.setSystemTime(new Date('2026-03-10T15:00:06.000Z'))
      runtime.tick(bot, 0)

      expect(runtime.getContext().getSnapshot().autonomy.followPlayer).toBeNull()
      expect(runtime.getContext().getSnapshot().autonomy.followActive).toBe(false)
    }
    finally {
      vi.useRealTimers()
    }
  })
})
