import type { EvaluationResult, InstanceOwner, MonitorConfig, MonitorCounters, ProgressFingerprint, RecoveryPlan, RuntimeSnapshot } from './types'

function toNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function toBoolean(value: unknown): boolean {
  return value === true
}

function getInventoryMetric(inventory: Record<string, unknown> | undefined, key: string): number {
  if (!inventory)
    return 0
  return toNumber(inventory[key])
}

function getLastSuccessfulActionId(snapshot: RuntimeSnapshot): number {
  const recent = snapshot.actionQueue?.recent ?? []
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const entry = recent[index]
    if (entry?.state === 'succeeded' && typeof entry.id === 'number')
      return entry.id
  }
  return 0
}

// The monitor defines "progress" as any meaningful mission, inventory, action,
// or base-state change so it can detect busy loops that still emit movement.
export function buildProgressFingerprint(snapshot: RuntimeSnapshot): ProgressFingerprint {
  const inventory = snapshot.mission?.inventory
  return {
    missionStage: snapshot.mission?.stage ?? null,
    missionStep: snapshot.mission?.nextStepId ?? null,
    templatePatternId: snapshot.mission?.templatePatternId ?? null,
    progressionMoments: toNumber(snapshot.optimizer?.telemetry?.recent?.progressionMoments),
    lastSuccessfulActionId: getLastSuccessfulActionId(snapshot),
    rawIron: getInventoryMetric(inventory, 'rawIron'),
    ironIngots: getInventoryMetric(inventory, 'ironIngots'),
    cobblestone: getInventoryMetric(inventory, 'cobblestone'),
    logs: getInventoryMetric(inventory, 'logs'),
    planks: getInventoryMetric(inventory, 'planks'),
    hasBed: toBoolean(snapshot.base?.hasBed),
    hasChest: toBoolean(snapshot.base?.hasChest),
    hasFurnace: toBoolean(snapshot.base?.hasFurnace),
    baseReady: toBoolean(snapshot.base?.isReady),
  }
}

function fingerprintsMatch(left: null | ProgressFingerprint, right: ProgressFingerprint): boolean {
  return !!left && JSON.stringify(left) === JSON.stringify(right)
}

export function evaluateHealthySnapshot(snapshot: RuntimeSnapshot, counters: MonitorCounters, config: MonitorConfig): EvaluationResult {
  const fingerprint = buildProgressFingerprint(snapshot)
  const hasProgress = !fingerprintsMatch(counters.lastFingerprint, fingerprint)
  const consecutiveNoProgress = hasProgress ? 0 : counters.consecutiveNoProgress + 1
  const queueTotal = toNumber(snapshot.actionQueue?.counts?.total)
  const watchdogStatus = snapshot.watchdog?.status ?? 'unknown'
  const stuckByWatchdog = watchdogStatus === 'stuck' && queueTotal === 0
  const stuckByNoProgress = consecutiveNoProgress >= config.stuckThreshold
  const isStuck = stuckByWatchdog || stuckByNoProgress
  const reason = isStuck
    ? stuckByWatchdog
      ? 'Watchdog reports stuck while no control actions are queued.'
      : `No mission progress detected for ${consecutiveNoProgress} consecutive samples.`
    : hasProgress
      ? 'Snapshot shows mission progress.'
      : `No mission progress detected yet (${consecutiveNoProgress}/${config.stuckThreshold}).`

  return {
    status: isStuck ? 'stuck' : 'healthy',
    reason,
    hasProgress,
    counters: {
      consecutiveMonitorErrors: 0,
      consecutiveStuck: isStuck ? counters.consecutiveStuck + 1 : 0,
      consecutiveNoProgress,
      lastFingerprint: fingerprint,
    },
  }
}

export function evaluateMonitorFailure(reason: string, counters: MonitorCounters): EvaluationResult {
  return {
    status: 'monitor_error',
    reason,
    hasProgress: false,
    counters: {
      consecutiveMonitorErrors: counters.consecutiveMonitorErrors + 1,
      consecutiveStuck: 0,
      consecutiveNoProgress: counters.consecutiveNoProgress,
      lastFingerprint: counters.lastFingerprint,
    },
  }
}

export function evaluateBotUnreachable(reason: string, counters: MonitorCounters): EvaluationResult {
  return {
    status: 'bot_unreachable',
    reason,
    hasProgress: false,
    counters: {
      consecutiveMonitorErrors: counters.consecutiveMonitorErrors + 1,
      consecutiveStuck: 0,
      consecutiveNoProgress: counters.consecutiveNoProgress,
      lastFingerprint: counters.lastFingerprint,
    },
  }
}

export function planRecovery(status: EvaluationResult['status'], counters: MonitorCounters, config: MonitorConfig, instanceOwner: InstanceOwner): RecoveryPlan {
  if (instanceOwner !== 'managed') {
    return {
      needed: false,
      allowed: false,
      dryRun: config.dryRunRestart,
      action: 'none',
      reason: instanceOwner === 'external'
        ? 'External bot instance detected; monitor stays observe-only by default.'
        : 'No managed bot instance is currently registered.',
    }
  }

  if (status === 'bot_unreachable') {
    return {
      needed: true,
      allowed: true,
      dryRun: config.dryRunRestart,
      action: 'restart_managed_bot',
      reason: 'Managed bot is unreachable; restart is required.',
    }
  }

  if (status === 'monitor_error' && counters.consecutiveMonitorErrors >= config.snapshotFailureThreshold) {
    return {
      needed: true,
      allowed: true,
      dryRun: config.dryRunRestart,
      action: 'restart_managed_bot',
      reason: `Snapshot collection failed ${counters.consecutiveMonitorErrors} consecutive times.`,
    }
  }

  if (status === 'stuck' && (counters.consecutiveStuck >= config.stuckThreshold || counters.consecutiveNoProgress >= config.stuckThreshold)) {
    return {
      needed: true,
      allowed: true,
      dryRun: config.dryRunRestart,
      action: 'restart_managed_bot',
      reason: `Managed bot is stuck (${counters.consecutiveStuck} stuck samples, ${counters.consecutiveNoProgress} no-progress samples).`,
    }
  }

  return {
    needed: false,
    allowed: true,
    dryRun: config.dryRunRestart,
    action: 'none',
    reason: 'No recovery action is needed.',
  }
}
