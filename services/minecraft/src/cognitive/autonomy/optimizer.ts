import type { BotEvent } from '../types'

export type OptimizerFailureId
  = 'death_loop'
    | 'critical_damage_pressure'
    | 'food_insecurity'
    | 'food_search_dead_end'
    | 'unsafe_hunt_under_low_health'
    | 'farm_setup_low_roi'
    | 'resource_scan_dead_end'
    | 'action_timeout'
    | 'action_failure_burst'
    | 'giveup_loop'

export type OptimizerFocusArea = 'survival' | 'resource' | 'navigation' | 'planner'
export type OptimizerPriority = 'critical' | 'high' | 'medium' | 'low'

export interface OptimizerTelemetryState {
  lifetime: {
    autonomyTicks: number
    recoveryTicks: number
    actionSuccesses: number
    actionFailures: number
    giveUps: number
    deaths: number
  }
  recent: {
    windowMs: number
    autonomyTicks: number
    recoveryTicks: number
    actionSuccesses: number
    actionFailures: number
    giveUps: number
    deaths: number
    stalledTicks: number
    progressionMoments: number
  }
  reward: {
    survival: number
    progression: number
    reliabilityPenalty: number
    stagnationPenalty: number
    total: number
  }
  updatedAt: number
}

export interface TemplatePerformance {
  patternId: string
  runs: number
  successes: number
  failures: number
  neutral: number
  successRate: number
  lastOutcome: 'success' | 'failure' | 'neutral'
  lastDetail: null | string
  lastRunAt: number
}

export interface FailurePattern {
  id: OptimizerFailureId
  priority: OptimizerPriority
  occurrences: number
  confidence: number
  evidence: string
}

export interface StrategyCandidate {
  id: string
  priority: OptimizerPriority
  focusArea: OptimizerFocusArea
  rationale: string
  expectedImpact: string
  changes: string[]
}

export interface OptimizationTask {
  id: string
  priority: OptimizerPriority
  focusArea: OptimizerFocusArea
  title: string
  objective: string
  acceptance: string[]
  suggestedTools: string[]
  suggestedPatterns: string[]
  basedOn: OptimizerFailureId
}

export interface OptimizerState {
  telemetry: OptimizerTelemetryState
  failures: FailurePattern[]
  strategies: StrategyCandidate[]
  nextTask: OptimizationTask | null
  templates: TemplatePerformance[]
  summary: string
  updatedAt: number
}

export interface OptimizerMissionSnapshot {
  stage: string
  nextStepId: string
  nextStep: string
  blockers: string[]
  lastFailureReason: string | null
  foodStrategyHint?: null | string
  foodPressureLevel?: 'low' | 'medium' | 'high'
  lastProgressAt: number
  inventory: {
    logs: number
    planks: number
    sticks: number
    craftingTables: number
    cobblestone: number
    furnaces: number
    rawIron: number
    ironIngots: number
    coal: number
    foodItems: number
    cookedFoodItems?: number
    rawMeatItems?: number
    wheatSeeds?: number
    hoes?: number
    hasWoodenPickaxe: boolean
    hasStonePickaxe: boolean
    hasIronPickaxe: boolean
  }
}

export interface OptimizerWatchdogSnapshot {
  status: 'healthy' | 'idle' | 'stuck'
  idleForMs: number
  queueStalled: boolean
  reason: string
}

export interface OptimizerSafetySnapshot {
  status: 'safe' | 'recovering' | 'critical'
  health: number
  food: number
  recentDamageTaken: number | null
  recentDamageAgeMs: number | null
  recentDeaths: number
  lastDeathAgeMs: number | null
  deathLoopSuspected: boolean
  reason: string
}

interface OptimizerRefreshInput {
  event: BotEvent
  mission: OptimizerMissionSnapshot
  watchdog: OptimizerWatchdogSnapshot
  safety: OptimizerSafetySnapshot
}

interface EventCounter {
  at: number
}

interface FailureCounter extends EventCounter {
  detail: string
}

interface TemplateExecution extends EventCounter {
  patternId: string
  outcome: 'success' | 'failure' | 'neutral'
  detail: null | string
}

