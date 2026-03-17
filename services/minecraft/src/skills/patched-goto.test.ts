import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'
import { Vec3 } from 'vec3'

import { patchedGoto, suppressNextPathStop } from './patched-goto'

function createBot() {
  class BotStub extends EventEmitter {
    public entity = {
      position: new Vec3(0, 64, 0),
    }

    public pathfinder = {
      stop: vi.fn(() => {
        setTimeout(() => this.emit('path_stop'), 1)
      }),
      setGoal: vi.fn(),
    }
  }

  return new BotStub() as any
}

describe('patchedGoto', () => {
  it('ignores stale path_stop emitted by previous navigation cleanup', async () => {
    vi.useFakeTimers()

    try {
      const bot = createBot()
      suppressNextPathStop(bot)

      const secondRun = patchedGoto(bot, { heuristic: () => 2 })
      bot.emit('path_stop')
      await vi.advanceTimersByTimeAsync(0)

      let settled = false
      void secondRun.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)

      bot.emit('goal_reached')
      await vi.advanceTimersByTimeAsync(0)
      await expect(secondRun).resolves.toMatchObject({
        ok: true,
        reason: 'success',
      })
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('suppresses delayed path_stop after a settled navigation so the next run is not cancelled', async () => {
    vi.useFakeTimers()

    try {
      const bot = createBot()

      const firstRun = patchedGoto(bot, { heuristic: () => 2 })
      bot.emit('goal_reached')
      await vi.advanceTimersByTimeAsync(0)
      await expect(firstRun).resolves.toMatchObject({
        ok: true,
        reason: 'success',
      })

      const secondRun = patchedGoto(bot, { heuristic: () => 2 })
      bot.emit('path_stop')
      await vi.advanceTimersByTimeAsync(0)

      let settled = false
      void secondRun.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)

      bot.emit('goal_reached')
      await vi.advanceTimersByTimeAsync(0)
      await expect(secondRun).resolves.toMatchObject({
        ok: true,
        reason: 'success',
      })
    }
    finally {
      vi.useRealTimers()
    }
  })
})
