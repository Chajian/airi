import type { AutoMode } from '../../composables/config'
import type { AutonomyStatus, AutonomyTickPayload } from './types'

interface AutonomyControllerOptions {
  mode: AutoMode
  tickMs: number
  cooldownMs: number
  maxActionsPerCycle: number
  startDelayMs?: number
  onTick: (payload: AutonomyTickPayload) => Promise<void> | void
  onError?: (error: Error) => void
}

const SAFE_DEFAULT_MODE: Exclude<AutoMode, 'off'> = 'safe'

export class AutonomyController {
  private mode: AutoMode
  private enabled: boolean
  private timer: NodeJS.Timeout | null = null
  private startupTimer: NodeJS.Timeout | null = null
  private inFlight = false
  private lastTickAt: number | null = null

  constructor(private readonly options: AutonomyControllerOptions) {
    this.mode = options.mode
    this.enabled = options.mode !== 'off'
  }

  public start(): void {
    if (this.timer)
      return

    this.timer = setInterval(() => {
      void this.tick()
    }, this.options.tickMs)

    if (this.enabled)
      this.scheduleStartupTick()
  }

  public stop(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (!this.timer)
      return

    clearInterval(this.timer)
    this.timer = null
  }

  public enable(mode: Exclude<AutoMode, 'off'> = SAFE_DEFAULT_MODE): AutonomyStatus {
    this.mode = mode
    this.enabled = true
    if (this.timer) {
      if (this.lastTickAt === null)
        this.scheduleStartupTick()
      else
        void this.tick()
    }
    return this.getStatus()
  }

  public disable(): AutonomyStatus {
    this.enabled = false
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    return this.getStatus()
  }

  public setMode(mode: AutoMode): AutonomyStatus {
    if (mode === 'off')
      return this.disable()

    return this.enable(mode)
  }

  public requestTick(options?: {
    reason?: AutonomyTickPayload['reason']
    ignoreCooldown?: boolean
  }): boolean {
    if (!this.enabled || this.mode === 'off' || this.inFlight)
      return false

    const now = Date.now()
    if (!options?.ignoreCooldown && this.lastTickAt !== null && now - this.lastTickAt < this.options.cooldownMs)
      return false

    void this.emitTick(now, options?.reason ?? 'autonomy_tick')
    return true
  }

  public getStatus(now = Date.now()): AutonomyStatus {
    let nextTickInMs: number | null = null

    if (this.enabled && this.timer) {
      if (this.lastTickAt === null)
        nextTickInMs = this.options.tickMs
      else
        nextTickInMs = Math.max(0, this.options.tickMs - (now - this.lastTickAt))
    }

    return {
      mode: this.mode,
      enabled: this.enabled,
      running: this.timer !== null,
      inFlight: this.inFlight,
      tickMs: this.options.tickMs,
      cooldownMs: this.options.cooldownMs,
      maxActionsPerCycle: this.options.maxActionsPerCycle,
      lastTickAt: this.lastTickAt,
      nextTickInMs,
    }
  }

  private async tick(): Promise<void> {
    if (!this.enabled || this.mode === 'off')
      return

    if (this.inFlight)
      return

    const now = Date.now()
    if (this.lastTickAt !== null && now - this.lastTickAt < this.options.cooldownMs)
      return

    await this.emitTick(now, 'autonomy_tick')
  }

  private scheduleStartupTick(): void {
    if (!this.enabled || this.mode === 'off' || this.lastTickAt !== null)
      return

    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }

    const delayMs = Math.max(0, this.options.startDelayMs ?? 0)
    if (delayMs === 0) {
      void this.tick()
      return
    }

    this.startupTimer = setTimeout(() => {
      this.startupTimer = null
      void this.tick()
    }, delayMs)
  }

  private async emitTick(now: number, reason: AutonomyTickPayload['reason']): Promise<void> {
    this.inFlight = true
    this.lastTickAt = now
    try {
      await this.options.onTick({
        reason,
        mode: this.mode,
        tickMs: this.options.tickMs,
        cooldownMs: this.options.cooldownMs,
        maxActionsPerCycle: this.options.maxActionsPerCycle,
        triggeredAt: now,
      })
    }
    catch (err) {
      this.options.onError?.(err as Error)
    }
    finally {
      this.inFlight = false
    }
  }
}