const RECENT_WINDOW_MS = 10 * 60_000

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function priorityWeight(priority: OptimizerPriority): number {
  switch (priority) {
    case 'critical': return 4
    case 'high': return 3
    case 'medium': return 2
    case 'low': return 1
  }
}

function isLogSearchNavigationDeadEnd(detail: string): boolean {
  const normalized = detail.toLowerCase()
  if (!normalized.includes('gotocoordinate'))
    return false
  return normalized.includes('no path')
    || normalized.includes('nopath')
    || normalized.includes('timeout')
    || normalized.includes('stagnation')
}

function isFoodSearchFailure(detail: string): boolean {
  const normalized = detail.toLowerCase()
  return normalized.includes('harvestcrops')
    || normalized.includes('huntanimals')
    || normalized.includes('setupwheatfarm')
    || (normalized.includes('gotocoordinate') && normalized.includes('interrupted'))
    || normalized.includes('path was stopped')
    || normalized.includes('no mature crops')
    || normalized.includes('no huntable animals')
    || normalized.includes('no nearby food')
}

function isFarmSetupFailure(detail: string): boolean {
  const normalized = detail.toLowerCase()
  return normalized.includes('setupwheatfarm')
    || normalized.includes('wheat farm')
    || normalized.includes('wheat_seeds')
    || normalized.includes('hoe')
}

function failureRank(id: OptimizerFailureId): number {
  switch (id) {
    case 'death_loop': return 7
    case 'critical_damage_pressure': return 6
    case 'unsafe_hunt_under_low_health': return 5
    case 'action_timeout': return 4
    case 'food_insecurity': return 3
    case 'food_search_dead_end': return 2
    case 'farm_setup_low_roi': return 2
    case 'action_failure_burst': return 2
    case 'giveup_loop': return 1
    case 'resource_scan_dead_end': return 1
  }
}

export class AutonomyOptimizer {
  private autonomyTickEvents: EventCounter[] = []
  private recoveryTickEvents: EventCounter[] = []
  private actionSuccessEvents: EventCounter[] = []
  private actionFailureEvents: FailureCounter[] = []
  private giveUpEvents: FailureCounter[] = []
  private deathEvents: EventCounter[] = []
  private stalledTickEvents: FailureCounter[] = []
  private progressionEvents: EventCounter[] = []
  private templateExecutions: TemplateExecution[] = []
  private previousRecentDeaths = 0
  private previousProgressAt = 0

  private state: OptimizerState = {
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
        windowMs: RECENT_WINDOW_MS,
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
    summary: 'No optimizer diagnosis available yet.',
    updatedAt: Date.now(),
  }

  public observe(input: OptimizerRefreshInput): OptimizerState {
    const now = Date.now()
    this.recordTick(input.event, now)
    this.recordDeaths(input.safety, now)
    this.recordProgress(input.mission.lastProgressAt)
    this.recordWatchdog(input.watchdog, now)
    this.trim(now)

    const telemetry = this.buildTelemetry(input, now)
    const failures = this.detectFailures(input, telemetry)
    const strategies = failures.map(failure => this.toStrategy(failure))
    const templates = this.buildTemplatePerformance()
    const nextTask = strategies.length > 0
      ? this.toTask(strategies[0], failures[0], input.mission, now)
      : null

    const headline = failures[0]
      ? `Top issue ${failures[0].id} (${failures[0].occurrences} recent signals).`
      : 'No dominant autonomy failure pattern detected.'
    const taskLine = nextTask ? ` Next task: ${nextTask.title}.` : ''

    this.state = {
      telemetry,
      failures,
      strategies,
      nextTask,
      templates,
      summary: `${headline}${taskLine}`,
      updatedAt: now,
    }

    return this.getState()
  }

  public noteActionSuccess(): void {
    const now = Date.now()
    this.actionSuccessEvents.push({ at: now })
    this.state.telemetry.lifetime.actionSuccesses += 1
    this.trim(now)
  }

  public noteActionFailure(tool: string, error: string): void {
    const now = Date.now()
    this.actionFailureEvents.push({ at: now, detail: `${tool}: ${error}` })
    this.state.telemetry.lifetime.actionFailures += 1
    this.trim(now)
  }

