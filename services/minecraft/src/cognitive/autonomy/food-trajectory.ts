import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { FoodPolicyContext, FoodStrategy } from './food-policy'

export interface FoodTrajectoryRecord {
  episodeId: string
  turnId: number
  at: number
  missionStep: string
  strategy: FoodStrategy
  reason: string
  context: FoodPolicyContext
  outcome: {
    ok: boolean
    durationMs: number
    error: null | string
    healthBefore: number
    healthAfter: number
    foodBefore: number
    foodAfter: number
    directFoodDelta: number
    cookedFoodDelta: number
    rawFoodDelta: number
    seedDelta: number
    hoeDelta: number
    tilesPrepared?: number
    tilesPlanted?: number
    replanted?: number
    animalsKilled?: number
    cropsHarvested?: number
    distanceTravelled?: number
    damageTaken?: number
    rewardDelta: number
  }
}

function getDefaultTrajectoryFilePath(): string {
  return join(process.cwd(), 'logs', 'autonomy', 'food-trajectory.jsonl')
}

export class FoodTrajectoryWriter {
  constructor(private readonly trajectoryFilePath: string = getDefaultTrajectoryFilePath()) {}

  public record(entry: FoodTrajectoryRecord): void {
    try {
      mkdirSync(dirname(this.trajectoryFilePath), { recursive: true })
      appendFileSync(this.trajectoryFilePath, `${JSON.stringify(entry)}\n`, 'utf8')
    }
    catch {
      // Persistence is best-effort and should never block autonomy.
    }
  }
}
