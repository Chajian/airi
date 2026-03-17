import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { FoodRiskLevel, FoodStrategy } from './food-policy'

type JournalEntry =
  | {
    type: 'diagnosis'
    at: number
    turnId: number
    trigger: 'autonomy_tick' | 'autonomy_recovery_tick'
    severity: 'critical' | 'high' | 'medium' | 'low'
    rootCause: string
    summary: string
    suggestedTemplate: string | null
    missionStep: string
    missionTemplate: string | null
    survivalMode: string
    safetyStatus: string
    watchdogStatus: string
    rewardTotal: number
    strategyId: string
    strategyVersion: number
    selectedExperimentId: string | null
  }
  | {
    type: 'diagnosis_reflection'
    at: number
    turnId: number
    trigger: 'autonomy_tick' | 'autonomy_recovery_tick'
    rootCause: string
    reflection: string
    model: string
  }
  | {
    type: 'diagnosis_reflection_error'
    at: number
    turnId: number
    trigger: 'autonomy_tick' | 'autonomy_recovery_tick'
    rootCause: string
    error: string
    model: string
  }
  | {
    type: 'template_execution'
    at: number
    turnId: number
    patternId: string
    outcome: 'success' | 'failure' | 'neutral'
    detail: string
    missionStep: string
    rewardTotal: number
  }
  | {
    type: 'food_strategy_selected'
    at: number
    turnId: number
    missionStep: string
    strategy: FoodStrategy
    risk: FoodRiskLevel
    reason: string
    health: number
    food: number
    nearbyHostiles: number
    candidates: Array<{
      strategy: FoodStrategy
      score: number
      risk: FoodRiskLevel
    }>
  }
  | {
    type: 'food_strategy_result'
    at: number
    turnId: number
    missionStep: string
    strategy: FoodStrategy
    ok: boolean
    durationMs: number
    error: null | string
    directFoodDelta: number
    cookedFoodDelta: number
    rawFoodDelta: number
    seedDelta: number
    tilesPlanted: number
    animalsKilled: number
    cropsHarvested: number
    damageTaken: number
    rewardDelta: number
  }

function getDefaultJournalFilePath(): string {
  return join(process.cwd(), 'logs', 'autonomy', 'learning-journal.jsonl')
}

export class LearningJournal {
  constructor(private readonly journalFilePath: string = getDefaultJournalFilePath()) {}

  public record(entry: JournalEntry): void {
    try {
      mkdirSync(dirname(this.journalFilePath), { recursive: true })
      appendFileSync(this.journalFilePath, `${JSON.stringify(entry)}\n`, 'utf8')
    }
    catch {
      // Persistence is best-effort and should never block autonomy.
    }
  }
}