  public noteGiveUp(reason: string | undefined): void {
    const now = Date.now()
    this.giveUpEvents.push({ at: now, detail: reason ?? 'giveUp' })
    this.state.telemetry.lifetime.giveUps += 1
    this.trim(now)
  }

  public noteTemplateExecution(
    patternId: string,
    outcome: 'success' | 'failure' | 'neutral',
    detail?: string,
  ): void {
    if (typeof patternId !== 'string' || patternId.trim().length === 0)
      return

    const now = Date.now()
    this.templateExecutions.push({
      at: now,
      patternId: patternId.trim(),
      outcome,
      detail: detail ?? null,
    })
    this.trim(now)
  }

  public getState(): OptimizerState {
    return clone(this.state)
  }

  private recordTick(event: BotEvent, now: number): void {
    if (event.type !== 'system_alert' || event.source.type !== 'system')
      return

    const reason = (event.payload as { reason?: string })?.reason
    if (reason === 'autonomy_tick') {
      this.autonomyTickEvents.push({ at: now })
      this.state.telemetry.lifetime.autonomyTicks += 1
      return
    }

    if (reason === 'autonomy_recovery_tick') {
      this.recoveryTickEvents.push({ at: now })
      this.state.telemetry.lifetime.recoveryTicks += 1
    }
  }

  private recordDeaths(safety: OptimizerSafetySnapshot, now: number): void {
    if (safety.recentDeaths > this.previousRecentDeaths) {
      for (let index = this.previousRecentDeaths; index < safety.recentDeaths; index++)
        this.deathEvents.push({ at: now })
      this.state.telemetry.lifetime.deaths += safety.recentDeaths - this.previousRecentDeaths
    }

    this.previousRecentDeaths = safety.recentDeaths
  }

  private recordProgress(lastProgressAt: number): void {
    if (lastProgressAt > this.previousProgressAt) {
      this.progressionEvents.push({ at: lastProgressAt })
      this.previousProgressAt = lastProgressAt
    }
  }

  private recordWatchdog(watchdog: OptimizerWatchdogSnapshot, now: number): void {
    if (watchdog.status === 'stuck' || watchdog.queueStalled)
      this.stalledTickEvents.push({ at: now, detail: watchdog.reason })
  }

  private trim(now: number): void {
    const keep = <T extends EventCounter>(entries: T[]) => entries.filter(entry => now - entry.at <= RECENT_WINDOW_MS)
    this.autonomyTickEvents = keep(this.autonomyTickEvents)
    this.recoveryTickEvents = keep(this.recoveryTickEvents)
    this.actionSuccessEvents = keep(this.actionSuccessEvents)
    this.actionFailureEvents = keep(this.actionFailureEvents)
    this.giveUpEvents = keep(this.giveUpEvents)
    this.deathEvents = keep(this.deathEvents)
    this.stalledTickEvents = keep(this.stalledTickEvents)
    this.progressionEvents = keep(this.progressionEvents)
    this.templateExecutions = keep(this.templateExecutions)
  }

  private buildTelemetry(input: OptimizerRefreshInput, now: number): OptimizerTelemetryState {
    const progression = this.computeProgressionScore(input.mission)
    const survival = clamp(
      input.safety.health * 3
        + input.safety.food * 1.5
        - this.deathEvents.length * 20
        - (input.safety.status === 'critical' ? 15 : input.safety.status === 'recovering' ? 6 : 0),
      -100,
      100,
    )
    const reliabilityPenalty = this.actionFailureEvents.length * 4 + this.giveUpEvents.length * 8
    const stagnationPenalty = this.stalledTickEvents.length * 6 + (input.watchdog.status === 'stuck' ? 12 : input.watchdog.status === 'idle' ? 4 : 0)

    return {
      lifetime: clone(this.state.telemetry.lifetime),
      recent: {
        windowMs: RECENT_WINDOW_MS,
        autonomyTicks: this.autonomyTickEvents.length,
        recoveryTicks: this.recoveryTickEvents.length,
        actionSuccesses: this.actionSuccessEvents.length,
        actionFailures: this.actionFailureEvents.length,
        giveUps: this.giveUpEvents.length,
        deaths: this.deathEvents.length,
        stalledTicks: this.stalledTickEvents.length,
        progressionMoments: this.progressionEvents.length,
      },
      reward: {
        survival,
        progression,
        reliabilityPenalty,
        stagnationPenalty,
        total: Math.round((survival + progression - reliabilityPenalty - stagnationPenalty) * 10) / 10,
      },
      updatedAt: now,
    }
  }

