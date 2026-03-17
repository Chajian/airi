import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { FoodPolicyStore } from './food-policy-store'
import { MissionManager } from './mission-manager'

function createManager(options?: {
  foodPolicyStore?: FoodPolicyStore
}) {
  const strategyStateFilePath = join(mkdtempSync(join(tmpdir(), 'airi-mission-manager-')), 'strategy-state.json')
  return new MissionManager(120000, {
    strategyStateFilePath,
    foodPolicyStore: options?.foodPolicyStore,
  })
}

function createBot(items: Array<{ name: string, count: number }>, overrides: Record<string, unknown> = {}) {
  const runtimeBot = {
    health: 20,
    food: 20,
    inventory: {
      items: () => items,
    },
    entity: {
      position: { x: 0, y: 64, z: 0 },
    },
    ...overrides,
  }

  return {
    bot: runtimeBot,
    health: {
      value: runtimeBot.health,
      lastDamageTime: undefined,
      lastDamageTaken: undefined,
    },
  } as any
}

function createEvent(sourceId: string = 'autonomy:tick') {
  return {
    type: 'system_alert',
    payload: { reason: 'autonomy_tick' },
    source: { type: 'system', id: sourceId },
    timestamp: Date.now(),
  } as any
}

function createQueue(overrides: Record<string, unknown> = {}) {
  return {
    executing: null,
    counts: {
      total: 0,
      executing: 0,
      pending: 0,
    },
    ...overrides,
  } as any
}

