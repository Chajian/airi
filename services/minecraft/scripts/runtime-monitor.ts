import type { MonitorConfig, MonitorCounters, MonitorRecord, MonitorStatus, RecoveryRecord } from './monitor/types'

import { mkdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'

import { evaluateBotUnreachable, evaluateHealthySnapshot, evaluateMonitorFailure, planRecovery } from './monitor/evaluator'
import { JsonlReporter, SummaryReporter, createEmptySummary } from './monitor/reporter'
import { restartManagedBot, resolveInstanceOwnership, startManagedBot } from './monitor/process-control'
import { collectRuntimeSnapshot } from './monitor/snapshot-client'

interface ParsedArgs {
  durationMinutes: number
  intervalSeconds: number
  stuckThreshold: number
  snapshotFailureThreshold: number
  snapshotTimeoutMs: number
  debugPort: number
  dryRunRestart: boolean
  fullSnapshot: boolean
  reportPath: null | string
  summaryPath: null | string
}

function parseNumberArg(value: null | string | undefined, fallback: number): number {
  if (!value)
    return fallback
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const args = new Map<string, string | true>()
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--'))
      continue

    const next = argv[index + 1]
    if (!next || next.startsWith('--')) {
      args.set(token, true)
      continue
    }

    args.set(token, next)
    index += 1
  }

  return {
    durationMinutes: parseNumberArg(args.get('--duration-minutes') as string | undefined, 60),
    intervalSeconds: parseNumberArg(args.get('--interval-seconds') as string | undefined, 60),
    stuckThreshold: parseNumberArg(args.get('--stuck-threshold') as string | undefined, 3),
    snapshotFailureThreshold: parseNumberArg(args.get('--snapshot-failure-threshold') as string | undefined, 3),
    snapshotTimeoutMs: parseNumberArg(args.get('--snapshot-timeout-ms') as string | undefined, 15_000),
    debugPort: parseNumberArg(args.get('--debug-port') as string | undefined, 3000),
    dryRunRestart: !args.has('--real-restart'),
    fullSnapshot: args.has('--full-snapshot'),
    reportPath: typeof args.get('--report-path') === 'string' ? args.get('--report-path') as string : null,
    summaryPath: typeof args.get('--summary-path') === 'string' ? args.get('--summary-path') as string : null,
  }
}

function resolveOptionalPath(workspaceDir: string, value: null | string): null | string {
  if (!value)
    return null
  return isAbsolute(value) ? value : resolve(workspaceDir, value)
}

function defaultSummaryPath(reportPath: string): string {
  return reportPath.endsWith('.jsonl')
    ? `${reportPath.slice(0, -'.jsonl'.length)}.summary.json`
    : `${reportPath}.summary.json`
}

export function createMonitorConfig(parsedArgs: ParsedArgs): MonitorConfig {
  const workspaceDir = process.cwd()
  const runlogDir = join(workspaceDir, '.runlogs')
  mkdirSync(runlogDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/:/g, '-')
  const reportPath = resolveOptionalPath(workspaceDir, parsedArgs.reportPath)
    ?? join(runlogDir, `runtime-monitor-${stamp}.jsonl`)
  const summaryPath = resolveOptionalPath(workspaceDir, parsedArgs.summaryPath) ?? defaultSummaryPath(reportPath)

  return {
    ...parsedArgs,
    workspaceDir,
    runlogDir,
    reportPath,
    summaryPath,
    stateFilePath: join(runlogDir, 'runtime-monitor-state.json'),
    botCommand: 'pnpm dev',
  }
}

function createBaseRecord(
  sampleIndex: number,
  status: MonitorStatus,
  reason: string,
  ownership: Awaited<ReturnType<typeof resolveInstanceOwnership>>,
  counters: MonitorCounters,
): MonitorRecord {
  return {
    sampledAt: new Date().toISOString(),
    sampleIndex,
    status,
    reason,
    instanceOwner: ownership.instanceOwner,
    managedPid: ownership.managedState?.pid ?? null,
    portOwnerPid: ownership.portOwnerPid,
    consecutiveMonitorErrors: counters.consecutiveMonitorErrors,
    consecutiveStuck: counters.consecutiveStuck,
    consecutiveNoProgress: counters.consecutiveNoProgress,
    recovery: null,
  }
}

