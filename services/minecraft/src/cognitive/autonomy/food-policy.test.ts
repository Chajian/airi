import { describe, expect, it } from 'vitest'

import { decideFoodStrategy, type FoodPolicyContext } from './food-policy'

function createContext(overrides: Partial<FoodPolicyContext> = {}): FoodPolicyContext {
  return {
    now: 1,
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
      foodBufferTarget: 6,
      lowHealthThreshold: 8,
      localSearchWaypoints: 4,
      localScanRadius: 24,
    },
    ...overrides,
  }
}

describe('food policy', () => {
  it('prefers nearby mature crops over hunting when both are available', () => {
    const decision = decideFoodStrategy(createContext({
      world: {
        nearbyMatureCrops: 3,
        nearbyPassiveAnimals: 4,
      },
    }))

    expect(decision.strategy).toBe('harvest_local_crops')
  })

  it('avoids hunting when health is critical even if animals are nearby', () => {
    const decision = decideFoodStrategy(createContext({
      health: 4,
      safetyStatus: 'critical',
      nearbyHostiles: 1,
      world: {
        nearbyMatureCrops: 0,
        nearbyPassiveAnimals: 5,
      },
    }))

    expect(decision.strategy).not.toBe('hunt_local_animals')
  })

  it('prefers cooking when raw meat, fuel, and furnace support are already available', () => {
    const decision = decideFoodStrategy(createContext({
      inventory: {
        foodItems: 0,
        cookedFoodItems: 0,
        rawMeatItems: 3,
        wheatSeeds: 0,
        hoes: 0,
        coal: 2,
        furnaces: 1,
        waterBuckets: 0,
        breadCraftableCount: 0,
        hasFurnaceSupport: true,
      },
    }))

    expect(decision.strategy).toBe('cook_inventory')
  })

  it('switches to wheat farm setup after search exhaustion when seeds and hoe exist', () => {
    const decision = decideFoodStrategy(createContext({
      food: 14,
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
    }))

    expect(decision.strategy).toBe('setup_local_wheat_farm')
  })

  it('uses promoted low-health thresholds to suppress hunting earlier', () => {
    const baseline = decideFoodStrategy(createContext({
      health: 10,
      food: 5,
      world: {
        nearbyMatureCrops: 0,
        nearbyPassiveAnimals: 4,
      },
    }))
    const promoted = decideFoodStrategy(createContext({
      health: 10,
      food: 5,
      world: {
        nearbyMatureCrops: 0,
        nearbyPassiveAnimals: 4,
      },
      strategy: {
        foodBufferTarget: 8,
        lowHealthThreshold: 10,
        localSearchWaypoints: 4,
        localScanRadius: 24,
      },
    }))

    expect(baseline.strategy).toBe('hunt_local_animals')
    expect(promoted.strategy).not.toBe('hunt_local_animals')
  })
})