  private buildTemplatePerformance(): TemplatePerformance[] {
    const performance = new Map<string, TemplatePerformance>()

    for (const execution of this.templateExecutions) {
      const current = performance.get(execution.patternId) ?? {
        patternId: execution.patternId,
        runs: 0,
        successes: 0,
        failures: 0,
        neutral: 0,
        successRate: 0,
        lastOutcome: execution.outcome,
        lastDetail: execution.detail,
        lastRunAt: execution.at,
      }

      current.runs += 1
      if (execution.outcome === 'success')
        current.successes += 1
      else if (execution.outcome === 'failure')
        current.failures += 1
      else
        current.neutral += 1
      current.lastOutcome = execution.outcome
      current.lastDetail = execution.detail
      current.lastRunAt = execution.at
      current.successRate = current.runs > 0
        ? Math.round((current.successes / current.runs) * 1000) / 1000
        : 0
      performance.set(execution.patternId, current)
    }

    return [...performance.values()].sort((left, right) => {
      if (right.lastRunAt !== left.lastRunAt)
        return right.lastRunAt - left.lastRunAt
      return right.runs - left.runs
    })
  }

  private computeProgressionScore(mission: OptimizerMissionSnapshot): number {
    const inventory = mission.inventory
    let score = 0
    score += Math.min(12, inventory.logs * 2)
    score += Math.min(12, inventory.planks)
    score += Math.min(8, inventory.sticks * 2)
    score += Math.min(12, inventory.cobblestone)
    score += inventory.hasWoodenPickaxe ? 8 : 0
    score += inventory.hasStonePickaxe ? 14 : 0
    score += inventory.furnaces > 0 ? 8 : 0
    score += Math.min(12, inventory.rawIron * 2)
    score += Math.min(18, inventory.ironIngots * 3)
    score += inventory.hasIronPickaxe ? 24 : 0
    return score
  }