describe('MissionManager', () => {
  it('guides the bot to collect logs when it has no early-game resources', () => {
    const manager = createManager()

    const result = manager.refresh(createBot([]), createQueue(), createEvent())

    expect(result.mission.stage).toBe('gather_wood')
    expect(result.mission.nextStepId).toBe('collect_logs')
    expect(result.mission.resourceDomain).toBe('logs')
    expect(result.mission.discoveryDecision?.domain).toBe('logs')
    expect(result.mission.suggestedActions.map(action => action.tool)).toContain('collectBlocks')
    expect(result.mission.recoveryHint).toContain('nearest visible tree')
    expect(result.optimizer.telemetry.recent.autonomyTicks).toBe(1)
  })

  it('emits food strategy hints for food recovery missions', () => {
    const manager = createManager()
    const runtimeBot = createBot([], {
      entities: {
        1: {
          name: 'cow',
          position: {
            x: 4,
            y: 64,
            z: 4,
            distanceTo(other: { x: number, y: number, z: number }) {
              return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
            },
          },
        },
      },
    })
    runtimeBot.bot.food = 5

    const result = manager.refresh(runtimeBot, createQueue(), createEvent())

    expect(result.mission.templatePatternId).toBe('resource.collect_food_local_scan')
    expect(result.mission.resourceDomain).toBe('food')
    expect(result.mission.discoveryDecision?.domain).toBe('food')
    expect(result.mission.foodStrategyHint).toBeTruthy()
    expect(result.mission.foodStrategyCandidates?.length).toBeGreaterThan(0)
    expect(result.mission.foodPressureLevel).toBe('high')
  })

  it('avoids recently cooled down food strategies when selecting hints', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'airi-food-policy-')), 'food-policy-state.json')
    const foodPolicyStore = new FoodPolicyStore(filePath)
    foodPolicyStore.coolDown('harvest_local_crops', Date.now() + 60_000, 'recent crop failure')
    const manager = createManager({ foodPolicyStore })
    const runtimeBot = createBot([], {
      entities: {
        1: {
          name: 'cow',
          position: {
            x: 4,
            y: 64,
            z: 4,
            distanceTo(other: { x: number, y: number, z: number }) {
              return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z)
            },
          },
        },
      },
      findBlocks: () => [{ x: 1, y: 64, z: 1 }],
      blockAt: () => ({
        name: 'wheat',
        getProperties: () => ({ age: 7 }),
      }),
    })
    runtimeBot.bot.food = 5

    const result = manager.refresh(runtimeBot, createQueue(), createEvent())

    expect(result.mission.foodStrategyCandidates?.find(candidate => candidate.strategy === 'harvest_local_crops')?.blockedBy).toContain('cooldown_active')
    expect(result.mission.foodStrategyHint).not.toBe('harvest_local_crops')
  })

  it('assigns deterministic craft templates for early bootstrap craft steps', () => {
    const manager = createManager()

    const planks = manager.refresh(createBot([
      { name: 'oak_log', count: 2 },
    ]), createQueue(), createEvent())
    expect(planks.mission.nextStepId).toBe('craft_planks')
    expect(planks.mission.templatePatternId).toBe('craft.planks_from_logs')

    const sticks = manager.refresh(createBot([
      { name: 'oak_planks', count: 4 },
    ]), createQueue(), createEvent())
    expect(sticks.mission.nextStepId).toBe('craft_sticks')
    expect(sticks.mission.templatePatternId).toBe('craft.sticks_from_planks')

    const woodenPickaxe = manager.refresh(createBot([
      { name: 'oak_planks', count: 4 },
      { name: 'stick', count: 2 },
    ]), createQueue(), createEvent())
    expect(woodenPickaxe.mission.nextStepId).toBe('craft_wooden_pickaxe')
    expect(woodenPickaxe.mission.templatePatternId).toBe('craft.wooden_pickaxe')

    const stonePickaxe = manager.refresh(createBot([
      { name: 'oak_planks', count: 4 },
      { name: 'stick', count: 2 },
      { name: 'cobblestone', count: 3 },
      { name: 'wooden_pickaxe', count: 1 },
    ]), createQueue(), createEvent())
    expect(stonePickaxe.mission.nextStepId).toBe('craft_stone_pickaxe')
    expect(stonePickaxe.mission.templatePatternId).toBe('craft.stone_pickaxe')

    const furnace = manager.refresh(createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'stick', count: 2 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'cobblestone', count: 8 },
      { name: 'coal', count: 1 },
      { name: 'raw_iron', count: 3 },
    ]), createQueue(), createEvent())
    expect(furnace.mission.nextStepId).toBe('craft_furnace')
    expect(furnace.mission.templatePatternId).toBe('craft.furnace')

    const coal = manager.refresh(createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'stick', count: 2 },
      { name: 'stone_pickaxe', count: 1 },
    ]), createQueue(), createEvent())
    expect(coal.mission.nextStepId).toBe('collect_coal')
    expect(coal.mission.templatePatternId).toBe('resource.collect_coal_local_scan')

    const charcoal = manager.refresh(createBot([
      { name: 'oak_log', count: 2 },
      { name: 'oak_planks', count: 2 },
      { name: 'stick', count: 2 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'furnace', count: 1 },
    ]), createQueue(), createEvent())
    expect(charcoal.mission.nextStepId).toBe('smelt_charcoal')
    expect(charcoal.mission.templatePatternId).toBe('craft.smelt_charcoal')

    const needsExtraWoodForCharcoal = manager.refresh(createBot([
      { name: 'oak_log', count: 1 },
      { name: 'stick', count: 2 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'furnace', count: 1 },
    ]), createQueue(), createEvent())
    expect(needsExtraWoodForCharcoal.mission.nextStepId).toBe('collect_logs')
    expect(needsExtraWoodForCharcoal.mission.templatePatternId).toBe('resource.collect_logs_local_scan')

    const needsLogInputForCharcoal = manager.refresh(createBot([
      { name: 'oak_planks', count: 4 },
      { name: 'stick', count: 2 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'furnace', count: 1 },
    ]), createQueue(), createEvent())
    expect(needsLogInputForCharcoal.mission.nextStepId).toBe('collect_logs')
    expect(needsLogInputForCharcoal.mission.templatePatternId).toBe('resource.collect_logs_local_scan')

    const rawIron = manager.refresh(createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'stick', count: 2 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'coal', count: 2 },
    ]), createQueue(), createEvent())
    expect(rawIron.mission.nextStepId).toBe('collect_raw_iron')
    expect(rawIron.mission.templatePatternId).toBe('resource.collect_raw_iron_local_scan')
    expect(rawIron.mission.resourceDomain).toBe('raw_iron')
    expect(rawIron.mission.discoveryDecision?.domain).toBe('raw_iron')

    const smelt = manager.refresh(createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'stick', count: 2 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'coal', count: 2 },
      { name: 'raw_iron', count: 3 },
      { name: 'furnace', count: 1 },
    ]), createQueue(), createEvent())
    expect(smelt.mission.nextStepId).toBe('smelt_raw_iron')
    expect(smelt.mission.templatePatternId).toBe('craft.smelt_raw_iron')

    const ironPickaxe = manager.refresh(createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'stick', count: 2 },
      { name: 'iron_ingot', count: 3 },
      { name: 'furnace', count: 1 },
      { name: 'coal', count: 1 },
    ]), createQueue(), createEvent())
    expect(ironPickaxe.mission.nextStepId).toBe('craft_iron_pickaxe')
    expect(ironPickaxe.mission.templatePatternId).toBe('craft.iron_pickaxe')
  })

  it('guides the bot through furnace recovery before smelting iron', () => {
    const manager = createManager()
    manager.noteActionFailure('smeltItem', 'furnace busy')

    const result = manager.refresh(createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'stick', count: 4 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'raw_iron', count: 3 },
      { name: 'coal', count: 2 },
      { name: 'cobblestone', count: 8 },
    ]), createQueue(), createEvent())

    expect(result.mission.stage).toBe('smelt_iron')
    expect(result.mission.nextStepId).toBe('craft_furnace')
    expect(result.mission.suggestedActions.map(action => action.tool)).toEqual(['craftRecipe', 'placeHere'])
    expect(result.mission.recoveryHint).toContain('Recent failure: smeltItem: furnace busy.')
  })

  it('keeps iron progression active after furnace bootstrap even when planks are low', () => {
    const manager = createManager()

    const result = manager.refresh(createBot([
      { name: 'iron_pickaxe', count: 1 },
      { name: 'oak_planks', count: 3 },
      { name: 'coal', count: 1 },
      { name: 'raw_iron', count: 3 },
      { name: 'furnace', count: 1 },
    ]), createQueue(), createEvent())

    expect(result.mission.stage).toBe('smelt_iron')
    expect(result.mission.nextStepId).toBe('smelt_raw_iron')
    expect(result.mission.templatePatternId).toBe('craft.smelt_raw_iron')
  })

  it('falls back to wood recovery when iron-pickaxe crafting is blocked by missing planks', () => {
    const manager = createManager()

    const noLogs = manager.refresh(createBot([
      { name: 'iron_ingot', count: 3 },
      { name: 'oak_planks', count: 1 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'furnace', count: 1 },
      { name: 'coal', count: 1 },
    ]), createQueue(), createEvent())

    expect(noLogs.mission.stage).toBe('smelt_iron')
    expect(noLogs.mission.nextStepId).toBe('collect_logs')
    expect(noLogs.mission.templatePatternId).toBe('resource.collect_logs_local_scan')

    const withLogs = manager.refresh(createBot([
      { name: 'iron_ingot', count: 3 },
      { name: 'oak_planks', count: 1 },
      { name: 'oak_log', count: 1 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'furnace', count: 1 },
      { name: 'coal', count: 1 },
    ]), createQueue(), createEvent())

    expect(withLogs.mission.stage).toBe('smelt_iron')
    expect(withLogs.mission.nextStepId).toBe('craft_planks')
    expect(withLogs.mission.templatePatternId).toBe('craft.planks_from_logs')
  })

  it('clears stale log-search navigation failure after backoff template runs', () => {
    const manager = createManager()
    manager.noteActionFailure('goToCoordinate', 'No path to the goal [reason=noPath]')
    manager.noteTemplateExecution('resource.log_search_backoff', 'neutral', 'reset bounded scan state')

    const result = manager.refresh(createBot([]), createQueue(), createEvent())

    expect(result.mission.nextStepId).toBe('collect_logs')
    expect(result.mission.lastFailureReason).toBeNull()
    expect(result.mission.recoveryHint).not.toContain('Recent failure: goToCoordinate')
  })

  it('treats successful return-to-base recovery as progress after a stuck food scan', () => {
    const manager = createManager()
    manager.noteActionFailure('goToCoordinate', 'Path was stopped [reason=interrupted]')
    manager.noteTemplateExecution('survival.return_to_safe_base', 'success', 'goToCoordinate')

    const result = manager.refresh(createBot([]), createQueue(), createEvent())

    expect(result.mission.lastFailureReason).toBeNull()
    expect(result.mission.recoveryHint).not.toContain('Recent failure: goToCoordinate')
  })

  it('marks the watchdog as stuck and interruptible when a control action stalls', () => {
    const strategyStateFilePath = join(mkdtempSync(join(tmpdir(), 'airi-mission-manager-')), 'strategy-state.json')
    const manager = new MissionManager(1000, { strategyStateFilePath })

    const result = manager.refresh(
      createBot([{ name: 'oak_log', count: 3 }]),
      createQueue({
        executing: {
          tool: 'goToCoordinate',
          startedAt: Date.now() - 1500,
        },
        counts: {
          total: 1,
          executing: 1,
          pending: 0,
        },
      }),
      createEvent(),
    )

    expect(result.watchdog.status).toBe('stuck')
    expect(result.watchdog.queueStalled).toBe(true)
    expect(result.watchdog.shouldInterrupt).toBe(true)
    expect(result.watchdog.reason).toContain('goToCoordinate')
  })

  it('detects a death loop and pauses autonomy', () => {
    const manager = createManager()
    const bot = createBot([{ name: 'oak_log', count: 3 }])

    manager.refresh(bot, createQueue(), createEvent())

    bot.bot.health = 0
    bot.health.lastDamageTime = Date.now()
    bot.health.lastDamageTaken = 20
    manager.refresh(bot, createQueue(), createEvent())

    bot.bot.health = 20
    manager.refresh(bot, createQueue(), createEvent())

    bot.bot.health = 0
    bot.health.lastDamageTime = Date.now()
    bot.health.lastDamageTaken = 20
    const result = manager.refresh(bot, createQueue(), createEvent())

    expect(result.safety.status).toBe('critical')
    expect(result.safety.deathLoopSuspected).toBe(true)
    expect(result.safety.shouldPauseAutonomy).toBe(true)
    expect(result.safety.shouldInterrupt).toBe(true)
    expect(result.safety.reason).toMatch(/Bot is dead|Repeated deaths detected/)
    expect(result.optimizer.failures[0]?.id).toBe('death_loop')
    expect(result.optimizer.nextTask?.basedOn).toBe('death_loop')
  })

  it('raises the food reserve target after food insecurity is repeatedly observed', () => {
    const manager = createManager()
    const emptyFoodBot = createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'iron_ingot', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'furnace', count: 1 },
      { name: 'coal', count: 2 },
    ], { food: 8 })

    const first = manager.refresh(emptyFoodBot, createQueue(), createEvent())
    expect(first.strategy.active.mission.foodBufferTarget).toBeGreaterThan(6)

    const stockedBot = createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'iron_pickaxe', count: 1 },
      { name: 'iron_ingot', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'furnace', count: 1 },
      { name: 'coal', count: 2 },
      { name: 'shield', count: 1 },
      { name: 'bucket', count: 1 },
      { name: 'bread', count: 8 },
    ])
    const second = manager.refresh(stockedBot, createQueue(), createEvent())

    expect(second.strategy.active.mission.foodBufferTarget).toBeGreaterThan(8)
    expect(second.mission.stage).not.toBe('secure_food')
    expect(second.mission.nextStepId).not.toBe('secure_food_buffer')
  })

  it('caps local secure_food buffering at eight items even when strategy target grows higher', () => {
    const manager = createManager()
    const bot = createBot([
      { name: 'iron_pickaxe', count: 1 },
      { name: 'shield', count: 1 },
      { name: 'bucket', count: 1 },
      { name: 'furnace', count: 1 },
      { name: 'coal', count: 2 },
      { name: 'bread', count: 8 },
    ])

    const first = manager.refresh(createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'iron_ingot', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'furnace', count: 1 },
      { name: 'coal', count: 2 },
    ], { food: 8 }), createQueue(), createEvent())
    expect(first.strategy.active.mission.foodBufferTarget).toBeGreaterThan(6)

    const second = manager.refresh(bot, createQueue(), createEvent())

    expect(second.mission.nextStepId).not.toBe('secure_food_buffer')
  })

  it('prioritizes local midgame gear before food buffering when already fully fed', () => {
    const manager = createManager()

    const result = manager.refresh(createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'iron_pickaxe', count: 1 },
      { name: 'iron_ingot', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'furnace', count: 1 },
      { name: 'coal', count: 2 },
    ]), createQueue(), createEvent())

    expect(result.mission.stage).toBe('prepare_midgame')
    expect(result.mission.nextStepId).toBe('craft_shield')
    expect(result.mission.templatePatternId).toBe('craft.shield')
  })

  it('does not treat position-only movement as progress during local raw iron collection', () => {
    vi.useFakeTimers()
    try {
      const strategyStateFilePath = join(mkdtempSync(join(tmpdir(), 'airi-mission-manager-')), 'strategy-state.json')
      const manager = new MissionManager(1000, { strategyStateFilePath })
      const bot = createBot([
        { name: 'stone_pickaxe', count: 1 },
        { name: 'coal', count: 2 },
      ])

      manager.refresh(bot, createQueue(), createEvent())

      bot.bot.entity.position = { x: 24, y: 64, z: 24 }
      vi.advanceTimersByTime(1200)

      const result = manager.refresh(bot, createQueue(), createEvent())

      expect(result.mission.nextStepId).toBe('collect_raw_iron')
      expect(result.watchdog.status).toBe('stuck')
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('downgrades raw-iron scan navigation-only template runs to neutral', () => {
    const manager = createManager()

    manager.noteTemplateExecution('resource.collect_raw_iron_local_scan', 'success', 'goToCoordinate')
    manager.refresh(createBot([
      { name: 'stone_pickaxe', count: 1 },
      { name: 'coal', count: 2 },
    ]), createQueue(), createEvent())

    const template = manager.getOptimizer().templates.find(item => item.patternId === 'resource.collect_raw_iron_local_scan')

    expect(template).toMatchObject({
      runs: 1,
      successes: 0,
      neutral: 1,
      lastOutcome: 'neutral',
      lastDetail: 'goToCoordinate',
    })
  })

  it('does not treat goToCoordinate as progress during secure_food_buffer', () => {
    vi.useFakeTimers()
    try {
      const strategyStateFilePath = join(mkdtempSync(join(tmpdir(), 'airi-mission-manager-')), 'strategy-state.json')
      const manager = new MissionManager(1000, { strategyStateFilePath })
      const bot = createBot([
        { name: 'iron_pickaxe', count: 1 },
        { name: 'shield', count: 1 },
        { name: 'bucket', count: 1 },
        { name: 'furnace', count: 1 },
        { name: 'iron_ingot', count: 3 },
        { name: 'coal', count: 2 },
      ])

      const first = manager.refresh(bot, createQueue(), createEvent())
      expect(first.mission.nextStepId).toBe('secure_food_buffer')

      vi.advanceTimersByTime(600)
      manager.noteActionSuccess('goToCoordinate')
      vi.advanceTimersByTime(600)

      const second = manager.refresh(bot, createQueue(), createEvent())
      expect(second.mission.nextStepId).toBe('secure_food_buffer')
      expect(second.watchdog.status).toBe('stuck')
    }
    finally {
      vi.useRealTimers()
    }
  })
})
