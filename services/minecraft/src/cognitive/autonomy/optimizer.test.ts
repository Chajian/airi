import { describe, expect, it } from 'vitest'

import { AutonomyOptimizer } from './optimizer'
import type { OptimizerMissionSnapshot } from './optimizer'

function createMission(overrides: Record<string, unknown> = {}): OptimizerMissionSnapshot {
  return {
    stage: 'gather_wood',
    nextStepId: 'collect_logs',
    nextStep: 'Collect nearby logs.',
    blockers: [],
    lastFailureReason: null,
    foodStrategyHint: null,
    foodPressureLevel: 'low',
    lastProgressAt: Date.now(),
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
      cookedFoodItems: 0,
      rawMeatItems: 0,
      wheatSeeds: 0,
      hoes: 0,
      hasWoodenPickaxe: false,
      hasStonePickaxe: false,
      hasIronPickaxe: false,
    },
    ...overrides,
  }
}

function createWatchdog(overrides: Record<string, unknown> = {}) {
  return {
    status: 'healthy',
    idleForMs: 0,
    queueStalled: false,
    reason: 'No issues detected.',
    ...overrides,
  } as const
}

function createSafety(overrides: Record<string, unknown> = {}) {
  return {
    status: 'safe',
    health: 20,
    food: 20,
    recentDamageTaken: null,
    recentDamageAgeMs: null,
    recentDeaths: 0,
    lastDeathAgeMs: null,
    deathLoopSuspected: false,
    reason: 'No immediate danger detected.',
    ...overrides,
  } as const
}

