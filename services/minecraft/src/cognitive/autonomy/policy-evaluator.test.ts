import { describe, expect, it } from 'vitest'

import { generateStrategyExperiments } from './experiment-generator'
import { evaluateStrategyCandidate } from './policy-evaluator'
import type { FoodPolicyState } from './food-policy-store'
import { createBaselineStrategyProfile } from './strategy-profile'

function createOptimizerState() {
  return {
    telemetry: {
      lifetime: {
        autonomyTicks: 6,
        recoveryTicks: 1,
        actionSuccesses: 0,
        actionFailures: 1,
        giveUps: 0,
        deaths: 0,
      },
      recent: {
        windowMs: 600000,
        autonomyTicks: 6,
        recoveryTicks: 1,
        actionSuccesses: 0,
        actionFailures: 1,
        giveUps: 0,
        deaths: 0,
        stalledTicks: 0,
        progressionMoments: 0,
      },
      reward: {
        survival: -8,
        progression: 0,
        reliabilityPenalty: -1,
        stagnationPenalty: 0,
        total: -9,
      },
      updatedAt: Date.now(),
    },
    failures: [{
      id: 'unsafe_hunt_under_low_health',
      priority: 'high',
      occurrences: 1,
      confidence: 0.86,
      evidence: 'foodStrategy=hunt_local_animals; health=8; safety=recovering',
    }],
    strategies: [],
    nextTask: null,
    summary: 'unsafe hunt',
    updatedAt: Date.now(),
  } as any
}

function createFoodPolicyState(): FoodPolicyState {
  const now = Date.now()
  return {
    updatedAt: now,
    byStrategy: {
      cook_inventory: {
        strategy: 'cook_inventory',
        runs: 3,
        successes: 3,
        failures: 0,
        successRate: 1,
        averageReward: 8,
        averageDurationMs: 12000,
        averageDirectFoodDelta: 2,
        averageDamageTaken: 0,
        cooldownUntil: null,
        lastFailureReason: null,
        updatedAt: now,
      },
      harvest_local_crops: {
        strategy: 'harvest_local_crops',
        runs: 4,
        successes: 4,
        failures: 0,
        successRate: 1,
        averageReward: 9,
        averageDurationMs: 10000,
        averageDirectFoodDelta: 3,
        averageDamageTaken: 0,
        cooldownUntil: null,
        lastFailureReason: null,
        updatedAt: now,
      },
      hunt_local_animals: {
        strategy: 'hunt_local_animals',
        runs: 4,
        successes: 1,
        failures: 3,
        successRate: 0.25,
        averageReward: -2,
        averageDurationMs: 18000,
        averageDirectFoodDelta: 1,
        averageDamageTaken: 3,
        cooldownUntil: null,
        lastFailureReason: 'unsafe engagement',
        updatedAt: now,
      },
      setup_local_wheat_farm: {
        strategy: 'setup_local_wheat_farm',
        runs: 2,
        successes: 1,
        failures: 1,
        successRate: 0.5,
        averageReward: 2,
        averageDurationMs: 24000,
        averageDirectFoodDelta: 0,
        averageDamageTaken: 0,
        cooldownUntil: null,
        lastFailureReason: null,
        updatedAt: now,
      },
      search_local_food_waypoint: {
        strategy: 'search_local_food_waypoint',
        runs: 2,
        successes: 0,
        failures: 2,
        successRate: 0,
        averageReward: -4,
        averageDurationMs: 10000,
        averageDirectFoodDelta: 0,
        averageDamageTaken: 0,
        cooldownUntil: null,
        lastFailureReason: 'dead end',
        updatedAt: now,
      },
      reset_food_search: {
        strategy: 'reset_food_search',
        runs: 1,
        successes: 0,
        failures: 1,
        successRate: 0,
        averageReward: -3,
        averageDurationMs: 2000,
        averageDirectFoodDelta: 0,
        averageDamageTaken: 0,
        cooldownUntil: null,
        lastFailureReason: 'reset loop',
        updatedAt: now,
      },
      skip: {
        strategy: 'skip',
        runs: 1,
        successes: 1,
        failures: 0,
        successRate: 1,
        averageReward: 1,
        averageDurationMs: 500,
        averageDirectFoodDelta: 0,
        averageDamageTaken: 0,
        cooldownUntil: null,
        lastFailureReason: null,
        updatedAt: now,
      },
    },
  }
}

describe('policy evaluator', () => {
  it('uses food history to increase confidence in safer food-strategy experiments', () => {
    const now = Date.now()
    const active = createBaselineStrategyProfile(now)
    const optimizer = createOptimizerState()
    const [candidate] = generateStrategyExperiments(optimizer, active, now)

    const withoutFoodHistory = evaluateStrategyCandidate(candidate!, active, optimizer, 120000)
    const withFoodHistory = evaluateStrategyCandidate(candidate!, active, optimizer, 120000, createFoodPolicyState())

    expect(withFoodHistory.scoreDelta).toBeGreaterThan(withoutFoodHistory.scoreDelta)
    expect(withFoodHistory.accepted).toBe(true)
  })
})