  private detectFailures(input: OptimizerRefreshInput, telemetry: OptimizerTelemetryState): FailurePattern[] {
    const failures: FailurePattern[] = []
    const lastFailure = input.mission.lastFailureReason?.toLowerCase() ?? ''
    const recentGiveUpMentions = this.giveUpEvents.filter(event => event.detail.toLowerCase().includes('tree') || event.detail.toLowerCase().includes('log')).length
    const recentLogPathDeadEnds = this.actionFailureEvents.filter(event => isLogSearchNavigationDeadEnd(event.detail)).length
    const recentFoodDeadEnds = this.actionFailureEvents.filter(event => isFoodSearchFailure(event.detail)).length
    const recentFarmFailures = this.actionFailureEvents.filter(event => isFarmSetupFailure(event.detail)).length
    const recentFoodTemplateFailures = this.templateExecutions.filter(execution =>
      execution.patternId === 'resource.collect_food_local_scan' && execution.outcome === 'failure',
    ).length
    const foodMissionActive = input.mission.nextStepId === 'collect_food' || input.mission.nextStepId === 'secure_food_buffer'

    if (input.safety.deathLoopSuspected || telemetry.recent.deaths >= 2) {
      failures.push({
        id: 'death_loop',
        priority: 'critical',
        occurrences: Math.max(input.safety.recentDeaths, telemetry.recent.deaths),
        confidence: 0.95,
        evidence: input.safety.reason,
      })
    }

    if ((input.safety.status === 'critical' || input.safety.status === 'recovering') && input.safety.recentDamageAgeMs !== null) {
      failures.push({
        id: 'critical_damage_pressure',
        priority: input.safety.status === 'critical' ? 'critical' : 'high',
        occurrences: Math.max(1, telemetry.recent.deaths + (input.safety.recentDamageTaken ? 1 : 0)),
        confidence: 0.88,
        evidence: input.safety.reason,
      })
    }

    const urgentFoodPressure = input.mission.nextStepId === 'collect_food'
      || input.mission.nextStepId === 'eat_food'
      || input.mission.nextStepId === 'secure_food_buffer'
      || (input.mission.inventory.foodItems <= 0 && input.safety.food <= 10)
      || (input.mission.inventory.foodItems <= 1 && input.safety.health <= 8)
    if (urgentFoodPressure) {
      failures.push({
        id: 'food_insecurity',
        priority: input.safety.health <= 8 ? 'high' : 'medium',
        occurrences: Math.max(1, telemetry.recent.giveUps + telemetry.recent.recoveryTicks),
        confidence: 0.78,
        evidence: `foodItems=${input.mission.inventory.foodItems}; nextStep=${input.mission.nextStepId}`,
      })
    }

    if (foodMissionActive && (
      recentFoodDeadEnds > 0
      || recentFoodTemplateFailures > 0
      || lastFailure.includes('no mature crops')
      || lastFailure.includes('no huntable animals')
      || lastFailure.includes('no nearby food')
    )) {
      failures.push({
        id: 'food_search_dead_end',
        priority: input.mission.foodPressureLevel === 'high' ? 'high' : 'medium',
        occurrences: Math.max(1, recentFoodDeadEnds, recentFoodTemplateFailures),
        confidence: recentFoodDeadEnds > 0 ? 0.82 : 0.72,
        evidence: input.mission.lastFailureReason ?? 'Repeated local food scans without a stable result.',
      })
    }

    const huntPressureUnsafe = input.mission.foodStrategyHint === 'hunt_local_animals'
      && (input.safety.health <= 8 || input.safety.status !== 'safe')
    if (huntPressureUnsafe && (input.safety.recentDamageAgeMs !== null || lastFailure.includes('huntanimals'))) {
      failures.push({
        id: 'unsafe_hunt_under_low_health',
        priority: input.safety.health <= 5 ? 'critical' : 'high',
        occurrences: Math.max(1, input.safety.recentDamageTaken ? 1 : 0),
        confidence: 0.86,
        evidence: `foodStrategy=${input.mission.foodStrategyHint}; health=${input.safety.health}; safety=${input.safety.status}`,
      })
    }

    if (input.mission.foodStrategyHint === 'setup_local_wheat_farm' && (
      recentFarmFailures > 0
      || lastFailure.includes('setupwheatfarm')
      || lastFailure.includes('wheat farm')
      || lastFailure.includes('wheat_seeds')
      || lastFailure.includes('hoe')
    )) {
      failures.push({
        id: 'farm_setup_low_roi',
        priority: input.mission.foodPressureLevel === 'high' ? 'high' : 'medium',
        occurrences: Math.max(1, recentFarmFailures),
        confidence: recentFarmFailures > 0 ? 0.8 : 0.68,
        evidence: input.mission.lastFailureReason ?? 'Farm bootstrap consumed time without stabilizing food recovery.',
      })
    }

    if (input.mission.nextStepId === 'collect_logs' && (
      lastFailure.includes('tree')
      || lastFailure.includes('log')
      || isLogSearchNavigationDeadEnd(lastFailure)
      || recentGiveUpMentions > 0
      || recentLogPathDeadEnds > 0
    )) {
      failures.push({
        id: 'resource_scan_dead_end',
        priority: 'medium',
        occurrences: Math.max(1, recentGiveUpMentions, recentLogPathDeadEnds),
        confidence: recentLogPathDeadEnds > 0 ? 0.82 : 0.72,
        evidence: input.mission.lastFailureReason ?? 'Repeated local log scans without a reachable target.',
      })
    }

    if (input.watchdog.queueStalled || input.watchdog.status === 'stuck') {
      failures.push({
        id: 'action_timeout',
        priority: 'high',
        occurrences: Math.max(1, telemetry.recent.stalledTicks),
        confidence: 0.9,
        evidence: input.watchdog.reason,
      })
    }

    if (telemetry.recent.actionFailures >= 3) {
      failures.push({
        id: 'action_failure_burst',
        priority: 'medium',
        occurrences: telemetry.recent.actionFailures,
        confidence: 0.84,
        evidence: this.actionFailureEvents.slice(-3).map(item => item.detail).join(' | '),
      })
    }

    if (telemetry.recent.giveUps >= 2) {
      failures.push({
        id: 'giveup_loop',
        priority: 'medium',
        occurrences: telemetry.recent.giveUps,
        confidence: 0.8,
        evidence: this.giveUpEvents.slice(-3).map(item => item.detail).join(' | '),
      })
    }

    return failures.sort((left, right) => {
      const byPriority = priorityWeight(right.priority) - priorityWeight(left.priority)
      if (byPriority !== 0)
        return byPriority
      const byRank = failureRank(right.id) - failureRank(left.id)
      if (byRank !== 0)
        return byRank
      return right.occurrences - left.occurrences
    })
  }

