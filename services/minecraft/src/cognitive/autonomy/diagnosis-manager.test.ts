import { describe, expect, it } from 'vitest'

import { AutonomyDiagnosisManager } from './diagnosis-manager'

function createInput(overrides: Record<string, unknown> = {}) {
  return {
    event: {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick' },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    },
    mission: {
      stage: 'gather_wood',
      objective: 'Collect nearby logs.',
      reason: 'No wood reserves or pickaxe available.',
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
      nextStep: 'Collect nearby logs.',
      blockers: [],
      suggestedActions: [],
      recoveryHint: 'Stay near spawn.',
      inventory: {
        logs: 0,
        planks: 0,
        sticks: 0,
        craftingTables: 0,
        cobblestone: 0,
        furnaces: 0,
        rawIron: 0,
        ironIngots: 0,
        coal: 0,
        foodItems: 0,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now(),
      lastProgressReason: 'startup',
      lastFailureReason: null,
      updatedAt: Date.now(),
    },
    watchdog: {
      status: 'healthy',
      idleForMs: 0,
      queueStalled: false,
      executingTool: null,
      executingForMs: null,
      stuckCount: 0,
      reason: 'No issues detected.',
      shouldInterrupt: false,
      updatedAt: Date.now(),
    },
    safety: {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'No immediate danger detected.',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    },
    optimizer: {
      telemetry: {
        lifetime: {
          autonomyTicks: 1,
          recoveryTicks: 0,
          actionSuccesses: 0,
          actionFailures: 0,
          giveUps: 0,
          deaths: 0,
        },
        recent: {
          windowMs: 600000,
          autonomyTicks: 1,
          recoveryTicks: 0,
          actionSuccesses: 0,
          actionFailures: 0,
          giveUps: 0,
          deaths: 0,
          stalledTicks: 0,
          progressionMoments: 0,
        },
        reward: {
          survival: 10,
          progression: 0,
          reliabilityPenalty: 0,
          stagnationPenalty: 0,
          total: 10,
        },
        updatedAt: Date.now(),
      },
      failures: [],
      strategies: [],
      nextTask: null,
      templates: [],
      summary: 'none',
      updatedAt: Date.now(),
    },
    strategy: {
      baseline: null,
      active: {
        id: 'baseline:v1',
        version: 1,
        label: 'baseline',
        derivedFrom: null,
        createdAt: Date.now(),
        survival: {
          criticalHealthThreshold: 4,
          lowHealthThreshold: 8,
          recentDamageWindowMs: 15000,
          respawnRecoveryWindowMs: 20000,
          deathLoopWindowMs: 90000,
          deathLoopThreshold: 2,
        },
        mission: {
          foodBufferTarget: 6,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        navigation: {
          watchdogStuckMsOverride: null,
          localScanRadius: 24,
          localSearchWaypoints: 4,
        },
      },
      candidates: [],
      selectedExperiment: null,
      lastPromotion: null,
      updatedAt: Date.now(),
    },
    base: {
      anchor: { x: 0, y: 64, z: 0 },
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: 0, y: 64, z: 0 },
      isReady: false,
      hasBed: false,
      hasChest: false,
      hasFurnace: false,
      isNearBase: true,
      distanceToBase: 0,
      reason: 'Base anchor known but infrastructure is incomplete.',
      updatedAt: Date.now(),
    },
    survival: {
      mode: 'shelter_recovery',
      priority: 'medium',
      timePhase: 'day',
      recoveryPhase: 'none',
      deathPoint: null,
      deathPointAgeMs: null,
      nearbyHostiles: 0,
      shouldPauseMission: true,
      shouldReturnBase: false,
      shouldPauseAutonomy: false,
      reason: 'Base infrastructure is incomplete.',
      suggestedTemplates: ['base.basic_shelter_setup'],
      updatedAt: Date.now(),
    },
    actionQueue: {
      executing: null,
      counts: {
        total: 0,
        executing: 0,
        pending: 0,
      },
    },
    ...overrides,
  } as any
}

describe('AutonomyDiagnosisManager', () => {
  it('emits a base recovery diagnosis for shelter recovery states', () => {
    const manager = new AutonomyDiagnosisManager()

    const decision = manager.observe(createInput())

    expect(decision?.diagnosis.rootCause).toBe('base_not_ready')
    expect(decision?.diagnosis.suggestedTemplate).toBe('base.basic_shelter_setup')
  })

  it('prioritizes queue stalls over generic mission progression', () => {
    const manager = new AutonomyDiagnosisManager()

    const decision = manager.observe(createInput({
      watchdog: {
        status: 'stuck',
        idleForMs: 150000,
        queueStalled: true,
        executingTool: 'goToCoordinate',
        executingForMs: 150000,
        stuckCount: 1,
        reason: 'Control action "goToCoordinate" has been running too long.',
        shouldInterrupt: true,
        updatedAt: Date.now(),
      },
      actionQueue: {
        executing: { tool: 'goToCoordinate', startedAt: Date.now() - 150000 },
        counts: { total: 1, executing: 1, pending: 0 },
      },
    }))

    expect(decision?.diagnosis.rootCause).toBe('control_queue_stall')
    expect(decision?.diagnosis.severity).toBe('high')
    expect(decision?.shouldReflectWithLlm).toBe(true)
  })

  it('always emits a recovery diagnosis tick even if the signature is unchanged', () => {
    const manager = new AutonomyDiagnosisManager()

    const first = manager.observe(createInput({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_recovery_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      },
    }))
    const second = manager.observe(createInput({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_recovery_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      },
    }))

    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(second?.diagnosis.trigger).toBe('autonomy_recovery_tick')
  })
})
