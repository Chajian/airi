export type FoodStrategy
  = 'cook_inventory'
    | 'harvest_local_crops'
    | 'hunt_local_animals'
    | 'setup_local_wheat_farm'
    | 'search_local_food_waypoint'
    | 'reset_food_search'
    | 'skip'

export type FoodRiskLevel = 'low' | 'medium' | 'high'

export interface FoodPolicyContext {
  now: number
  health: number
  food: number
  safetyStatus: 'safe' | 'recovering' | 'critical'
  survivalMode: string
  nearbyHostiles: number
  isNight: boolean
  isNearBase: boolean
  distanceToBase: null | number
  missionStep: string
  lastFailureReason: null | string
  inventory: {
    foodItems: number
    cookedFoodItems: number
    rawMeatItems: number
    wheatSeeds: number
    hoes: number
    coal: number
    furnaces: number
    waterBuckets: number
    breadCraftableCount: number
    hasFurnaceSupport: boolean
  }
  world: {
    nearbyMatureCrops: number
    nearbyPassiveAnimals: number
  }
  searchState: {
    attempt: number
    sweep: number
    navFailureCount: number
  }
  strategy: {
    foodBufferTarget: number
    lowHealthThreshold: number
    localSearchWaypoints: number
    localScanRadius: number
  }
}

export interface FoodStrategyPerformanceHint {
  averageReward: number
  successRate: number
  cooldownUntil: null | number
}

export interface FoodStrategyCandidate {
  strategy: FoodStrategy
  score: number
  risk: FoodRiskLevel
  rationale: string
  blockedBy: string[]
}

export interface FoodPolicyDecision {
  strategy: FoodStrategy
  candidates: FoodStrategyCandidate[]
  reason: string
  risk: FoodRiskLevel
  selectedAt: number
}

export interface FoodRewardInput {
  strategy: FoodStrategy
  ok: boolean
  durationMs: number
  healthBefore: number
  healthAfter: number
  foodBefore: number
  foodAfter: number
  directFoodDelta: number
  cookedFoodDelta: number
  rawFoodDelta: number
  seedDelta: number
  tilesPlanted?: number
  damageTaken?: number
  risk: FoodRiskLevel
}

const LOW_HEALTH_THRESHOLD = 8
const CRITICAL_HEALTH_THRESHOLD = 5

function round(value: number): number {
  return Math.round(value * 10) / 10
}

function getStatsBonus(
  strategy: FoodStrategy,
  stats?: Partial<Record<FoodStrategy, FoodStrategyPerformanceHint>>,
): number {
  const entry = stats?.[strategy]
  if (!entry)
    return 0

  const cooldownPenalty = entry.cooldownUntil && entry.cooldownUntil > Date.now() ? 100 : 0
  return round((entry.averageReward * 0.35) + (entry.successRate * 6) - cooldownPenalty)
}

function isStrategyCoolingDown(
  strategy: FoodStrategy,
  stats?: Partial<Record<FoodStrategy, FoodStrategyPerformanceHint>>,
  now: number = Date.now(),
): boolean {
  const entry = stats?.[strategy]
  return Boolean(entry?.cooldownUntil && entry.cooldownUntil > now)
}

function pushCandidate(
  candidates: FoodStrategyCandidate[],
  strategy: FoodStrategy,
  baseScore: number,
  risk: FoodRiskLevel,
  rationale: string,
  blockedBy: string[] = [],
  stats?: Partial<Record<FoodStrategy, FoodStrategyPerformanceHint>>,
): void {
  const score = round(baseScore + getStatsBonus(strategy, stats) - (blockedBy.length * 20))
  candidates.push({
    strategy,
    score,
    risk,
    rationale,
    blockedBy,
  })
}

function compareCandidate(left: FoodStrategyCandidate, right: FoodStrategyCandidate): number {
  if (right.score !== left.score)
    return right.score - left.score
  return left.blockedBy.length - right.blockedBy.length
}

