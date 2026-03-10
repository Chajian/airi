import type { AutoMode } from '../../composables/config'

export const AUTONOMY_TICK_SOURCE_ID = 'autonomy:tick'

export interface AutonomyTickPayload {
  reason: 'autonomy_tick' | 'autonomy_recovery_tick'
  mode: AutoMode
  tickMs: number
  cooldownMs: number
  maxActionsPerCycle: number
  triggeredAt: number
  recoveryAfterMs?: number
  giveUpReason?: string
}

export interface AutonomyStatus {
  mode: AutoMode
  enabled: boolean
  running: boolean
  inFlight: boolean
  tickMs: number
  cooldownMs: number
  maxActionsPerCycle: number
  lastTickAt: number | null
  nextTickInMs: number | null
}
