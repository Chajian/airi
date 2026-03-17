import { decideFoodStrategy, type FoodPolicyContext } from './food-policy'
import type { FoodPolicyState } from './food-policy-store'
import type { OptimizerState, OptimizerFailureId } from './optimizer'
import type { StrategyExperimentCandidate } from './experiment-generator'
import type { StrategyProfile } from './strategy-profile'

export interface StrategyEvaluation {
  candidateId: string
  score: number
  scoreDelta: number
  accepted: boolean
  reasons: string[]
}

function round(value: number): number {
  return Math.round(value * 10) / 10
}

function createFoodPolicyContext(
  profile: StrategyProfile,
  overrides: Partial<FoodPolicyContext> = {},
): FoodPolicyContext {
  return {
    now: 1,
    health: 12,
    food: 8,
    safetyStatus: 'safe',
    survivalMode: 'mission',
    nearbyHostiles: 0,
    isNight: false,
    isNearBase: false,
    distanceToBase: null,
    missionStep: 'collect_food',
    lastFailureReason: null,
    inventory: {
      foodItems: 0,
      cookedFoodItems: 0,
      rawMeatItems: 0,
      wheatSeeds: 0,
      hoes: 0,
      coal: 0,
      furnaces: 0,
      waterBuckets: 0,
      breadCraftableCount: 0,
      hasFurnaceSupport: false,
    },
    world: {
      nearbyMatureCrops: 0,
      nearbyPassiveAnimals: 0,
    },
    searchState: {
      attempt: 0,
      sweep: 0,
      navFailureCount: 0,
    },
    strategy: {
      foodBufferTarget: profile.mission.foodBufferTarget,
      lowHealthThreshold: profile.survival.lowHealthThreshold,
      localSearchWaypoints: profile.navigation.localSearchWaypoints,
      localScanRadius: profile.navigation.localScanRadius,
    },
    ...overrides,
  }
}

function scoreSelectedFoodStrategy(
  strategy: ReturnType<typeof decideFoodStrategy>['strategy'],
  foodPolicyState?: FoodPolicyState,
): number {
  const stats = foodPolicyState?.byStrategy[strategy]
  if (!stats || stats.runs <= 0)
    return 0

  return (stats.averageReward * 0.7)
    + (stats.successRate * 4)
    + (stats.averageDirectFoodDelta * 0.5)
    - (stats.averageDamageTaken * 2.5)
}

function scoreFoodFailureProfile(
  failureId: OptimizerFailureId,
  profile: StrategyProfile,
  foodPolicyState?: FoodPolicyState,
): number {
  if (!foodPolicyState)
    return 0

  switch (failureId) {
    case 'food_insecurity':
    {
      const decision = decideFoodStrategy(createFoodPolicyContext(profile, {
        food: 5,
        health: 11,
        safetyStatus: 'safe',
        world: {
          nearbyMatureCrops: 2,
          nearbyPassiveAnimals: 2,
        },
      }), foodPolicyState.byStrategy)
      return scoreSelectedFoodStrategy(decision.strategy, foodPolicyState)
    }
    case 'food_search_dead_end':
    {
      const decision = decideFoodStrategy(createFoodPolicyContext(profile, {
        food: 8,
        health: 14,
        inventory: {
          foodItems: 0,
          cookedFoodItems: 0,
          rawMeatItems: 0,
          wheatSeeds: 8,
          hoes: 1,
          coal: 0,
          furnaces: 0,
          waterBuckets: 1,
          breadCraftableCount: 0,
          hasFurnaceSupport: false,
        },
        searchState: {
          attempt: 3,
          sweep: 2,
          navFailureCount: 1,
        },
      }), foodPolicyState.byStrategy)
      const baseScore = scoreSelectedFoodStrategy(decision.strategy, foodPolicyState)
      return baseScore - ((decision.strategy === 'search_local_food_waypoint' || decision.strategy === 'reset_food_search') ? 12 : 0)
    }
    case 'unsafe_hunt_under_low_health':
    {
      const decision = decideFoodStrategy(createFoodPolicyContext(profile, {
        food: 5,
        health: 10,
        safetyStatus: 'recovering',
        nearbyHostiles: 1,
        world: {
          nearbyMatureCrops: 0,
          nearbyPassiveAnimals: 4,
        },
      }), foodPolicyState.byStrategy)
      const baseScore = scoreSelectedFoodStrategy(decision.strategy, foodPolicyState)
      return baseScore - (decision.strategy === 'hunt_local_animals' ? 16 : 0)
    }
    case 'farm_setup_low_roi':
    {
      const decision = decideFoodStrategy(createFoodPolicyContext(profile, {
        food: 10,
        health: 13,
        inventory: {
          foodItems: 1,
          cookedFoodItems: 0,
          rawMeatItems: 0,
          wheatSeeds: 8,
          hoes: 1,
          coal: 0,
          furnaces: 0,
          waterBuckets: 1,
          breadCraftableCount: 0,
          hasFurnaceSupport: false,
        },
        searchState: {
          attempt: 3,
          sweep: 2,
          navFailureCount: 0,
        },
      }), foodPolicyState.byStrategy)
      const baseScore = scoreSelectedFoodStrategy(decision.strategy, foodPolicyState)
      return baseScore - (decision.strategy === 'setup_local_wheat_farm' ? 10 : 0)
    }
    default:
      return 0
  }
}