  private toStrategy(failure: FailurePattern): StrategyCandidate {
    switch (failure.id) {
      case 'death_loop':
        return {
          id: 'survival.spawn_stabilize_then_resume',
          priority: 'critical',
          focusArea: 'survival',
          rationale: 'Repeated deaths indicate autonomy should stabilize the spawn area before attempting resource progression.',
          expectedImpact: 'Reduce deaths per 10-minute window and restore autonomous uptime.',
          changes: [
            'Prefer shelter, sleep, or cover-seeking before any gather mission after respawn.',
            'Gate gather/explore templates behind explicit safe-enough world checks.',
          ],
        }
      case 'critical_damage_pressure':
        return {
          id: 'survival.cover_heal_recover',
          priority: failure.priority,
          focusArea: 'survival',
          rationale: 'Damage pressure is dominating decision time, so survival recovery must become an active behavior instead of passive skip().',
          expectedImpact: 'Increase time alive long enough for later missions to execute.',
          changes: [
            'Add deterministic danger recovery templates.',
            'Bias mission selection toward food, cover, and sleep while damage signals are fresh.',
          ],
        }
      case 'food_insecurity':
        return {
          id: 'resource.food_buffer_before_progression',
          priority: failure.priority,
          focusArea: 'resource',
          rationale: 'The bot cannot sustain progression without a local food buffer.',
          expectedImpact: 'Reduce starvation stalls and improve long-horizon autonomy.',
          changes: [
            'Raise food buffer targets before tool progression resumes.',
            'Prefer low-risk crop/passive-animal loops near spawn.',
          ],
        }
      case 'food_search_dead_end':
        return {
          id: 'resource.food_search_recovery',
          priority: failure.priority,
          focusArea: 'resource',
          rationale: 'The current local food loop is exhausting visible options without yielding a stable food gain.',
          expectedImpact: 'Reduce repeated empty food sweeps and reacquire safe food more quickly.',
          changes: [
            'Prefer the highest-yield local food branch instead of repeating the same failed branch.',
            'Escalate to farm bootstrap or reset search only after bounded harvest and hunt checks fail.',
          ],
        }
      case 'unsafe_hunt_under_low_health':
        return {
          id: 'survival.disable_hunt_under_pressure',
          priority: failure.priority,
          focusArea: 'survival',
          rationale: 'Animal hunting is being attempted while the bot is already too fragile to absorb more risk.',
          expectedImpact: 'Reduce damage spirals caused by food recovery decisions under pressure.',
          changes: [
            'Gate huntAnimals behind a healthier safety window.',
            'Bias food recovery toward crops, cooking, or skip while danger remains active.',
          ],
        }
      case 'farm_setup_low_roi':
        return {
          id: 'resource.defer_farm_until_stable',
          priority: failure.priority,
          focusArea: 'resource',
          rationale: 'Farm setup is being attempted in the wrong conditions and is not producing near-term food stability.',
          expectedImpact: 'Reduce wasted ticks on farm bootstrap during urgent food recovery windows.',
          changes: [
            'Only allow setupWheatFarm when food pressure is low enough for infrastructure investment.',
            'Require seeds, hoe, and a calmer recovery window before retrying farm bootstrap.',
          ],
        }
      case 'resource_scan_dead_end':
        return {
          id: 'navigation.bounded_local_search',
          priority: failure.priority,
          focusArea: 'navigation',
          rationale: 'Repeated local scans without a resource target need bounded repositioning rather than indefinite retries.',
          expectedImpact: 'Increase chance of reacquiring wood without unsafe long-range wandering.',
          changes: [
            'Use fixed-radius waypoint search around a remembered origin.',
            'Reset search state once the resource target is reacquired.',
          ],
        }
      case 'action_timeout':
        return {
          id: 'navigation.timeout_backoff',
          priority: failure.priority,
          focusArea: 'navigation',
          rationale: 'Long-running actions need intermediate recovery steps instead of blind retries.',
          expectedImpact: 'Reduce watchdog-triggered stalls and unblock autonomy ticks.',
          changes: [
            'Switch from single long path attempts to shorter intermediate waypoints.',
            'Add timeout-aware fallback templates before retrying the same tool.',
          ],
        }
      case 'action_failure_burst':
        return {
          id: 'planner.expand_deterministic_templates',
          priority: failure.priority,
          focusArea: 'planner',
          rationale: 'Too many free-form tool failures means more repeated work should move into deterministic templates.',
          expectedImpact: 'Reduce invalid tool calls and planner variance.',
          changes: [
            'Convert high-frequency failure paths into structured templates.',
            'Prefer mission-specific tool shapes over open-ended LLM planning.',
          ],
        }
      case 'giveup_loop':
        return {
          id: 'planner.replace_giveup_with_recovery',
          priority: failure.priority,
          focusArea: 'planner',
          rationale: 'Repeated giveUp usage indicates missing recovery behaviors rather than a true terminal blocker.',
          expectedImpact: 'Keep autonomy progressing without requiring manual operator nudges.',
          changes: [
            'Replace non-terminal giveUp paths with bounded recovery actions.',
            'Reserve giveUp for unrecoverable or player-dependent blockers only.',
          ],
        }
    }
  }