function pickInventoryValue(snapshot: NonNullable<MonitorRecord['snapshot']>, key: string): number {
  const value = snapshot.mission?.inventory?.[key]
  return typeof value === 'number' ? value : 0
}

// NOTICE: long-running monitor sessions can easily generate hundreds of samples.
// The default JSONL payload stays intentionally compact so multi-hour runs remain
// readable and cheap to store; `--full-snapshot` opt-in keeps the old behavior.
export function summarizeRuntimeSnapshot(snapshot: NonNullable<MonitorRecord['snapshot']>): NonNullable<MonitorRecord['snapshotSummary']> {
  return {
    now: snapshot.now,
    self: snapshot.self
      ? {
          pos: snapshot.self.pos,
          connected: snapshot.self.connected,
          health: snapshot.self.health,
          food: snapshot.self.food,
          heldItem: snapshot.self.heldItem,
          gameMode: snapshot.self.gameMode,
          isRaining: snapshot.self.isRaining,
          timeOfDay: snapshot.self.timeOfDay,
        }
      : undefined,
    actionQueue: snapshot.actionQueue
      ? {
          executing: snapshot.actionQueue.executing,
          counts: snapshot.actionQueue.counts,
          recent: snapshot.actionQueue.recent?.slice(-3).map(action => ({
            id: action.id,
            tool: action.tool,
            state: action.state,
            finishedAt: action.finishedAt,
          })),
          updatedAt: snapshot.actionQueue.updatedAt,
        }
      : undefined,
    mission: snapshot.mission
      ? {
          stage: snapshot.mission.stage,
          objective: snapshot.mission.objective,
          reason: snapshot.mission.reason,
          nextStepId: snapshot.mission.nextStepId,
          templatePatternId: snapshot.mission.templatePatternId,
          blockers: snapshot.mission.blockers,
          recoveryHint: snapshot.mission.recoveryHint,
          inventory: {
            logs: pickInventoryValue(snapshot, 'logs'),
            planks: pickInventoryValue(snapshot, 'planks'),
            cobblestone: pickInventoryValue(snapshot, 'cobblestone'),
            furnaces: pickInventoryValue(snapshot, 'furnaces'),
            rawIron: pickInventoryValue(snapshot, 'rawIron'),
            ironIngots: pickInventoryValue(snapshot, 'ironIngots'),
            coal: pickInventoryValue(snapshot, 'coal'),
          },
          lastProgressAt: snapshot.mission.lastProgressAt,
          lastProgressReason: snapshot.mission.lastProgressReason,
          lastFailureReason: snapshot.mission.lastFailureReason,
          updatedAt: snapshot.mission.updatedAt,
        }
      : undefined,
    base: snapshot.base
      ? {
          anchor: snapshot.base.anchor,
          bedPos: snapshot.base.bedPos,
          chestPos: snapshot.base.chestPos,
          furnacePos: snapshot.base.furnacePos,
          isReady: snapshot.base.isReady,
          hasBed: snapshot.base.hasBed,
          hasChest: snapshot.base.hasChest,
          hasFurnace: snapshot.base.hasFurnace,
          isNearBase: snapshot.base.isNearBase,
          distanceToBase: snapshot.base.distanceToBase,
          reason: snapshot.base.reason,
          updatedAt: snapshot.base.updatedAt,
        }
      : undefined,
    survival: snapshot.survival
      ? {
          mode: snapshot.survival.mode,
          priority: snapshot.survival.priority,
          shouldPauseMission: snapshot.survival.shouldPauseMission,
          shouldReturnBase: snapshot.survival.shouldReturnBase,
          shouldPauseAutonomy: snapshot.survival.shouldPauseAutonomy,
          suggestedTemplates: snapshot.survival.suggestedTemplates,
          reason: snapshot.survival.reason,
          updatedAt: snapshot.survival.updatedAt,
        }
      : undefined,
    watchdog: snapshot.watchdog
      ? {
          status: snapshot.watchdog.status,
          idleForMs: snapshot.watchdog.idleForMs,
          queueStalled: snapshot.watchdog.queueStalled,
          executingTool: snapshot.watchdog.executingTool,
          executingForMs: snapshot.watchdog.executingForMs,
          stuckCount: snapshot.watchdog.stuckCount,
          reason: snapshot.watchdog.reason,
          shouldInterrupt: snapshot.watchdog.shouldInterrupt,
          updatedAt: snapshot.watchdog.updatedAt,
        }
      : undefined,
    safety: snapshot.safety
      ? {
          status: snapshot.safety.status,
          health: snapshot.safety.health,
          food: snapshot.safety.food,
          reason: snapshot.safety.reason,
          updatedAt: snapshot.safety.updatedAt,
        }
      : undefined,
    optimizer: snapshot.optimizer
      ? {
          telemetry: snapshot.optimizer.telemetry,
          failures: snapshot.optimizer.failures?.slice(-3),
          nextTask: snapshot.optimizer.nextTask,
          summary: snapshot.optimizer.summary,
          templates: snapshot.optimizer.templates?.slice(-3),
        }
      : undefined,
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

function finalizeSummary(
  summary: ReturnType<typeof createEmptySummary>,
  updates: Partial<Pick<ReturnType<typeof createEmptySummary>, 'completed' | 'failureReason' | 'interrupted'>>,
): void {
  summary.finishedAt = new Date().toISOString()
  if (typeof updates.completed === 'boolean')
    summary.completed = updates.completed
  if (typeof updates.interrupted === 'boolean')
    summary.interrupted = updates.interrupted
  if (typeof updates.failureReason === 'string' || updates.failureReason === null)
    summary.failureReason = updates.failureReason ?? null
}

async function main(): Promise<void> {
  const config = createMonitorConfig(parseCliArgs(process.argv.slice(2)))
  const reporter = new JsonlReporter(config.reportPath)
  const summaryReporter = new SummaryReporter(config.summaryPath)
  const summary = createEmptySummary(config.reportPath, config.summaryPath, config.stateFilePath)
  let interrupted = false

  const flushSummary = () => {
    summaryReporter.write(summary)
  }

  const interruptHandler = () => {
    interrupted = true
  }

  process.on('SIGINT', interruptHandler)
  process.on('SIGTERM', interruptHandler)
  flushSummary()

  try {
    let counters: MonitorCounters = {
      consecutiveMonitorErrors: 0,
      consecutiveStuck: 0,
      consecutiveNoProgress: 0,
      lastFingerprint: null,
    }

    let ownership = await resolveInstanceOwnership(config.debugPort, config.stateFilePath)
    if (ownership.instanceOwner === 'none') {
      const managedState = await startManagedBot(config)
      const recovery: RecoveryRecord = {
        action: 'restart_managed_bot',
        dryRun: false,
        performed: true,
        reason: 'No existing instance was detected, so the monitor started a managed bot instance.',
        targetPid: null,
        replacementPid: managedState.pid,
        at: new Date().toISOString(),
      }
      reporter.append({
        sampledAt: recovery.at,
        sampleIndex: 0,
        status: 'recovered',
        reason: recovery.reason,
        instanceOwner: 'managed',
        managedPid: managedState.pid,
        portOwnerPid: managedState.pid,
        consecutiveMonitorErrors: 0,
        consecutiveStuck: 0,
        consecutiveNoProgress: 0,
        recovery,
      })
      summary.samples += 1
      summary.lastSampledAt = recovery.at
      summary.statusCounts.recovered += 1
      summary.recoveryCount += 1
      flushSummary()
      ownership = await resolveInstanceOwnership(config.debugPort, config.stateFilePath)
    }

    const sampleCount = Math.max(1, Math.ceil((config.durationMinutes * 60) / config.intervalSeconds))
    for (let sampleIndex = 1; sampleIndex <= sampleCount; sampleIndex += 1) {
      if (interrupted)
        break

      ownership = await resolveInstanceOwnership(config.debugPort, config.stateFilePath)

      let record: MonitorRecord
      try {
        if (ownership.portOwnerPid === null && ownership.instanceOwner !== 'managed') {
          const evaluation = evaluateBotUnreachable('Debug server is not listening on the configured port.', counters)
          counters = evaluation.counters
          record = createBaseRecord(sampleIndex, evaluation.status, evaluation.reason, ownership, counters)
        }
        else {
          const snapshot = await collectRuntimeSnapshot(`ws://127.0.0.1:${config.debugPort}`, config.snapshotTimeoutMs)
          const evaluation = evaluateHealthySnapshot(snapshot, counters, config)
          counters = evaluation.counters
          record = createBaseRecord(sampleIndex, evaluation.status, evaluation.reason, ownership, counters)
          record.snapshotSummary = summarizeRuntimeSnapshot(snapshot)
          if (config.fullSnapshot)
            record.snapshot = snapshot
        }
      }
      catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        const status = ownership.portOwnerPid === null ? 'bot_unreachable' : 'monitor_error'
        const evaluation = status === 'bot_unreachable'
          ? evaluateBotUnreachable(reason, counters)
          : evaluateMonitorFailure(reason, counters)
        counters = evaluation.counters
        record = createBaseRecord(sampleIndex, evaluation.status, evaluation.reason, ownership, counters)
      }

      if (ownership.instanceOwner === 'external') {
        record.reason = `${record.reason} External instance detected; monitor stays observe-only by default.`
      }

      const recoveryPlan = planRecovery(record.status, counters, config, ownership.instanceOwner)
      if (recoveryPlan.needed) {
        const recovery: RecoveryRecord = {
          action: recoveryPlan.action,
          dryRun: recoveryPlan.dryRun,
          performed: false,
          reason: recoveryPlan.reason,
          targetPid: ownership.managedState?.pid ?? null,
          replacementPid: null,
          at: new Date().toISOString(),
        }

        if (recoveryPlan.allowed && !recoveryPlan.dryRun) {
          const restarted = await restartManagedBot(config, ownership.managedState)
          recovery.performed = true
          recovery.replacementPid = restarted.pid
          counters = {
            consecutiveMonitorErrors: 0,
            consecutiveStuck: 0,
            consecutiveNoProgress: 0,
            lastFingerprint: null,
          }
          summary.statusCounts.recovered += 1
          summary.recoveryCount += 1
        }

        record.recovery = recovery
      }

      reporter.append(record)
      summary.samples += 1
      summary.lastSampledAt = record.sampledAt
      summary.statusCounts[record.status] += 1
      flushSummary()

      if (sampleIndex < sampleCount)
        await sleep(config.intervalSeconds * 1000)
    }

    finalizeSummary(summary, {
      completed: !interrupted,
      interrupted,
      failureReason: null,
    })
    flushSummary()
    process.off('SIGINT', interruptHandler)
    process.off('SIGTERM', interruptHandler)
    process.stdout.write(`${JSON.stringify(summary)}\n`)
    process.exit(0)
  }
  catch (error) {
    finalizeSummary(summary, {
      completed: false,
      interrupted,
      failureReason: error instanceof Error ? error.message : String(error),
    })
    flushSummary()
    process.off('SIGINT', interruptHandler)
    process.off('SIGTERM', interruptHandler)
    throw error
  }
}

void main().catch((error) => {
  const reason = error instanceof Error ? error.stack ?? error.message : String(error)
  process.stderr.write(`${reason}\n`)
  process.exit(1)
})
