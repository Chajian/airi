import { describe, expect, it } from 'vitest'

import { SurvivalManager } from './survival-manager'

function createBot(options: {
  timeOfDay?: number
  selfPos?: { x: number, y: number, z: number }
  entities?: Record<string, unknown>
} = {}) {
  const selfPos = options.selfPos ?? { x: 0, y: 64, z: 0 }
  return {
    bot: {
      time: { timeOfDay: options.timeOfDay ?? 6000 },
      entity: {
        position: {
          x: selfPos.x,
          y: selfPos.y,
          z: selfPos.z,
          distanceTo: (other: { x: number, y: number, z: number }) => Math.hypot(other.x - selfPos.x, other.y - selfPos.y, other.z - selfPos.z),
        },
      },
      entities: options.entities ?? {},
    },
  } as any
}

function createMission(overrides: Record<string, unknown> = {}) {
  return {
    stage: 'explore_progression',
    objective: 'Explore.',
    reason: 'ready',
    nextStepId: 'explore_progression',
    templatePatternId: null,
    nextStep: 'Explore.',
    blockers: [],
    suggestedActions: [],
    recoveryHint: 'none',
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
    ...overrides,
  } as any
}

function createOptimizer(overrides: Record<string, unknown> = {}) {
  return {
    telemetry: {
      lifetime: {
        autonomyTicks: 0,
        recoveryTicks: 0,
        actionSuccesses: 0,
        actionFailures: 0,
        giveUps: 0,
        deaths: 0,
      },
      recent: {
        windowMs: 600000,
        autonomyTicks: 0,
        recoveryTicks: 0,
        actionSuccesses: 0,
        actionFailures: 0,
        giveUps: 0,
        deaths: 0,
        stalledTicks: 0,
        progressionMoments: 0,
      },
      reward: {
        survival: 0,
        progression: 0,
        reliabilityPenalty: 0,
        stagnationPenalty: 0,
        total: 0,
      },
      updatedAt: Date.now(),
    },
    failures: [],
    strategies: [],
    nextTask: null,
    templates: [],
    summary: 'none',
    updatedAt: Date.now(),
    ...overrides,
  } as any
}

