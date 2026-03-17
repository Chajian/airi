import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { FoodPolicyStore } from './food-policy-store'

describe('FoodPolicyStore', () => {
  it('records food strategy outcomes and persists aggregated stats', () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-food-policy-store-'))
    const filePath = join(dir, 'food-policy-state.json')
    const store = new FoodPolicyStore(filePath)

    store.record({
      episodeId: 'food-1',
      turnId: 3,
      at: 10,
      missionStep: 'collect_food',
      strategy: 'harvest_local_crops',
      reason: 'Crops are safer than hunting.',
      context: {
        now: 10,
        health: 18,
        food: 6,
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
          wheatSeeds: 2,
          hoes: 1,
          coal: 0,
          furnaces: 0,
          waterBuckets: 0,
          breadCraftableCount: 0,
          hasFurnaceSupport: false,
        },
        world: {
          nearbyMatureCrops: 4,
          nearbyPassiveAnimals: 0,
        },
        searchState: {
          attempt: 0,
          sweep: 0,
          navFailureCount: 0,
        },
        strategy: {
          foodBufferTarget: 6,
          lowHealthThreshold: 8,
          localSearchWaypoints: 4,
          localScanRadius: 24,
        },
      },
      outcome: {
        ok: true,
        durationMs: 14000,
        error: null,
        healthBefore: 18,
        healthAfter: 18,
        foodBefore: 6,
        foodAfter: 8,
        directFoodDelta: 3,
        cookedFoodDelta: 0,
        rawFoodDelta: 0,
        seedDelta: -1,
        hoeDelta: 0,
        cropsHarvested: 3,
        rewardDelta: 9.4,
      },
    })

    const state = store.getState()
    expect(state.byStrategy.harvest_local_crops.runs).toBe(1)
    expect(state.byStrategy.harvest_local_crops.successes).toBe(1)
    expect(state.byStrategy.harvest_local_crops.averageReward).toBe(9.4)
    expect(existsSync(filePath)).toBe(true)
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      byStrategy: {
        harvest_local_crops: {
          runs: 1,
          successes: 1,
        },
      },
    })
  })
})