export function enumerateFoodStrategyCandidates(
  context: FoodPolicyContext,
  stats?: Partial<Record<FoodStrategy, FoodStrategyPerformanceHint>>,
): FoodStrategyCandidate[] {
  const candidates: FoodStrategyCandidate[] = []
  const targetFoodBuffer = Math.max(4, context.strategy.foodBufferTarget)
  const lowHealthThreshold = Math.max(LOW_HEALTH_THRESHOLD, context.strategy.lowHealthThreshold)
  const criticalThreshold = Math.max(CRITICAL_HEALTH_THRESHOLD, lowHealthThreshold - 3)
  const searchBudget = Math.max(2, context.strategy.localSearchWaypoints)
  const directFoodReserve = context.inventory.foodItems + context.inventory.cookedFoodItems
  const underPressure = context.food <= Math.min(8, targetFoodBuffer) || directFoodReserve <= 0
  const recovering = context.safetyStatus !== 'safe' || context.health <= lowHealthThreshold || context.nearbyHostiles > 0
  const highRisk = context.health <= criticalThreshold || context.safetyStatus === 'critical' || context.nearbyHostiles >= 2

  const cookBlockedBy: string[] = []
  if (isStrategyCoolingDown('cook_inventory', stats, context.now))
    cookBlockedBy.push('cooldown_active')
  if (context.inventory.rawMeatItems <= 0)
    cookBlockedBy.push('no_raw_meat')
  if (context.inventory.coal <= 0)
    cookBlockedBy.push('no_fuel')
  if (!context.inventory.hasFurnaceSupport)
    cookBlockedBy.push('no_furnace')
  pushCandidate(
    candidates,
    'cook_inventory',
    66 + (context.inventory.rawMeatItems * 3) + (underPressure ? 8 : 0) + Math.min(10, targetFoodBuffer),
    'low',
    'Cook available raw meat when furnace support and fuel already exist.',
    cookBlockedBy,
    stats,
  )

  const harvestBlockedBy: string[] = []
  if (isStrategyCoolingDown('harvest_local_crops', stats, context.now))
    harvestBlockedBy.push('cooldown_active')
  if (context.world.nearbyMatureCrops <= 0)
    harvestBlockedBy.push('no_mature_crops')
  pushCandidate(
    candidates,
    'harvest_local_crops',
    74 + (context.world.nearbyMatureCrops * 2) + (recovering ? 8 : 0) + Math.min(8, targetFoodBuffer),
    'low',
    'Prefer nearby mature crops because they are renewable and usually safer than hunting.',
    harvestBlockedBy,
    stats,
  )

  const huntBlockedBy: string[] = []
  if (isStrategyCoolingDown('hunt_local_animals', stats, context.now))
    huntBlockedBy.push('cooldown_active')
  if (context.world.nearbyPassiveAnimals <= 0)
    huntBlockedBy.push('no_passive_animals')
  if (context.health <= lowHealthThreshold)
    huntBlockedBy.push('strategy_low_health_guard')
  if (highRisk)
    huntBlockedBy.push('unsafe_hunt_window')
  pushCandidate(
    candidates,
    'hunt_local_animals',
    58 + (context.world.nearbyPassiveAnimals * 2) + (underPressure ? 12 : 0) - (recovering ? 10 : 0) - Math.round(targetFoodBuffer * 0.6),
    highRisk ? 'high' : recovering ? 'medium' : 'medium',
    'Use passive-animal hunting for quick local food when the area is stable enough.',
    huntBlockedBy,
    stats,
  )

  const farmBlockedBy: string[] = []
  if (isStrategyCoolingDown('setup_local_wheat_farm', stats, context.now))
    farmBlockedBy.push('cooldown_active')
  if (context.inventory.wheatSeeds < 4)
    farmBlockedBy.push('not_enough_wheat_seeds')
  if (context.inventory.hoes <= 0)
    farmBlockedBy.push('no_hoe')
  if (underPressure)
    farmBlockedBy.push('food_pressure_too_high_for_infrastructure')
  pushCandidate(
    candidates,
    'setup_local_wheat_farm',
    40 + (context.inventory.wheatSeeds * 1.5) + (context.isNearBase ? 8 : 0) + (context.inventory.waterBuckets > 0 ? 6 : 0) + Math.round(targetFoodBuffer * 0.8),
    'medium',
    'Bootstrap a local wheat farm when immediate hunger pressure is low enough to invest in infrastructure.',
    farmBlockedBy,
    stats,
  )

  const searchBlockedBy: string[] = []
  if (isStrategyCoolingDown('search_local_food_waypoint', stats, context.now))
    searchBlockedBy.push('cooldown_active')
  if (context.searchState.attempt >= searchBudget && context.searchState.sweep > 0)
    searchBlockedBy.push('search_budget_exhausted')
  pushCandidate(
    candidates,
    'search_local_food_waypoint',
    25 + (context.searchState.sweep * 2) + (context.searchState.attempt > 0 ? 4 : 0) + Math.min(6, searchBudget),
    recovering ? 'medium' : 'low',
    'Reposition the bounded local food scan when no direct option is currently visible.',
    searchBlockedBy,
    stats,
  )

  const resetBlockedBy = context.searchState.navFailureCount >= 2 || context.searchState.sweep >= 2 || context.searchState.attempt >= searchBudget
    ? []
    : ['search_not_exhausted']
  if (isStrategyCoolingDown('reset_food_search', stats, context.now))
    resetBlockedBy.push('cooldown_active')
  pushCandidate(
    candidates,
    'reset_food_search',
    18 + (context.searchState.navFailureCount * 6) + (context.searchState.sweep * 4),
    'low',
    'Reset the bounded food search after repeated navigation failure or exhausted sweeps.',
    resetBlockedBy,
    stats,
  )

  const skipBlockedBy: string[] = []
  if (isStrategyCoolingDown('skip', stats, context.now))
    skipBlockedBy.push('cooldown_active')
  pushCandidate(
    candidates,
    'skip',
    recovering ? 22 : 8,
    'low',
    'Pause instead of forcing risky food collection when the area is unstable.',
    skipBlockedBy,
    stats,
  )

  return candidates.sort(compareCandidate)
}

