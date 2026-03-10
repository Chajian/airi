import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { MissionManager } from './mission-manager'

function createManager() {
  const strategyStateFilePath = join(mkdtempSync(join(tmpdir(), 'airi-mission-manager-')), 'strategy-state.json')
  return new MissionManager(120000, { strategyStateFilePath })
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
    expect(result.mission.suggestedActions.map(action => action.tool)).toContain('collectBlocks')
    expect(result.mission.recoveryHint).toContain('nearest visible tree')
    expect(result.optimizer.telemetry.recent.autonomyTicks).toBe(1)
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

    const rawIron = manager.refresh(createBot([
      { name: 'oak_planks', count: 8 },
      { name: 'stick', count: 2 },
      { name: 'stone_pickaxe', count: 1 },
      { name: 'coal', count: 2 },
    ]), createQueue(), createEvent())
    expect(rawIron.mission.nextStepId).toBe('collect_raw_iron')
    expect(rawIron.mission.templatePatternId).toBe('resource.collect_raw_iron_local_scan')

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

  it('clears stale log-search navigation failure after backoff template runs', () => {
    const manager = createManager()
    manager.noteActionFailure('goToCoordinate', 'No path to the goal [reason=noPath]')
    manager.noteTemplateExecution('resource.log_search_backoff', 'neutral', 'reset bounded scan state')

    const result = manager.refresh(createBot([]), createQueue(), createEvent())

    expect(result.mission.nextStepId).toBe('collect_logs')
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
      { name: 'bread', count: 8 },
    ])
    const second = manager.refresh(stockedBot, createQueue(), createEvent())

    expect(second.strategy.active.mission.foodBufferTarget).toBeGreaterThan(8)
    expect(second.mission.stage).toBe('secure_food')
    expect(second.mission.nextStepId).toBe('secure_food_buffer')
  })
})
