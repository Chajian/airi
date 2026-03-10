export type InstanceOwner = 'managed' | 'external' | 'none'

export type MonitorStatus = 'healthy' | 'monitor_error' | 'bot_unreachable' | 'stuck' | 'recovered'

export interface MonitorConfig {
  durationMinutes: number
  intervalSeconds: number
  stuckThreshold: number
  snapshotFailureThreshold: number
  snapshotTimeoutMs: number
  debugPort: number
  dryRunRestart: boolean
  fullSnapshot: boolean
  workspaceDir: string
  runlogDir: string
  reportPath: string
  summaryPath: string
  stateFilePath: string
  botCommand: string
}

export interface ManagedBotState {
  pid: number
  debugPort: number
  startedAt: string
  stdoutPath: string
  stderrPath: string
  command: string
  managedBy: 'runtime-monitor'
}

export interface CoordinateLike {
  x: number
  y: number
  z: number
}

export interface RuntimeSnapshot {
  now?: number
  self?: {
    pos?: CoordinateLike
    connected?: boolean
    health?: number
    food?: number
    heldItem?: null | string
    gameMode?: string
    isRaining?: boolean
    timeOfDay?: number
  }
  base?: {
    anchor?: CoordinateLike | null
    bedPos?: CoordinateLike | null
    chestPos?: CoordinateLike | null
    furnacePos?: CoordinateLike | null
    isReady?: boolean
    hasBed?: boolean
    hasChest?: boolean
    hasFurnace?: boolean
    isNearBase?: boolean
    distanceToBase?: number
    reason?: string
    updatedAt?: number
  }
  survival?: {
    mode?: string
    priority?: string
    shouldPauseMission?: boolean
    shouldReturnBase?: boolean
    shouldPauseAutonomy?: boolean
    suggestedTemplates?: string[]
    reason?: string
    updatedAt?: number
  }
  watchdog?: {
    status?: string
    idleForMs?: number
    queueStalled?: boolean
    executingTool?: null | string
    executingForMs?: null | number
    stuckCount?: number
    reason?: string
    shouldInterrupt?: boolean
    updatedAt?: number
  }
  safety?: {
    status?: string
    health?: number
    food?: number
    reason?: string
    updatedAt?: number
  }
  optimizer?: {
    telemetry?: {
      recent?: {
        progressionMoments?: number
      }
      lifetime?: Record<string, unknown>
    }
    failures?: Array<Record<string, unknown>>
    nextTask?: unknown
    summary?: string
    templates?: Array<{
      patternId?: string
      runs?: number
      successes?: number
      failures?: number
      neutral?: number
      successRate?: number
      lastOutcome?: string
      lastDetail?: string
      lastRunAt?: number
    }>
  }
  actionQueue?: {
    executing?: {
      id?: number
      tool?: string
      state?: string
    } | null
    pending?: unknown[]
    recent?: Array<{
      id?: number
      tool?: string
      state?: string
      finishedAt?: number
    }>
    counts?: {
      total?: number
      executing?: number
      pending?: number
    }
    updatedAt?: number
  }
  mission?: {
    stage?: string
    objective?: string
    reason?: string
    nextStepId?: string
    templatePatternId?: null | string
    nextStep?: string
    blockers?: string[]
    suggestedActions?: unknown[]
    recoveryHint?: string
    inventory?: Record<string, unknown>
    lastProgressAt?: null | number
    lastProgressReason?: null | string
    lastFailureReason?: null | string
    updatedAt?: number
  }
}

export interface ProgressFingerprint {
  missionStage: null | string
  missionStep: null | string
  templatePatternId: null | string
  progressionMoments: number
  lastSuccessfulActionId: number
  rawIron: number
  ironIngots: number
  cobblestone: number
  logs: number
  planks: number
  hasBed: boolean
  hasChest: boolean
  hasFurnace: boolean
  baseReady: boolean
}

export interface MonitorCounters {
  consecutiveMonitorErrors: number
  consecutiveStuck: number
  consecutiveNoProgress: number
  lastFingerprint: null | ProgressFingerprint
}

export interface EvaluationResult {
  status: MonitorStatus
  reason: string
  hasProgress: boolean
  counters: MonitorCounters
}

export interface RecoveryPlan {
  needed: boolean
  allowed: boolean
  dryRun: boolean
  action: 'none' | 'restart_managed_bot'
  reason: string
}

export interface RecoveryRecord {
  action: RecoveryPlan['action']
  dryRun: boolean
  performed: boolean
  reason: string
  targetPid: null | number
  replacementPid: null | number
  at: string
}

export interface MonitorRecord {
  sampledAt: string
  sampleIndex: number
  status: MonitorStatus
  reason: string
  instanceOwner: InstanceOwner
  managedPid: null | number
  portOwnerPid: null | number
  consecutiveMonitorErrors: number
  consecutiveStuck: number
  consecutiveNoProgress: number
  recovery: null | RecoveryRecord
  snapshotSummary?: RuntimeSnapshot
  snapshot?: RuntimeSnapshot
}

export interface RuntimeMonitorSummary {
  startedAt: string
  finishedAt: null | string
  lastSampledAt: null | string
  completed: boolean
  interrupted: boolean
  failureReason: null | string
  reportPath: string
  summaryPath: string
  stateFilePath: string
  samples: number
  statusCounts: Record<MonitorStatus, number>
  recoveryCount: number
}
