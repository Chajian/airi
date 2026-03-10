import { describe, expect, it } from 'vitest'

import { buildProgressFingerprint, evaluateHealthySnapshot, evaluateMonitorFailure, planRecovery } from './evaluator'

const baseConfig = {
  durationMinutes: 60,
  intervalSeconds: 60,
  stuckThreshold: 3,
  snapshotFailureThreshold: 3,
  snapshotTimeoutMs: 15_000,
  debugPort: 3000,
  dryRunRestart: true,
  fullSnapshot: false,
  workspaceDir: 'D:/workspace/project/airi/services/minecraft',
  runlogDir: 'D:/workspace/project/airi/services/minecraft/.runlogs',
  reportPath: 'D:/workspace/project/airi/services/minecraft/.runlogs/report.jsonl',
  summaryPath: 'D:/workspace/project/airi/services/minecraft/.runlogs/report.summary.json',
  stateFilePath: 'D:/workspace/project/airi/services/minecraft/.runlogs/state.json',
  botCommand: 'pnpm -F @proj-airi/minecraft-bot dev',
} as const

describe('monitor evaluator', () => {
  it('treats inventory or action progress as a healthy sample', () => {
    const snapshot = {
      mission: {
        stage: 'smelt_iron',
        nextStepId: 'collect_cobblestone',
        templatePatternId: 'resource.collect_cobblestone_local_scan',
        inventory: {
          cobblestone: 1,
        },
      },
      optimizer: {
        telemetry: {
          recent: {
            progressionMoments: 4,
          },
        },
      },
      actionQueue: {
        recent: [{ id: 9, state: 'succeeded' }],
        counts: { total: 0 },
      },
      base: {
        hasBed: false,
        hasChest: false,
        hasFurnace: true,
        isReady: false,
      },
      watchdog: {
        status: 'healthy',
      },
    }

    const evaluation = evaluateHealthySnapshot(snapshot, {
      consecutiveMonitorErrors: 0,
      consecutiveStuck: 0,
      consecutiveNoProgress: 0,
      lastFingerprint: null,
    }, baseConfig)

    expect(evaluation.status).toBe('healthy')
    expect(evaluation.hasProgress).toBe(true)
    expect(buildProgressFingerprint(snapshot).cobblestone).toBe(1)
  })

  it('marks a sample as stuck after repeated no-progress loops', () => {
    const snapshot = {
      mission: {
        stage: 'smelt_iron',
        nextStepId: 'collect_cobblestone',
        templatePatternId: 'resource.collect_cobblestone_local_scan',
        inventory: {
          cobblestone: 1,
        },
      },
      optimizer: {
        telemetry: {
          recent: {
            progressionMoments: 4,
          },
        },
      },
      actionQueue: {
        recent: [{ id: 9, state: 'succeeded' }],
        counts: { total: 0 },
      },
      base: {
        hasBed: false,
        hasChest: false,
        hasFurnace: true,
        isReady: false,
      },
      watchdog: {
        status: 'healthy',
      },
    }

    const fingerprint = buildProgressFingerprint(snapshot)
    const evaluation = evaluateHealthySnapshot(snapshot, {
      consecutiveMonitorErrors: 0,
      consecutiveStuck: 0,
      consecutiveNoProgress: 2,
      lastFingerprint: fingerprint,
    }, baseConfig)

    expect(evaluation.status).toBe('stuck')
    expect(evaluation.counters.consecutiveNoProgress).toBe(3)
  })

  it('only plans recovery for managed instances', () => {
    const failure = evaluateMonitorFailure('Debug websocket parse failed', {
      consecutiveMonitorErrors: 2,
      consecutiveStuck: 0,
      consecutiveNoProgress: 0,
      lastFingerprint: null,
    })

    expect(planRecovery(failure.status, failure.counters, baseConfig, 'external')).toMatchObject({
      needed: false,
      allowed: false,
    })

    expect(planRecovery(failure.status, failure.counters, baseConfig, 'managed')).toMatchObject({
      needed: true,
      allowed: true,
      dryRun: true,
      action: 'restart_managed_bot',
    })
  })
})