describe('AutonomyOptimizer', () => {
  it('produces a death-loop recovery task from repeated deaths', () => {
    const optimizer = new AutonomyOptimizer()

    optimizer.observe({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      } as any,
      mission: createMission(),
      watchdog: createWatchdog(),
      safety: createSafety({
        status: 'critical',
        recentDeaths: 2,
        deathLoopSuspected: true,
        reason: 'Repeated deaths detected.',
      }),
    })

    const state = optimizer.getState()
    expect(state.failures[0]?.id).toBe('death_loop')
    expect(state.strategies[0]?.id).toBe('survival.spawn_stabilize_then_resume')
    expect(state.nextTask?.basedOn).toBe('death_loop')
  })

  it('identifies planner instability from repeated failures and giveups', () => {
    const optimizer = new AutonomyOptimizer()
    optimizer.noteActionFailure('chat', 'Invalid tool parameters')
    optimizer.noteActionFailure('collectBlocks', 'No block found')
    optimizer.noteActionFailure('goToCoordinate', 'timeout')
    optimizer.noteGiveUp('No trees found nearby')
    optimizer.noteGiveUp('No trees found nearby')

    optimizer.observe({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      } as any,
      mission: createMission({ lastFailureReason: 'No trees found nearby' }),
      watchdog: createWatchdog({ status: 'stuck', queueStalled: true, reason: 'goToCoordinate stalled' }),
      safety: createSafety(),
    })

    const state = optimizer.getState()
    expect(state.failures.map(item => item.id)).toContain('action_failure_burst')
    expect(state.failures.map(item => item.id)).toContain('giveup_loop')
    expect(state.telemetry.recent.actionFailures).toBeGreaterThanOrEqual(3)
  })

  it('tracks deterministic template performance for recent autonomy runs', () => {
    const optimizer = new AutonomyOptimizer()
    optimizer.noteTemplateExecution('survival.death_loop_stabilize', 'neutral', 'skip while waiting for respawn')
    optimizer.noteTemplateExecution('survival.death_loop_stabilize', 'success', 'consume, goToCoordinate')
    optimizer.noteTemplateExecution('resource.collect_logs_local_scan', 'failure', 'collectBlocks: No block found')

    optimizer.observe({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      } as any,
      mission: createMission(),
      watchdog: createWatchdog(),
      safety: createSafety(),
    })

    const state = optimizer.getState()
    const recoveryTemplate = state.templates.find(item => item.patternId === 'survival.death_loop_stabilize')
    const logTemplate = state.templates.find(item => item.patternId === 'resource.collect_logs_local_scan')

    expect(recoveryTemplate).toMatchObject({
      runs: 2,
      successes: 1,
      neutral: 1,
      failures: 0,
      lastOutcome: 'success',
    })
    expect(logTemplate).toMatchObject({
      runs: 1,
      failures: 1,
      successRate: 0,
    })
  })

  it('identifies collect_logs navigation noPath failures as a resource dead end', () => {
    const optimizer = new AutonomyOptimizer()
    optimizer.noteActionFailure('goToCoordinate', 'No path to the goal [reason=noPath]')

    optimizer.observe({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      } as any,
      mission: createMission({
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
          foodItems: 4,
          hasWoodenPickaxe: false,
          hasStonePickaxe: false,
          hasIronPickaxe: false,
        },
        lastFailureReason: 'goToCoordinate: No path to the goal [reason=noPath]',
      }),
      watchdog: createWatchdog(),
      safety: createSafety(),
    })

    const state = optimizer.getState()
    expect(state.failures.map(item => item.id)).toContain('resource_scan_dead_end')
    expect(state.nextTask?.suggestedPatterns).toContain('resource.log_search_backoff')
  })

  it('does not raise food_insecurity only because inventory food is empty when hunger is still full', () => {
    const optimizer = new AutonomyOptimizer()

    optimizer.observe({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      } as any,
      mission: createMission({
        nextStepId: 'craft_sticks',
        inventory: {
          logs: 0,
          planks: 4,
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
      }),
      watchdog: createWatchdog(),
      safety: createSafety({
        food: 20,
        health: 20,
      }),
    })

    const state = optimizer.getState()
    expect(state.failures.map(item => item.id)).not.toContain('food_insecurity')
  })

  it('identifies repeated food search failures as a food dead end', () => {
    const optimizer = new AutonomyOptimizer()
    optimizer.noteActionFailure('harvestCrops', 'No mature crops found nearby to harvest')
    optimizer.noteTemplateExecution('resource.collect_food_local_scan', 'failure', 'No nearby food found after local sweep')

    optimizer.observe({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      } as any,
      mission: createMission({
        nextStepId: 'collect_food',
        foodStrategyHint: 'harvest_local_crops',
        foodPressureLevel: 'high',
        lastFailureReason: 'No nearby food found after local sweep.',
      }),
      watchdog: createWatchdog(),
      safety: createSafety({
        food: 5,
        health: 16,
      }),
    })

    const state = optimizer.getState()
    expect(state.failures.map(item => item.id)).toContain('food_search_dead_end')
    expect(state.nextTask?.suggestedPatterns).toContain('resource.collect_food_local_scan')
  })

  it('treats interrupted food-search navigation as a food dead end signal', () => {
    const optimizer = new AutonomyOptimizer()
    optimizer.noteActionFailure('goToCoordinate', 'Path was stopped [reason=interrupted]')

    optimizer.observe({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      } as any,
      mission: createMission({
        nextStepId: 'secure_food_buffer',
        foodStrategyHint: 'search_local_food_waypoint',
        foodPressureLevel: 'high',
        lastFailureReason: 'goToCoordinate: Path was stopped [reason=interrupted]',
      }),
      watchdog: createWatchdog(),
      safety: createSafety({
        food: 7,
        health: 18,
      }),
    })

    expect(optimizer.getState().failures.map(item => item.id)).toContain('food_search_dead_end')
  })

  it('flags hunting as unsafe when low-health recovery still tries to hunt', () => {
    const optimizer = new AutonomyOptimizer()
    optimizer.noteActionFailure('huntAnimals', 'Could not hunt any animals nearby')

    optimizer.observe({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      } as any,
      mission: createMission({
        nextStepId: 'collect_food',
        foodStrategyHint: 'hunt_local_animals',
        foodPressureLevel: 'high',
        lastFailureReason: 'huntAnimals: Could not hunt any animals nearby',
      }),
      watchdog: createWatchdog(),
      safety: createSafety({
        status: 'recovering',
        health: 6,
        food: 4,
        recentDamageTaken: 3,
        recentDamageAgeMs: 500,
        reason: 'Recent damage while still hungry.',
      }),
    })

    const state = optimizer.getState()
    expect(state.failures.map(item => item.id)).toContain('unsafe_hunt_under_low_health')
    expect(state.strategies.map(item => item.id)).toContain('survival.disable_hunt_under_pressure')
  })

  it('flags low-ROI farm bootstrap failures during food recovery', () => {
    const optimizer = new AutonomyOptimizer()
    optimizer.noteActionFailure('setupWheatFarm', 'Could not set up wheat farm (need hoe + wheat_seeds)')

    optimizer.observe({
      event: {
        type: 'system_alert',
        payload: { reason: 'autonomy_tick' },
        source: { type: 'system', id: 'autonomy:tick' },
        timestamp: Date.now(),
      } as any,
      mission: createMission({
        nextStepId: 'secure_food_buffer',
        foodStrategyHint: 'setup_local_wheat_farm',
        foodPressureLevel: 'medium',
        lastFailureReason: 'setupWheatFarm: Could not set up wheat farm (need hoe + wheat_seeds)',
      }),
      watchdog: createWatchdog(),
      safety: createSafety({
        status: 'safe',
        health: 18,
        food: 10,
      }),
    })

    const state = optimizer.getState()
    expect(state.failures.map(item => item.id)).toContain('farm_setup_low_roi')
    expect(state.strategies.map(item => item.id)).toContain('resource.defer_farm_until_stable')
  })
})