  private toTask(
    strategy: StrategyCandidate,
    failure: FailurePattern,
    mission: OptimizerMissionSnapshot,
    now: number,
  ): OptimizationTask {
    const toolMap: Record<OptimizerFocusArea, string[]> = {
      survival: ['stop', 'consume', 'skip', 'goToBed'],
      resource: ['collectBlocks', 'attack', 'consume', 'harvestCrops', 'huntAnimals', 'setupWheatFarm', 'smeltItem', 'skip'],
      navigation: ['goToCoordinate', 'stop', 'skip'],
      planner: ['skip', 'chat'],
    }
    const patternMap: Partial<Record<OptimizerFailureId, string[]>> = {
      death_loop: ['resource.collect_food_local_scan'],
      critical_damage_pressure: ['resource.collect_food_local_scan'],
      food_search_dead_end: ['resource.collect_food_local_scan'],
      unsafe_hunt_under_low_health: ['resource.collect_food_local_scan'],
      farm_setup_low_roi: ['resource.collect_food_local_scan'],
      resource_scan_dead_end: ['resource.log_search_backoff', 'resource.collect_logs_local_scan'],
      food_insecurity: ['resource.collect_food_local_scan'],
    }

    return {
      id: `${failure.id}:${now}`,
      priority: strategy.priority,
      focusArea: strategy.focusArea,
      title: strategy.id,
      objective: `${strategy.expectedImpact} Current mission stage=${mission.stage}, nextStep=${mission.nextStepId}.`,
      acceptance: [
        `Reduce ${failure.id} signals compared with the last ${RECENT_WINDOW_MS}ms window.`,
        'Maintain or increase optimizer reward total after the strategy change.',
        'Avoid introducing a new death loop or stuck loop while applying the change.',
      ],
      suggestedTools: toolMap[strategy.focusArea],
      suggestedPatterns: patternMap[failure.id] ?? [],
      basedOn: failure.id,
    }
  }
}