function scoreFailureAlignment(
  failureId: OptimizerFailureId,
  profile: StrategyProfile,
  baseWatchdogStuckMs: number,
): number {
  const effectiveWatchdogMs = profile.navigation.watchdogStuckMsOverride ?? baseWatchdogStuckMs

  switch (failureId) {
    case 'death_loop':
      return profile.survival.lowHealthThreshold * 1.3
        + profile.survival.criticalHealthThreshold * 1.1
        + profile.survival.respawnRecoveryWindowMs / 5_000
        + profile.mission.foodBufferTarget * 1.5
        - profile.navigation.localSearchWaypoints * 0.8
    case 'critical_damage_pressure':
      return profile.survival.lowHealthThreshold * 1.4
        + profile.survival.recentDamageWindowMs / 7_500
        + profile.mission.foodBufferTarget
    case 'food_insecurity':
      return profile.mission.foodBufferTarget * 2 + profile.survival.lowHealthThreshold * 0.5
    case 'food_search_dead_end':
      return profile.mission.foodBufferTarget * 1.2
        + profile.navigation.localScanRadius / 5
        + profile.navigation.localSearchWaypoints * 1.4
    case 'unsafe_hunt_under_low_health':
      return profile.survival.lowHealthThreshold * 1.5
        + profile.survival.criticalHealthThreshold
        + profile.mission.foodBufferTarget
    case 'farm_setup_low_roi':
      return profile.mission.foodBufferTarget
        + profile.survival.lowHealthThreshold * 0.4
    case 'action_timeout':
      return (baseWatchdogStuckMs - effectiveWatchdogMs) / 10_000
        + (24 - profile.navigation.localScanRadius) * 0.8
        + (5 - profile.navigation.localSearchWaypoints) * 1.2
    case 'resource_scan_dead_end':
      return profile.navigation.localScanRadius / 3 + profile.navigation.localSearchWaypoints * 2
    case 'action_failure_burst':
      return (baseWatchdogStuckMs - effectiveWatchdogMs) / 12_000
        + (5 - profile.navigation.localSearchWaypoints) * 1.2
    case 'giveup_loop':
      return profile.navigation.localScanRadius / 4 + profile.navigation.localSearchWaypoints
  }
}

function scoreProfile(
  profile: StrategyProfile,
  optimizer: OptimizerState,
  baseWatchdogStuckMs: number,
  foodPolicyState?: FoodPolicyState,
): number {
  let score = optimizer.telemetry.reward.total

  for (const failure of optimizer.failures) {
    score += scoreFailureAlignment(failure.id, profile, baseWatchdogStuckMs)
    score += scoreFoodFailureProfile(failure.id, profile, foodPolicyState)
  }

  if (profile.survival.lowHealthThreshold < profile.survival.criticalHealthThreshold)
    score -= 50

  return round(score)
}

export function evaluateStrategyCandidate(
  candidate: StrategyExperimentCandidate,
  activeProfile: StrategyProfile,
  optimizer: OptimizerState,
  baseWatchdogStuckMs: number,
  foodPolicyState?: FoodPolicyState,
): StrategyEvaluation {
  const currentScore = scoreProfile(activeProfile, optimizer, baseWatchdogStuckMs, foodPolicyState)
  const candidateScore = scoreProfile(candidate.profile, optimizer, baseWatchdogStuckMs, foodPolicyState)
  const scoreDelta = round(candidateScore - currentScore)
  const topFailure = optimizer.failures[0]
  const minimumDelta = topFailure?.priority === 'critical' ? 0.5 : topFailure?.priority === 'high' ? 1 : 2

  return {
    candidateId: candidate.id,
    score: candidateScore,
    scoreDelta,
    accepted: scoreDelta >= minimumDelta,
    reasons: [
      `current=${currentScore}`,
      `candidate=${candidateScore}`,
      `minimumDelta=${minimumDelta}`,
      ...candidate.diff,
    ],
  }
}
