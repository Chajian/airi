import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AutonomyController } from './controller'

describe('AutonomyController', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-09T10:00:00.000Z'))
  })

  it('allows an immediate recovery tick even during cooldown when requested explicitly', async () => {
    const onTick = vi.fn(async () => undefined)
    const controller = new AutonomyController({
      mode: 'safe',
      tickMs: 60000,
      cooldownMs: 10000,
      maxActionsPerCycle: 2,
      onTick,
    })

    controller.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(onTick).toHaveBeenCalledTimes(1)

    const requested = controller.requestTick({
      reason: 'autonomy_recovery_tick',
      ignoreCooldown: true,
    })

    expect(requested).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(onTick).toHaveBeenCalledTimes(2)
    const secondPayload = (onTick.mock.calls[1] as any[] | undefined)?.[0]
    expect(secondPayload).toMatchObject({ reason: 'autonomy_recovery_tick' })
    controller.stop()
  })

  it('rejects immediate ticks while a tick is already in flight', () => {
    const onTick = vi.fn<(_: any) => Promise<void>>(() => new Promise<void>(() => {}))
    const controller = new AutonomyController({
      mode: 'safe',
      tickMs: 60000,
      cooldownMs: 10000,
      maxActionsPerCycle: 2,
      onTick,
    })

    controller.start()

    const requested = controller.requestTick({
      reason: 'autonomy_recovery_tick',
      ignoreCooldown: true,
    })

    expect(requested).toBe(false)
    expect(onTick).toHaveBeenCalledTimes(1)
    controller.stop()
  })

  it('delays the initial autonomy tick when startDelayMs is configured', async () => {
    const onTick = vi.fn(async () => undefined)
    const controller = new AutonomyController({
      mode: 'safe',
      tickMs: 60000,
      cooldownMs: 10000,
      maxActionsPerCycle: 2,
      startDelayMs: 5000,
      onTick,
    })

    controller.start()
    await vi.advanceTimersByTimeAsync(4999)
    expect(onTick).toHaveBeenCalledTimes(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(onTick).toHaveBeenCalledTimes(1)
    controller.stop()
  })
})
