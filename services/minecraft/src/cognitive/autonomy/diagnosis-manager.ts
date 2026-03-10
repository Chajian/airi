import type { BotEvent } from '../types'
import type { BaseState } from './base-manager'
import type { MissionState, SafetyState, WatchdogState } from './mission-manager'
import type { OptimizerState } from './optimizer'
import type { StrategyState } from './strategy-registry'
import type { SurvivalState } from './survival-manager'

interface DiagnosisActionQueueSnapshot {
  executing: null | {
    tool: string
    startedAt?: number
  }
  counts: {
    total: number
    executing: number
    pending: number
  }
}

export interface AutonomyDiagnosis {
  generatedAt: number
  trigger: 'autonomy_tick' | 'autonomy_recovery_tick'
  severity: 'critical' | 'high' | 'medium' | 'low'
  rootCause: string
  summary: string
  evidence: string[]
  recommendations: string[]
  suggestedTemplate: string | null
  signature: string
}

export interface AutonomyDiagnosisDecision {
  diagnosis: AutonomyDiagnosis
  shouldReflectWithLlm: boolean
}

interface ObserveInput {
  event: BotEvent
  mission: MissionState
  watchdog: WatchdogState
  safety: SafetyState
  optimizer: OptimizerState
  strategy: StrategyState
  base: BaseState
  survival: SurvivalState
  actionQueue: DiagnosisActionQueueSnapshot
}

const DIAGNOSIS_INTERVAL_MS = 55_000
const LLM_REFLECTION_INTERVAL_MS = 180_000