describe('SurvivalManager', () => {
  it('counts phantom as a hostile for survival state', () => {
    const manager = new SurvivalManager()
    const mission = createMission()
    const watchdog = { status: 'healthy', idleForMs: 0, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 0, reason: 'ok', shouldInterrupt: false, updatedAt: Date.now() } as any
    const strategy = {
      active: {
        mission: {
          foodBufferTarget: 6,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        survival: {
          criticalHealthThreshold: 4,
          lowHealthThreshold: 8,
          recentDamageWindowMs: 15000,
          deathLoopWindowMs: 120000,
          deathLoopThreshold: 2,
        },
        navigation: {
          localScanRadius: 24,
          localSearchWaypoints: 4,
          watchdogStuckMsOverride: null,
        },
        id: 'default',
        version: 1,
        label: 'default',
      },
      selectedExperiment: null,
      candidates: [],
      updatedAt: Date.now(),
    } as any
    const safeState = {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'safe',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    } as any
    const base = {
      anchor: null,
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      lastSafePos: null,
      isReady: false,
      hasBed: false,
      hasChest: false,
      hasFurnace: false,
      isNearBase: false,
      distanceToBase: null,
      reason: 'none',
      updatedAt: Date.now(),
    } as any

    const result = manager.refresh(createBot({
      entities: {
        phantom1: {
          id: 1,
          name: 'phantom',
          type: 'mob',
          position: { x: 2, y: 64, z: 0 },
        },
      },
    }), mission, watchdog, safeState, createOptimizer(), strategy, base)

    expect(result.nearbyHostiles).toBe(1)
  })

  it('enters observe then recover-items phases after a safe respawn sequence', () => {
    const manager = new SurvivalManager()
    const mission = createMission()
    const watchdog = { status: 'healthy', idleForMs: 0, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 0, reason: 'ok', shouldInterrupt: false, updatedAt: Date.now() } as any
    const strategy = {
      active: {
        mission: {
          foodBufferTarget: 6,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        survival: {
          criticalHealthThreshold: 4,
          lowHealthThreshold: 8,
          recentDamageWindowMs: 15000,
          respawnRecoveryWindowMs: 20000,
          deathLoopWindowMs: 90000,
          deathLoopThreshold: 2,
        },
      },
      selectedExperiment: null,
    } as any
    const base = { anchor: { x: 0, y: 64, z: 0 }, bedPos: { x: 0, y: 64, z: 0 }, chestPos: null, furnacePos: null, lastSafePos: { x: 0, y: 64, z: 0 }, isReady: true, hasBed: true, hasChest: false, hasFurnace: false, isNearBase: true, distanceToBase: 0, reason: 'ready', updatedAt: Date.now() } as any

    manager.refresh(createBot(), mission, watchdog, {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'ok',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }, createOptimizer(), strategy, base)

    const observe = manager.refresh(createBot(), mission, watchdog, {
      status: 'recovering',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 1,
      lastDeathAgeMs: 1000,
      deathLoopSuspected: false,
      reason: 'recent death',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }, createOptimizer(), strategy, base)

    expect(observe.recoveryPhase).toBe('observe')
    expect(observe.suggestedTemplates[0]).toBe('recovery.observe_after_respawn')
    expect(observe.deathPoint).toEqual({ x: 0, y: 64, z: 0 })

    const recoverItems = manager.refresh(createBot({
      selfPos: { x: 12, y: 64, z: 12 },
    }), mission, watchdog, {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 1,
      lastDeathAgeMs: 30000,
      deathLoopSuspected: false,
      reason: 'stable again',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }, createOptimizer(), strategy, base)

    expect(recoverItems.recoveryPhase).toBe('recover_items')
    expect(recoverItems.suggestedTemplates[0]).toBe('recovery.return_to_death_point_if_safe')
  })

  it('switches to drop inspection when back at the death point', () => {
    const manager = new SurvivalManager()
    const mission = createMission()
    const watchdog = { status: 'healthy', idleForMs: 0, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 0, reason: 'ok', shouldInterrupt: false, updatedAt: Date.now() } as any
    const strategy = {
      active: {
        mission: {
          foodBufferTarget: 6,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        survival: {
          criticalHealthThreshold: 4,
          lowHealthThreshold: 8,
          recentDamageWindowMs: 15000,
          respawnRecoveryWindowMs: 20000,
          deathLoopWindowMs: 90000,
          deathLoopThreshold: 2,
        },
      },
      selectedExperiment: null,
    } as any
    const base = { anchor: { x: 0, y: 64, z: 0 }, bedPos: { x: 0, y: 64, z: 0 }, chestPos: null, furnacePos: null, lastSafePos: { x: 0, y: 64, z: 0 }, isReady: true, hasBed: true, hasChest: false, hasFurnace: false, isNearBase: true, distanceToBase: 0, reason: 'ready', updatedAt: Date.now() } as any
    const safeState = {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'ok',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    } as any

    manager.refresh(createBot(), mission, watchdog, safeState, createOptimizer(), strategy, base)
    manager.refresh(createBot(), mission, watchdog, {
      ...safeState,
      status: 'recovering',
      recentDeaths: 1,
      lastDeathAgeMs: 1000,
      reason: 'recent death',
    }, createOptimizer(), strategy, base)

    const inspect = manager.refresh(createBot({
      selfPos: { x: 1, y: 64, z: 1 },
      entities: {
        drop1: { name: 'item', type: 'object', position: { x: 2, y: 64, z: 2 } },
      },
    }), mission, watchdog, {
      ...safeState,
      recentDeaths: 1,
      lastDeathAgeMs: 30000,
      reason: 'at death point',
    }, createOptimizer(), strategy, base)

    expect(inspect.recoveryPhase).toBe('recover_items')
    expect(inspect.suggestedTemplates[0]).toBe('recovery.inspect_death_point_drops')
  })

  it('falls back to rebootstrap after repeated no-drop checks at the death point', () => {
    const manager = new SurvivalManager()
    const mission = createMission({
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
        foodItems: 1,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
    })
    const watchdog = { status: 'healthy', idleForMs: 0, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 0, reason: 'ok', shouldInterrupt: false, updatedAt: Date.now() } as any
    const strategy = {
      active: {
        mission: {
          foodBufferTarget: 6,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        survival: {
          criticalHealthThreshold: 4,
          lowHealthThreshold: 8,
          recentDamageWindowMs: 15000,
          respawnRecoveryWindowMs: 20000,
          deathLoopWindowMs: 90000,
          deathLoopThreshold: 2,
        },
      },
      selectedExperiment: null,
    } as any
    const base = { anchor: { x: 0, y: 64, z: 0 }, bedPos: { x: 0, y: 64, z: 0 }, chestPos: null, furnacePos: null, lastSafePos: { x: 0, y: 64, z: 0 }, isReady: true, hasBed: true, hasChest: false, hasFurnace: false, isNearBase: true, distanceToBase: 0, reason: 'ready', updatedAt: Date.now() } as any
    const safeState = {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'ok',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    } as any

    manager.refresh(createBot(), mission, watchdog, safeState, createOptimizer(), strategy, base)
    manager.refresh(createBot(), mission, watchdog, {
      ...safeState,
      status: 'recovering',
      recentDeaths: 1,
      lastDeathAgeMs: 1000,
      reason: 'recent death',
    }, createOptimizer(), strategy, base)

    const firstSweep = manager.refresh(createBot({
      selfPos: { x: 1, y: 64, z: 1 },
    }), mission, watchdog, {
      ...safeState,
      recentDeaths: 1,
      lastDeathAgeMs: 30000,
      reason: 'checking drops',
    }, createOptimizer(), strategy, base)

    expect(firstSweep.suggestedTemplates[0]).toBe('recovery.inspect_death_point_drops')

    const rebootstrap = manager.refresh(createBot({
      selfPos: { x: 1, y: 64, z: 1 },
    }), mission, watchdog, {
      ...safeState,
      recentDeaths: 1,
      lastDeathAgeMs: 32000,
      reason: 'still no drops',
    }, createOptimizer(), strategy, base)

    expect(rebootstrap.recoveryPhase).toBe('rebootstrap')
    expect(rebootstrap.suggestedTemplates[0]).toBe('recovery.rebootstrap_after_loss')
  })

  it('prioritizes shelter recovery and sleeping at night when base is incomplete but a bed exists', () => {
    const manager = new SurvivalManager()
    const state = manager.refresh(
      createBot({ timeOfDay: 14000 }),
      createMission(),
      { status: 'healthy', idleForMs: 0, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 0, reason: 'ok', shouldInterrupt: false, updatedAt: Date.now() },
      { status: 'safe', health: 20, food: 20, recentDamageTaken: null, recentDamageAgeMs: null, recentDeaths: 0, lastDeathAgeMs: null, deathLoopSuspected: false, reason: 'ok', suggestedActions: [], shouldInterrupt: false, shouldPauseAutonomy: false, updatedAt: Date.now() },
      createOptimizer(),
      {
        active: {
          mission: {
            foodBufferTarget: 6,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          survival: {
            criticalHealthThreshold: 4,
            lowHealthThreshold: 8,
            recentDamageWindowMs: 15000,
            respawnRecoveryWindowMs: 20000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
        },
        selectedExperiment: null,
      } as any,
      { anchor: { x: 0, y: 64, z: 0 }, bedPos: { x: 0, y: 64, z: 0 }, chestPos: null, furnacePos: null, lastSafePos: null, isReady: false, hasBed: true, hasChest: false, hasFurnace: false, isNearBase: true, distanceToBase: 0, reason: 'bed ready', updatedAt: Date.now() },
    )

    expect(state.mode).toBe('shelter_recovery')
    expect(state.suggestedTemplates[0]).toBe('survival.sleep_if_possible')
    expect(state.suggestedTemplates).toContain('base.basic_shelter_setup')
  })

  it('returns to base first at night when shelter recovery is needed away from home', () => {
    const manager = new SurvivalManager()
    const state = manager.refresh(
      createBot({ timeOfDay: 14000, selfPos: { x: 18, y: 64, z: 18 } }),
      createMission(),
      { status: 'healthy', idleForMs: 0, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 0, reason: 'ok', shouldInterrupt: false, updatedAt: Date.now() },
      { status: 'safe', health: 20, food: 20, recentDamageTaken: null, recentDamageAgeMs: null, recentDeaths: 0, lastDeathAgeMs: null, deathLoopSuspected: false, reason: 'ok', suggestedActions: [], shouldInterrupt: false, shouldPauseAutonomy: false, updatedAt: Date.now() },
      createOptimizer(),
      {
        active: {
          mission: {
            foodBufferTarget: 6,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          survival: {
            criticalHealthThreshold: 4,
            lowHealthThreshold: 8,
            recentDamageWindowMs: 15000,
            respawnRecoveryWindowMs: 20000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
        },
        selectedExperiment: null,
      } as any,
      { anchor: { x: 0, y: 64, z: 0 }, bedPos: null, chestPos: null, furnacePos: null, lastSafePos: null, isReady: false, hasBed: false, hasChest: false, hasFurnace: false, isNearBase: false, distanceToBase: 25, reason: 'anchor known', updatedAt: Date.now() },
    )

    expect(state.mode).toBe('shelter_recovery')
    expect(state.shouldReturnBase).toBe(true)
    expect(state.suggestedTemplates[0]).toBe('survival.return_to_safe_base')
    expect(state.suggestedTemplates).toContain('base.basic_shelter_setup')
  })

  it('does not pause daytime progression when only the bed is missing at an otherwise usable base', () => {
    const manager = new SurvivalManager()
    const state = manager.refresh(
      createBot({ timeOfDay: 6000, selfPos: { x: -16, y: 77, z: -4 } }),
      createMission({
        stage: 'smelt_iron',
        nextStepId: 'collect_raw_iron',
        inventory: {
          logs: 0,
          planks: 7,
          sticks: 2,
          craftingTables: 0,
          cobblestone: 0,
          furnaces: 1,
          rawIron: 2,
          ironIngots: 0,
          coal: 1,
          foodItems: 0,
          hasWoodenPickaxe: true,
          hasStonePickaxe: true,
          hasIronPickaxe: true,
        },
      }),
      { status: 'stuck', idleForMs: 240000, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 4, reason: 'stalled', shouldInterrupt: false, updatedAt: Date.now() },
      { status: 'safe', health: 20, food: 20, recentDamageTaken: null, recentDamageAgeMs: null, recentDeaths: 0, lastDeathAgeMs: null, deathLoopSuspected: false, reason: 'ok', suggestedActions: [], shouldInterrupt: false, shouldPauseAutonomy: false, updatedAt: Date.now() },
      createOptimizer(),
      {
        active: {
          mission: {
            foodBufferTarget: 6,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          survival: {
            criticalHealthThreshold: 4,
            lowHealthThreshold: 8,
            recentDamageWindowMs: 15000,
            respawnRecoveryWindowMs: 20000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
        },
        selectedExperiment: null,
      } as any,
      {
        anchor: { x: -17, y: 77, z: -4 },
        bedPos: null,
        chestPos: { x: -24, y: 70, z: 2 },
        furnacePos: { x: -32, y: 76, z: -1 },
        lastSafePos: { x: -17, y: 77, z: -4 },
        isReady: false,
        hasBed: false,
        hasChest: true,
        hasFurnace: true,
        isNearBase: true,
        distanceToBase: 0,
        reason: 'anchor known',
        updatedAt: Date.now(),
      } as any,
    )

    expect(state.mode).toBe('stable')
    expect(state.shouldPauseMission).toBe(false)
    expect(state.suggestedTemplates).toEqual(['base.place_bed'])
  })

  it('does not pause daytime progression when furnace support exists even without a chest', () => {
    const manager = new SurvivalManager()
    const state = manager.refresh(
      createBot({ timeOfDay: 6000, selfPos: { x: -2, y: 68, z: 52 } }),
      createMission({
        stage: 'smelt_iron',
        nextStepId: 'smelt_raw_iron',
        inventory: {
          logs: 0,
          planks: 3,
          sticks: 2,
          craftingTables: 1,
          cobblestone: 2,
          furnaces: 1,
          rawIron: 3,
          ironIngots: 0,
          coal: 1,
          foodItems: 0,
          hasWoodenPickaxe: true,
          hasStonePickaxe: false,
          hasIronPickaxe: true,
        },
      }),
      { status: 'healthy', idleForMs: 0, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 0, reason: 'ok', shouldInterrupt: false, updatedAt: Date.now() },
      { status: 'safe', health: 20, food: 20, recentDamageTaken: null, recentDamageAgeMs: null, recentDeaths: 0, lastDeathAgeMs: null, deathLoopSuspected: false, reason: 'ok', suggestedActions: [], shouldInterrupt: false, shouldPauseAutonomy: false, updatedAt: Date.now() },
      createOptimizer(),
      {
        active: {
          mission: {
            foodBufferTarget: 6,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          survival: {
            criticalHealthThreshold: 4,
            lowHealthThreshold: 8,
            recentDamageWindowMs: 15000,
            respawnRecoveryWindowMs: 20000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
        },
        selectedExperiment: null,
      } as any,
      {
        anchor: { x: -3, y: 71, z: 52 },
        bedPos: null,
        chestPos: null,
        furnacePos: { x: -2, y: 68, z: 52 },
        lastSafePos: { x: -3, y: 71, z: 52 },
        isReady: false,
        hasBed: false,
        hasChest: false,
        hasFurnace: true,
        isNearBase: true,
        distanceToBase: 0,
        reason: 'furnace ready',
        updatedAt: Date.now(),
      } as any,
    )

    expect(state.mode).toBe('stable')
    expect(state.shouldPauseMission).toBe(false)
    expect(state.suggestedTemplates).toEqual(['base.place_bed', 'base.place_chest'])
  })

  it('does not preempt bounded collect_logs with return_to_base while daytime progression is active', () => {
    const manager = new SurvivalManager()
    const state = manager.refresh(
      createBot({ timeOfDay: 6000, selfPos: { x: 40, y: 70, z: 20 } }),
      createMission({
        stage: 'prepare_midgame',
        nextStepId: 'collect_logs',
        templatePatternId: 'resource.collect_logs_local_scan',
        inventory: {
          logs: 0,
          planks: 2,
          sticks: 2,
          craftingTables: 1,
          cobblestone: 8,
          furnaces: 1,
          rawIron: 0,
          ironIngots: 3,
          coal: 2,
          foodItems: 3,
          hasWoodenPickaxe: true,
          hasStonePickaxe: false,
          hasIronPickaxe: true,
        },
      }),
      { status: 'idle', idleForMs: 9000, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 1, reason: 'waiting', shouldInterrupt: false, updatedAt: Date.now() },
      { status: 'safe', health: 20, food: 20, recentDamageTaken: null, recentDamageAgeMs: null, recentDeaths: 0, lastDeathAgeMs: null, deathLoopSuspected: false, reason: 'ok', suggestedActions: [], shouldInterrupt: false, shouldPauseAutonomy: false, updatedAt: Date.now() },
      createOptimizer({
        failures: [{ id: 'action_timeout', priority: 'medium', occurrences: 1, confidence: 0.7, evidence: 'navigation timed out' }],
      }),
      {
        active: {
          mission: {
            foodBufferTarget: 6,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          survival: {
            criticalHealthThreshold: 4,
            lowHealthThreshold: 8,
            recentDamageWindowMs: 15000,
            respawnRecoveryWindowMs: 20000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
        },
        selectedExperiment: null,
      } as any,
      {
        anchor: { x: 0, y: 68, z: 0 },
        bedPos: null,
        chestPos: { x: 1, y: 68, z: 0 },
        furnacePos: { x: -1, y: 68, z: 0 },
        lastSafePos: { x: 0, y: 68, z: 0 },
        isReady: false,
        hasBed: false,
        hasChest: true,
        hasFurnace: true,
        isNearBase: false,
        distanceToBase: 45,
        reason: 'wood run active',
        updatedAt: Date.now(),
      } as any,
    )

    expect(state.mode).toBe('stable')
    expect(state.shouldReturnBase).toBe(false)
    expect(state.shouldPauseMission).toBe(false)
    expect(state.suggestedTemplates).toEqual(['base.place_bed'])
  })

  it('does not pause early wood bootstrap for homeless daytime progression without an anchor', () => {
    const manager = new SurvivalManager()
    const state = manager.refresh(
      createBot({ timeOfDay: 6000, selfPos: { x: 8, y: 21, z: 1 } }),
      createMission({
        stage: 'gather_wood',
        nextStepId: 'craft_planks',
        templatePatternId: 'craft.planks_from_logs',
        inventory: {
          logs: 1,
          planks: 0,
          sticks: 0,
          craftingTables: 0,
          cobblestone: 0,
          furnaces: 0,
          rawIron: 0,
          ironIngots: 0,
          coal: 0,
          foodItems: 2,
          hasWoodenPickaxe: false,
          hasStonePickaxe: false,
          hasIronPickaxe: false,
        },
      }),
      { status: 'healthy', idleForMs: 0, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 0, reason: 'ok', shouldInterrupt: false, updatedAt: Date.now() },
      { status: 'safe', health: 20, food: 20, recentDamageTaken: null, recentDamageAgeMs: null, recentDeaths: 0, lastDeathAgeMs: null, deathLoopSuspected: false, reason: 'ok', suggestedActions: [], shouldInterrupt: false, shouldPauseAutonomy: false, updatedAt: Date.now() },
      createOptimizer(),
      {
        active: {
          mission: {
            foodBufferTarget: 6,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          survival: {
            criticalHealthThreshold: 4,
            lowHealthThreshold: 8,
            recentDamageWindowMs: 15000,
            respawnRecoveryWindowMs: 20000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
        },
        selectedExperiment: null,
      } as any,
      {
        anchor: null,
        bedPos: null,
        chestPos: null,
        furnacePos: null,
        lastSafePos: { x: 8, y: 21, z: 1 },
        isReady: false,
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        isNearBase: false,
        distanceToBase: null,
        reason: 'none',
        updatedAt: Date.now(),
      } as any,
    )

    expect(state.mode).toBe('homeless')
    expect(state.shouldPauseMission).toBe(false)
    expect(state.suggestedTemplates).toEqual([])
  })

  it('does not preempt early wood bootstrap for an anchored but incomplete daytime base', () => {
    const manager = new SurvivalManager()
    const state = manager.refresh(
      createBot({ timeOfDay: 6000, selfPos: { x: -168, y: -50, z: -74 } }),
      createMission({
        stage: 'gather_wood',
        nextStepId: 'craft_wooden_pickaxe',
        templatePatternId: 'craft.wooden_pickaxe',
        inventory: {
          logs: 1,
          planks: 0,
          sticks: 0,
          craftingTables: 0,
          cobblestone: 0,
          furnaces: 0,
          rawIron: 0,
          ironIngots: 0,
          coal: 0,
          foodItems: 2,
          hasWoodenPickaxe: false,
          hasStonePickaxe: false,
          hasIronPickaxe: false,
        },
      }),
      { status: 'healthy', idleForMs: 0, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 0, reason: 'ok', shouldInterrupt: false, updatedAt: Date.now() },
      { status: 'safe', health: 20, food: 20, recentDamageTaken: null, recentDamageAgeMs: null, recentDeaths: 0, lastDeathAgeMs: null, deathLoopSuspected: false, reason: 'ok', suggestedActions: [], shouldInterrupt: false, shouldPauseAutonomy: false, updatedAt: Date.now() },
      createOptimizer(),
      {
        active: {
          mission: {
            foodBufferTarget: 6,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          survival: {
            criticalHealthThreshold: 4,
            lowHealthThreshold: 8,
            recentDamageWindowMs: 15000,
            respawnRecoveryWindowMs: 20000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
        },
        selectedExperiment: null,
      } as any,
      {
        anchor: { x: -170, y: -60, z: -76 },
        bedPos: { x: -170, y: -60, z: -76 },
        chestPos: null,
        furnacePos: null,
        lastSafePos: { x: -168, y: -50, z: -74 },
        isReady: false,
        hasBed: true,
        hasChest: false,
        hasFurnace: false,
        isNearBase: false,
        distanceToBase: 10,
        reason: 'bed only',
        updatedAt: Date.now(),
      } as any,
    )

    expect(state.mode).toBe('stable')
    expect(state.shouldPauseMission).toBe(false)
    expect(state.shouldReturnBase).toBe(false)
    expect(state.suggestedTemplates).toEqual([])
  })

  it('does not preempt bounded secure_food with return_to_base while daytime food recovery is active', () => {
    const manager = new SurvivalManager()
    const state = manager.refresh(
      createBot({ timeOfDay: 6000, selfPos: { x: 40, y: 70, z: 20 } }),
      createMission({
        stage: 'secure_food',
        nextStepId: 'secure_food_buffer',
        templatePatternId: 'resource.collect_food_local_scan',
        inventory: {
          logs: 0,
          planks: 2,
          sticks: 2,
          craftingTables: 1,
          cobblestone: 8,
          furnaces: 1,
          rawIron: 0,
          ironIngots: 3,
          coal: 2,
          foodItems: 5,
          hasWoodenPickaxe: true,
          hasStonePickaxe: false,
          hasIronPickaxe: true,
        },
      }),
      { status: 'idle', idleForMs: 9000, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 1, reason: 'waiting', shouldInterrupt: false, updatedAt: Date.now() },
      { status: 'safe', health: 20, food: 20, recentDamageTaken: null, recentDamageAgeMs: null, recentDeaths: 0, lastDeathAgeMs: null, deathLoopSuspected: false, reason: 'ok', suggestedActions: [], shouldInterrupt: false, shouldPauseAutonomy: false, updatedAt: Date.now() },
      createOptimizer({
        failures: [{ id: 'action_timeout', priority: 'medium', occurrences: 1, confidence: 0.7, evidence: 'navigation timed out' }],
      }),
      {
        active: {
          mission: {
            foodBufferTarget: 10,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          survival: {
            criticalHealthThreshold: 4,
            lowHealthThreshold: 8,
            recentDamageWindowMs: 15000,
            respawnRecoveryWindowMs: 20000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
        },
        selectedExperiment: null,
      } as any,
      {
        anchor: { x: 0, y: 68, z: 0 },
        bedPos: null,
        chestPos: { x: 1, y: 68, z: 0 },
        furnacePos: { x: -1, y: 68, z: 0 },
        lastSafePos: { x: 0, y: 68, z: 0 },
        isReady: false,
        hasBed: false,
        hasChest: true,
        hasFurnace: true,
        isNearBase: false,
        distanceToBase: 45,
        reason: 'food run active',
        updatedAt: Date.now(),
      } as any,
    )

    expect(state.mode).toBe('hungry')
    expect(state.shouldReturnBase).toBe(false)
    expect(state.suggestedTemplates).toEqual(['resource.collect_food_local_scan'])
  })

  it('prioritizes death loop recovery with return-to-base when possible', () => {
    const manager = new SurvivalManager()
    const state = manager.refresh(
      createBot(),
      createMission(),
      { status: 'healthy', idleForMs: 0, queueStalled: false, executingTool: null, executingForMs: null, stuckCount: 0, reason: 'ok', shouldInterrupt: false, updatedAt: Date.now() },
      { status: 'critical', health: 6, food: 10, recentDamageTaken: 4, recentDamageAgeMs: 500, recentDeaths: 2, lastDeathAgeMs: 6000, deathLoopSuspected: true, reason: 'Repeated deaths detected.', suggestedActions: [], shouldInterrupt: false, shouldPauseAutonomy: true, updatedAt: Date.now() },
      createOptimizer({
        telemetry: {
          lifetime: {
            autonomyTicks: 2,
            recoveryTicks: 0,
            actionSuccesses: 0,
            actionFailures: 0,
            giveUps: 0,
            deaths: 2,
          },
          recent: {
            windowMs: 600000,
            autonomyTicks: 2,
            recoveryTicks: 0,
            actionSuccesses: 0,
            actionFailures: 0,
            giveUps: 0,
            deaths: 2,
            stalledTicks: 0,
            progressionMoments: 0,
          },
          reward: {
            survival: -20,
            progression: 0,
            reliabilityPenalty: 0,
            stagnationPenalty: 0,
            total: -20,
          },
          updatedAt: Date.now(),
        },
        failures: [{ id: 'death_loop', priority: 'critical', occurrences: 2, confidence: 0.9, evidence: 'Repeated deaths detected.' }],
        summary: 'death loop',
      }),
      {
        active: {
          mission: {
            foodBufferTarget: 10,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          survival: {
            criticalHealthThreshold: 6,
            lowHealthThreshold: 12,
            recentDamageWindowMs: 25000,
            respawnRecoveryWindowMs: 35000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
        },
        selectedExperiment: {
          id: 'death_loop:v2',
          label: 'death_loop recovery',
          basedOn: 'death_loop',
          focusArea: 'survival',
          rationale: 'Repeated deaths detected.',
          diff: ['foodBufferTarget: 6 -> 10'],
          score: 12,
          scoreDelta: 4,
          accepted: true,
        },
      } as any,
      { anchor: { x: 10, y: 64, z: 10 }, bedPos: { x: 10, y: 64, z: 10 }, chestPos: null, furnacePos: null, lastSafePos: { x: 8, y: 64, z: 8 }, isReady: false, hasBed: true, hasChest: false, hasFurnace: false, isNearBase: false, distanceToBase: 12, reason: 'anchor known', updatedAt: Date.now() },
    )

    expect(state.mode).toBe('death_loop_recovery')
    expect(state.recoveryPhase).toBe('return_base')
    expect(state.shouldReturnBase).toBe(true)
    expect(state.suggestedTemplates[0]).toBe('survival.return_to_safe_base')
  })
})
