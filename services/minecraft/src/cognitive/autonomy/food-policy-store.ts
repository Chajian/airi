import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { FoodTrajectoryRecord } from './food-trajectory'
import type { FoodStrategy } from './food-policy'

const FOOD_STRATEGIES: FoodStrategy[] = [
  'cook_inventory',
  'harvest_local_crops',
  'hunt_local_animals',
  'setup_local_wheat_farm',
  'search_local_food_waypoint',
  'reset_food_search',
  'skip',
]

export interface FoodStrategyStats {
  strategy: FoodStrategy
  runs: number
  successes: number
  failures: number
  successRate: number
  averageReward: number
  averageDurationMs: number
  averageDirectFoodDelta: number
  averageDamageTaken: number
  cooldownUntil: null | number
  lastFailureReason: null | string
  updatedAt: number
}

export interface FoodPolicyState {
  byStrategy: Record<FoodStrategy, FoodStrategyStats>
  updatedAt: number
}

function getDefaultStateFilePath(): string {
  return join(process.cwd(), 'logs', 'autonomy', 'food-policy-state.json')
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}

function createStrategyStats(strategy: FoodStrategy, now: number): FoodStrategyStats {
  return {
    strategy,
    runs: 0,
    successes: 0,
    failures: 0,
    successRate: 0,
    averageReward: 0,
    averageDurationMs: 0,
    averageDirectFoodDelta: 0,
    averageDamageTaken: 0,
    cooldownUntil: null,
    lastFailureReason: null,
    updatedAt: now,
  }
}

function createEmptyState(now: number = Date.now()): FoodPolicyState {
  return {
    byStrategy: Object.fromEntries(FOOD_STRATEGIES.map(strategy => [strategy, createStrategyStats(strategy, now)])) as Record<FoodStrategy, FoodStrategyStats>,
    updatedAt: now,
  }
}

function isFoodStrategyStats(value: unknown): value is FoodStrategyStats {
  if (!value || typeof value !== 'object')
    return false
  const candidate = value as FoodStrategyStats
  return typeof candidate.strategy === 'string' && typeof candidate.runs === 'number'
}

function updateAverage(previousAverage: number, previousRuns: number, nextValue: number): number {
  if (previousRuns <= 0)
    return round(nextValue)
  return round(((previousAverage * previousRuns) + nextValue) / (previousRuns + 1))
}

export class FoodPolicyStore {
  private readonly stateFilePath: string
  private state: FoodPolicyState
  private lastPersistedState = ''

  constructor(stateFilePath: string = getDefaultStateFilePath()) {
    this.stateFilePath = stateFilePath
    this.state = createEmptyState()
    this.loadState()
  }

  public getState(): FoodPolicyState {
    return JSON.parse(JSON.stringify(this.state)) as FoodPolicyState
  }

  public getStats(strategy: FoodStrategy): FoodStrategyStats {
    return { ...this.state.byStrategy[strategy] }
  }

  public record(record: FoodTrajectoryRecord): void {
    const previous = this.state.byStrategy[record.strategy] ?? createStrategyStats(record.strategy, record.at)
    const nextRuns = previous.runs + 1
    const nextSuccesses = previous.successes + (record.outcome.ok ? 1 : 0)
    const nextFailures = previous.failures + (record.outcome.ok ? 0 : 1)

    this.state.byStrategy[record.strategy] = {
      strategy: record.strategy,
      runs: nextRuns,
      successes: nextSuccesses,
      failures: nextFailures,
      successRate: round(nextSuccesses / Math.max(1, nextRuns)),
      averageReward: updateAverage(previous.averageReward, previous.runs, record.outcome.rewardDelta),
      averageDurationMs: updateAverage(previous.averageDurationMs, previous.runs, record.outcome.durationMs),
      averageDirectFoodDelta: updateAverage(previous.averageDirectFoodDelta, previous.runs, record.outcome.directFoodDelta),
      averageDamageTaken: updateAverage(previous.averageDamageTaken, previous.runs, record.outcome.damageTaken ?? 0),
      cooldownUntil: previous.cooldownUntil && previous.cooldownUntil > record.at
        ? previous.cooldownUntil
        : null,
      lastFailureReason: record.outcome.ok ? null : record.outcome.error,
      updatedAt: record.at,
    }
    this.state.updatedAt = record.at
    this.persistState()
  }

  public coolDown(strategy: FoodStrategy, until: number, reason: string): void {
    const current = this.state.byStrategy[strategy] ?? createStrategyStats(strategy, Date.now())
    this.state.byStrategy[strategy] = {
      ...current,
      cooldownUntil: until,
      lastFailureReason: reason,
      updatedAt: Date.now(),
    }
    this.state.updatedAt = Date.now()
    this.persistState()
  }

  public clearCooldown(strategy: FoodStrategy): void {
    const current = this.state.byStrategy[strategy] ?? createStrategyStats(strategy, Date.now())
    this.state.byStrategy[strategy] = {
      ...current,
      cooldownUntil: null,
      updatedAt: Date.now(),
    }
    this.state.updatedAt = Date.now()
    this.persistState()
  }

  private loadState(): void {
    try {
      if (!existsSync(this.stateFilePath))
        return

      const raw = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as Partial<FoodPolicyState>
      const nextState = createEmptyState()
      for (const strategy of FOOD_STRATEGIES) {
        const candidate = raw.byStrategy?.[strategy]
        if (isFoodStrategyStats(candidate))
          nextState.byStrategy[strategy] = { ...candidate }
      }
      if (typeof raw.updatedAt === 'number')
        nextState.updatedAt = raw.updatedAt
      this.state = nextState
      this.lastPersistedState = JSON.stringify(this.state, null, 2)
    }
    catch {
      this.state = createEmptyState()
    }
  }

  private persistState(): void {
    try {
      const nextState = JSON.stringify(this.state, null, 2)
      if (nextState === this.lastPersistedState)
        return

      mkdirSync(dirname(this.stateFilePath), { recursive: true })
      writeFileSync(this.stateFilePath, nextState, 'utf8')
      this.lastPersistedState = nextState
    }
    catch {
      // Persistence is best-effort and should never block autonomy.
    }
  }
}