function truncate(value: unknown, max = 160): string {
  const normalized = typeof value === 'string' ? value : String(value ?? '')
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}...`
}

function isAutonomyDiagnosisEvent(event: BotEvent): event is BotEvent & {
  type: 'system_alert'
  payload: { reason: 'autonomy_tick' | 'autonomy_recovery_tick' }
} {
  if (event.type !== 'system_alert')
    return false

  const reason = (event.payload as { reason?: string } | undefined)?.reason
  return reason === 'autonomy_tick' || reason === 'autonomy_recovery_tick'
}

export class AutonomyDiagnosisManager {
  private lastDiagnosisAt = 0
  private lastDiagnosisSignature: string | null = null
  private lastReflectionAt = 0

  public observe(input: ObserveInput): AutonomyDiagnosisDecision | null {
    if (!isAutonomyDiagnosisEvent(input.event))
      return null

    const diagnosis = this.buildDiagnosis(input, input.event.payload.reason)
    const signatureChanged = diagnosis.signature !== this.lastDiagnosisSignature
    const now = diagnosis.generatedAt
    const shouldEmit = this.lastDiagnosisAt === 0
      || signatureChanged
      || diagnosis.trigger === 'autonomy_recovery_tick'
      || now - this.lastDiagnosisAt >= DIAGNOSIS_INTERVAL_MS

    if (!shouldEmit)
      return null

    this.lastDiagnosisAt = now
    this.lastDiagnosisSignature = diagnosis.signature

    return {
      diagnosis,
      shouldReflectWithLlm: diagnosis.trigger === 'autonomy_recovery_tick'
        || diagnosis.severity === 'critical'
        || diagnosis.severity === 'high'
        || signatureChanged
        || now - this.lastReflectionAt >= LLM_REFLECTION_INTERVAL_MS,
    }
  }

  public noteReflection(): void {
    this.lastReflectionAt = Date.now()
  }

  private buildDiagnosis(
    input: ObserveInput,
    trigger: AutonomyDiagnosis['trigger'],
  ): AutonomyDiagnosis {
    const now = Date.now()
    const topFailure = input.optimizer.failures[0]
    const queueTool = input.actionQueue.executing?.tool ?? 'none'

    let severity: AutonomyDiagnosis['severity'] = 'low'
    let rootCause = 'steady_progression'
    let summary = `Mission ${input.mission.nextStepId} is progressing without a dominant blocker.`
    let evidence = [
      `mission=${input.mission.nextStepId}`,
      `queue=${queueTool}/${input.actionQueue.counts.total}`,
      `reward=${input.optimizer.telemetry.reward.total}`,
    ]
    let recommendations = [
      'Keep the current deterministic mission template active.',
      'Only escalate if reward drops or the watchdog turns stuck.',
    ]
    let suggestedTemplate: string | null = input.mission.templatePatternId

    if (input.safety.deathLoopSuspected) {
      severity = 'critical'
      rootCause = 'death_loop'
      summary = 'Recent deaths indicate the bot is stuck in a respawn or unsafe re-entry loop.'
      evidence = [
        truncate(input.safety.reason),
        `recentDeaths=${input.safety.recentDeaths}`,
        `recoveryPhase=${input.survival.recoveryPhase}`,
      ]
      recommendations = [
        'Stabilize immediately after respawn before resuming missions.',
        'Return to base or rebootstrap instead of chasing the previous objective.',
      ]
      suggestedTemplate = 'survival.death_loop_stabilize'
    }
    else if (input.safety.status === 'critical') {
      severity = 'critical'
      rootCause = 'critical_survival_pressure'
      summary = 'Survival pressure is stronger than mission progression right now.'
      evidence = [
        truncate(input.safety.reason),
        `health=${input.safety.health}`,
        `food=${input.safety.food}`,
      ]
      recommendations = [
        'Interrupt risky movement and recover health or hunger first.',
        'Prefer one bounded retreat or consume action over mission work.',
      ]
      suggestedTemplate = 'survival.cover_heal_recover'
    }
    else if (input.watchdog.queueStalled || input.watchdog.status === 'stuck') {
      severity = 'high'
      rootCause = 'control_queue_stall'
      summary = 'The active control action is stalling and blocking autonomy throughput.'
      evidence = [
        truncate(input.watchdog.reason),
        `executing=${queueTool}`,
        `pending=${input.actionQueue.counts.pending}`,
      ]
      recommendations = [
        'Do not enqueue new control actions while one is still executing.',
        'Replace repeated long path attempts with bounded recovery or backoff.',
      ]
      suggestedTemplate = input.mission.nextStepId === 'collect_logs'
        ? 'resource.log_search_backoff'
        : 'survival.return_to_safe_base'
    }
    else if (topFailure) {
      severity = topFailure.priority === 'critical'
        ? 'critical'
        : topFailure.priority === 'high'
          ? 'high'
          : topFailure.priority === 'medium'
            ? 'medium'
            : 'low'
      rootCause = topFailure.id
      summary = `Optimizer currently sees ${topFailure.id} as the main blocker.`
      evidence = [
        truncate(topFailure.evidence),
        `occurrences=${topFailure.occurrences}`,
        `mission=${input.mission.nextStepId}`,
      ]
      recommendations = [
        `Bias behavior toward ${topFailure.id} recovery instead of broad progression.`,
        'Use the highest-confidence deterministic fallback before retrying the same mission step.',
      ]
      suggestedTemplate = input.optimizer.nextTask?.suggestedPatterns?.[0] ?? input.mission.templatePatternId
    }
    else if (!input.base.isReady && input.survival.mode === 'shelter_recovery') {
      severity = 'medium'
      rootCause = 'base_not_ready'
      summary = 'The bot has a base anchor but the minimal shelter stack is still incomplete.'
      evidence = [
        truncate(input.base.reason),
        truncate(input.survival.reason),
        `bed=${input.base.hasBed},chest=${input.base.hasChest},furnace=${input.base.hasFurnace}`,
      ]
      recommendations = [
        'Finish bed or support blocks before resuming wider gathering.',
        'Keep action radius local until the base is survivable at night.',
      ]
      suggestedTemplate = 'base.basic_shelter_setup'
    }
    else if (input.mission.nextStepId === 'collect_logs' && queueTool === 'goToCoordinate') {
      severity = 'medium'
      rootCause = 'wood_search_navigation'
      summary = 'Wood progression is currently dominated by navigation rather than log collection.'
      evidence = [
        truncate(input.mission.reason),
        `executing=${queueTool}`,
        `survival=${input.survival.mode}`,
      ]
      recommendations = [
        'Prefer visible or close log targets before expanding the scan origin.',
        'Back off after repeated stagnation instead of chaining more waypoints.',
      ]
      suggestedTemplate = 'resource.collect_logs_local_scan'
    }

    const signature = JSON.stringify([
      trigger,
      rootCause,
      severity,
      input.mission.nextStepId,
      input.watchdog.status,
      input.safety.status,
      input.survival.mode,
      queueTool,
      topFailure?.id ?? null,
      suggestedTemplate,
    ])

    return {
      generatedAt: now,
      trigger,
      severity,
      rootCause,
      summary,
      evidence,
      recommendations,
      suggestedTemplate,
      signature,
    }
  }
}