export function decideFoodStrategy(
  context: FoodPolicyContext,
  stats?: Partial<Record<FoodStrategy, FoodStrategyPerformanceHint>>,
): FoodPolicyDecision {
  const candidates = enumerateFoodStrategyCandidates(context, stats)
  const selected = candidates.find(candidate => candidate.blockedBy.length === 0) ?? candidates[0] ?? {
    strategy: 'skip' as FoodStrategy,
    score: 0,
    risk: 'low' as FoodRiskLevel,
    rationale: 'Fallback to skip when no food strategy candidates were available.',
    blockedBy: [],
  }

  return {
    strategy: selected.strategy,
    candidates,
    reason: selected.rationale,
    risk: selected.risk,
    selectedAt: context.now,
  }
}

export function computeFoodReward(input: FoodRewardInput): number {
  const survivalDelta = (input.foodAfter - input.foodBefore) * 2.5 + (input.healthAfter - input.healthBefore) * 1.5
  const directGain = input.directFoodDelta * 3.5
  const cookedGain = input.cookedFoodDelta * 2.5
  const rawGain = input.rawFoodDelta * 1.5
  const farmGain = (input.tilesPlanted ?? 0) * 0.8
  const seedPenalty = input.seedDelta < 0 ? Math.abs(input.seedDelta) * 0.4 : 0
  const durationPenalty = input.durationMs / 10_000
  const damagePenalty = Math.max(0, input.damageTaken ?? 0) * 3
  const riskPenalty = input.risk === 'high' ? 6 : input.risk === 'medium' ? 2.5 : 0
  const outcomePenalty = input.ok ? 0 : 12

  return round(
    survivalDelta
    + directGain
    + cookedGain
    + rawGain
    + farmGain
    - seedPenalty
    - durationPenalty
    - damagePenalty
    - riskPenalty
    - outcomePenalty,
  )
}
