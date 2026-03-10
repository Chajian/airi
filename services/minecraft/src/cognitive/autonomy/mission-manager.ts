import type { Mineflayer } from '../../libs/mineflayer/core'
import type { BotEvent } from '../types'
import type { OptimizerState } from './optimizer'
import type { StrategyState } from './strategy-registry'

import { evaluateStrategyCandidate } from './policy-evaluator'
import { generateStrategyExperiments } from './experiment-generator'
import { AutonomyOptimizer } from './optimizer'
import { StrategyRegistry } from './strategy-registry'
import { type StrategyProfile } from './strategy-profile'

type ActionQueueSnapshot = {
  executing: null | {
    tool: string
    startedAt?: number
  }
  counts: {
    total: number
    executing: number
    pending: number
  }
}

export type MissionStage
  = 'survive'
    | 'gather_wood'
    | 'craft_stone_tools'
    | 'smelt_iron'
    | 'secure_food'
    | 'explore_progression'

export type MissionNextStepId
  = 'eat_food'
    | 'collect_food'
    | 'collect_logs'
    | 'craft_planks'
    | 'craft_sticks'
    | 'craft_wooden_pickaxe'
    | 'collect_cobblestone'
    | 'craft_stone_pickaxe'
    | 'collect_coal'
    | 'collect_raw_iron'
    | 'craft_furnace'
    | 'smelt_raw_iron'
    | 'craft_iron_pickaxe'
    | 'secure_food_buffer'
    | 'explore_progression'

export interface MissionActionHint {
  tool: string
  reason: string
}

export interface MissionState {
  stage: MissionStage
  objective: string
  reason: string
  nextStepId: MissionNextStepId
  templatePatternId: string | null
  nextStep: string
  blockers: string[]
  suggestedActions: MissionActionHint[]
  recoveryHint: string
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
    hasWoodenPickaxe: boolean
    hasStonePickaxe: boolean
    hasIronPickaxe: boolean
  }
  lastProgressAt: number
  lastProgressReason: string
  lastFailureReason: string | null
  updatedAt: number
}

export interface WatchdogState {
  status: 'healthy' | 'idle' | 'stuck'
  idleForMs: number
  queueStalled: boolean
  executingTool: string | null
  executingForMs: number | null
  stuckCount: number
  reason: string
  shouldInterrupt: boolean
  updatedAt: number
}

export interface SafetyState {
  status: 'safe' | 'recovering' | 'critical'
  health: number
  food: number
  recentDamageTaken: number | null
  recentDamageAgeMs: number | null
  recentDeaths: number
  lastDeathAgeMs: number | null
  deathLoopSuspected: boolean
  reason: string
  suggestedActions: MissionActionHint[]
  shouldInterrupt: boolean
  shouldPauseAutonomy: boolean
  updatedAt: number
}

type DerivedMission = Pick<MissionState,
  | 'stage'
  | 'objective'
  | 'reason'
  | 'nextStepId'
  | 'templatePatternId'
  | 'nextStep'
  | 'blockers'
  | 'suggestedActions'
  | 'recoveryHint'
  | 'inventory'
>

const LOG_ITEMS = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log']
const PLANK_ITEMS = ['oak_planks', 'birch_planks', 'spruce_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'mangrove_planks', 'cherry_planks']
const FOOD_ITEMS = [
  'bread',
  'cooked_beef',
  'cooked_porkchop',
  'cooked_mutton',
  'cooked_chicken',
  'cooked_rabbit',
  'baked_potato',
  'apple',
  'carrot',
  'potato',
  'beef',
  'porkchop',
  'mutton',
  'chicken',
  'rabbit',
]

function getInventoryItems(bot: Mineflayer['bot'] | undefined): Array<{ name: string, count: number }> {
  if (!bot?.inventory || typeof bot.inventory.items !== 'function')
    return []

  return bot.inventory.items()
}

function countItems(bot: Mineflayer['bot'] | undefined, names: string[]): number {
  const set = new Set(names)
  return getInventoryItems(bot)
    .filter(item => set.has(item.name))
    .reduce((sum, item) => sum + item.count, 0)
}

function hasItem(bot: Mineflayer['bot'] | undefined, names: string[]): boolean {
  return countItems(bot, names) > 0
}

function mission(params: Omit<DerivedMission, 'blockers' | 'suggestedActions'> & {
  blockers?: string[]
  suggestedActions?: MissionActionHint[]
}): DerivedMission {
  return {
    ...params,
    blockers: params.blockers ?? [],
    suggestedActions: params.suggestedActions ?? [],
  }
}

function buildRecoveryHint(base: string, lastFailureReason: string | null): string {
  if (!lastFailureReason)
    return base

  return `${base} Avoid blindly repeating the last failed step until you confirm a new condition or a safer fallback. Recent failure: ${lastFailureReason}.`
}

function deriveMission(bot: Mineflayer, lastFailureReason: string | null, profile: StrategyProfile): DerivedMission {
  const runtimeBot = bot?.bot
  const inventory = {
    logs: countItems(runtimeBot, LOG_ITEMS),
    planks: countItems(runtimeBot, PLANK_ITEMS),
    sticks: countItems(runtimeBot, ['stick']),
    craftingTables: countItems(runtimeBot, ['crafting_table']),
    cobblestone: countItems(runtimeBot, ['cobblestone', 'cobbled_deepslate']),
    furnaces: countItems(runtimeBot, ['furnace']),
    rawIron: countItems(runtimeBot, ['raw_iron']),
    ironIngots: countItems(runtimeBot, ['iron_ingot']),
    coal: countItems(runtimeBot, ['coal', 'charcoal']),
    foodItems: countItems(runtimeBot, FOOD_ITEMS),
    hasWoodenPickaxe: hasItem(runtimeBot, ['wooden_pickaxe']),
    hasStonePickaxe: hasItem(runtimeBot, ['stone_pickaxe']),
    hasIronPickaxe: hasItem(runtimeBot, ['iron_pickaxe']),
  }
  const health = typeof runtimeBot?.health === 'number' ? runtimeBot.health : 20
  const food = typeof runtimeBot?.food === 'number' ? runtimeBot.food : 20
  const hasAnyPickaxe = inventory.hasWoodenPickaxe || inventory.hasStonePickaxe || inventory.hasIronPickaxe

  if (health <= profile.survival.lowHealthThreshold || food <= 6) {
    if (inventory.foodItems > 0) {
      return mission({
        stage: 'survive',
        objective: 'Stabilize health and hunger before doing risky work.',
        reason: `health=${health}, food=${food}, food_items=${inventory.foodItems}`,
        nextStepId: 'eat_food',
        templatePatternId: null,
        nextStep: 'Eat immediately from inventory, then reassess the early-game mission.',
        suggestedActions: [
          { tool: 'consume', reason: 'Fastest safe recovery when food is already available.' },
          { tool: 'skip', reason: 'Pause after eating if more observation is needed.' },
        ],
        recoveryHint: buildRecoveryHint('Prefer healing over mining, combat, or long-distance pathing until hunger and health recover.', lastFailureReason),
        inventory,
      })
    }

    return mission({
      stage: 'survive',
      objective: 'Stabilize health and hunger before doing risky work.',
      reason: `health=${health}, food=${food}, food_items=${inventory.foodItems}`,
      nextStepId: 'collect_food',
      templatePatternId: 'resource.collect_food_local_scan',
      nextStep: 'Get safe nearby food before resuming mining or exploration.',
      blockers: ['No edible food is currently in inventory.'],
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Pick up low-risk food blocks such as crops if nearby.' },
        { tool: 'attack', reason: 'Hunt passive animals only when the area is safe and the target is close.' },
        { tool: 'skip', reason: 'Do nothing if no safe food source is confirmed yet.' },
      ],
      recoveryHint: buildRecoveryHint('Avoid caves and risky fights while health or hunger is low. Recover first with the smallest safe step available.', lastFailureReason),
      inventory,
    })
  }

  if (!hasAnyPickaxe && inventory.logs <= 0 && inventory.planks <= 0) {
    return mission({
      stage: 'gather_wood',
      objective: 'Collect nearby logs and convert some into planks.',
      reason: 'No wood reserves or pickaxe available.',
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
      nextStep: `Collect at least 3 nearby logs so crafting can start. Keep the search bounded to roughly ${profile.navigation.localSearchWaypoints} local reposition points within ${profile.navigation.localScanRadius} blocks.`,
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Primary early-game resource collection for wood.' },
        { tool: 'skip', reason: 'Wait rather than wandering if no safe tree target is confirmed.' },
      ],
      recoveryHint: buildRecoveryHint('Stay near the spawn area and prefer the nearest visible tree instead of long pathing.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.planks < profile.mission.plankTarget) {
    if (inventory.logs <= 0) {
      return mission({
        stage: 'gather_wood',
        objective: 'Turn raw wood into enough basic crafting material.',
        reason: `logs=${inventory.logs}, planks=${inventory.planks}`,
        nextStepId: 'collect_logs',
        templatePatternId: 'resource.collect_logs_local_scan',
        nextStep: `Collect more logs because current planks are not enough for the first tool chain. Keep scans local (radius~${profile.navigation.localScanRadius}).`,
        blockers: ['Not enough remaining logs to craft the missing planks.'],
        suggestedActions: [
          { tool: 'collectBlocks', reason: 'Collect the missing logs before attempting more crafting.' },
          { tool: 'skip', reason: 'Wait if no safe tree target is confirmed yet.' },
        ],
        recoveryHint: buildRecoveryHint('Do not stall on partial wood materials. Refill logs first, then resume plank crafting.', lastFailureReason),
        inventory,
      })
    }

    return mission({
      stage: 'gather_wood',
      objective: 'Turn raw wood into enough basic crafting material.',
      reason: `logs=${inventory.logs}, planks=${inventory.planks}`,
      nextStepId: 'craft_planks',
      templatePatternId: 'craft.planks_from_logs',
      nextStep: 'Craft planks from the logs already in inventory.',
      blockers: inventory.logs > 0 ? [] : ['No logs are available for converting into planks.'],
      suggestedActions: [
        { tool: 'craftRecipe', reason: 'Convert logs into planks without leaving the current area.' },
        { tool: 'recipePlan', reason: 'Confirm plank output if the available wood type is unclear.' },
      ],
      recoveryHint: buildRecoveryHint('Do not start mining until you have enough planks for sticks and the first pickaxe.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.sticks < profile.mission.stickTarget) {
    return mission({
      stage: 'craft_stone_tools',
      objective: 'Bootstrap the first mining tool.',
      reason: `planks=${inventory.planks}, sticks=${inventory.sticks}`,
      nextStepId: 'craft_sticks',
      templatePatternId: 'craft.sticks_from_planks',
      nextStep: 'Craft sticks so a pickaxe recipe becomes available.',
      suggestedActions: [
        { tool: 'craftRecipe', reason: 'Sticks unlock wooden and stone tools.' },
        { tool: 'recipePlan', reason: 'Verify stick count before crafting only if inventory looks inconsistent.' },
      ],
      recoveryHint: buildRecoveryHint('Keep the bootstrap path short: planks -> sticks -> wooden pickaxe.', lastFailureReason),
      inventory,
    })
  }

  if (!hasAnyPickaxe) {
    return mission({
      stage: 'craft_stone_tools',
      objective: 'Bootstrap the first mining tool.',
      reason: `sticks=${inventory.sticks}, planks=${inventory.planks}, crafting_table=${inventory.craftingTables}`,
      nextStepId: 'craft_wooden_pickaxe',
      templatePatternId: 'craft.wooden_pickaxe',
      nextStep: 'Craft a wooden pickaxe so stone collection can start.',
      suggestedActions: [
        { tool: 'craftRecipe', reason: 'A wooden pickaxe is the minimum requirement for cobblestone.' },
        { tool: 'recipePlan', reason: 'Inspect the full recipe if the craft keeps failing.' },
      ],
      recoveryHint: buildRecoveryHint('Do not hand-write complex crafting logic. Use craftRecipe for the pickaxe, then verify inventory changed.', lastFailureReason),
      inventory,
    })
  }

  if (!inventory.hasStonePickaxe && inventory.cobblestone < profile.mission.cobblestoneForStonePickaxe) {
    return mission({
      stage: 'craft_stone_tools',
      objective: 'Upgrade from wood to stable stone tools.',
      reason: `wooden_pickaxe=${inventory.hasWoodenPickaxe}, cobblestone=${inventory.cobblestone}`,
      nextStepId: 'collect_cobblestone',
      templatePatternId: 'resource.collect_cobblestone_local_scan',
      nextStep: `Mine enough cobblestone for at least one stone pickaxe. Prefer short local trips over pathing farther than about ${profile.navigation.localScanRadius} blocks.`,
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Collect the missing cobblestone directly.' },
        { tool: 'mineBlockAt', reason: 'Use only when a specific safe stone block is already identified.' },
      ],
      recoveryHint: buildRecoveryHint('Mine only the minimum nearby stone needed for the upgrade before doing anything deeper.', lastFailureReason),
      inventory,
    })
  }

  if (!inventory.hasStonePickaxe) {
    return mission({
      stage: 'craft_stone_tools',
      objective: 'Get a usable pickaxe and enough cobblestone for basic tools.',
      reason: `stone_pickaxe=${inventory.hasStonePickaxe}, cobblestone=${inventory.cobblestone}, sticks=${inventory.sticks}`,
      nextStepId: 'craft_stone_pickaxe',
      templatePatternId: 'craft.stone_pickaxe',
      nextStep: 'Craft a stone pickaxe before moving on to iron progression.',
      suggestedActions: [
        { tool: 'craftRecipe', reason: 'Stone pickaxe unlocks efficient ore collection.' },
        { tool: 'recipePlan', reason: 'Use this if the stone pickaxe craft fails unexpectedly.' },
      ],
      recoveryHint: buildRecoveryHint('After the stone pickaxe is crafted, stop improvising and move cleanly into coal and iron collection.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.coal < 1) {
    return mission({
      stage: 'smelt_iron',
      objective: 'Prepare the smelting chain for iron tools.',
      reason: `coal=${inventory.coal}, raw_iron=${inventory.rawIron}, iron_ingot=${inventory.ironIngots}`,
      nextStepId: 'collect_coal',
      templatePatternId: 'resource.collect_coal_local_scan',
      nextStep: 'Collect coal or charcoal so iron can be smelted.',
      blockers: ['Furnace smelting requires coal or charcoal fuel.'],
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Gather coal ore before attempting furnace work.' },
        { tool: 'skip', reason: 'Pause instead of forcing smelting without fuel.' },
      ],
      recoveryHint: buildRecoveryHint('Do not call smeltItem until fuel is confirmed in inventory.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.rawIron + inventory.ironIngots < profile.mission.ironIngotTarget) {
    return mission({
      stage: 'smelt_iron',
      objective: 'Gather enough iron to unlock the iron tool tier.',
      reason: `raw_iron=${inventory.rawIron}, iron_ingot=${inventory.ironIngots}`,
      nextStepId: 'collect_raw_iron',
      templatePatternId: 'resource.collect_raw_iron_local_scan',
      nextStep: `Mine enough raw iron to reach at least ${profile.mission.ironIngotTarget} total iron units.`,
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Primary method for acquiring raw iron.' },
        { tool: 'skip', reason: 'Do not wander deeper if no safe iron target is visible yet.' },
      ],
      recoveryHint: buildRecoveryHint('Use the stone pickaxe and stay on shallow, low-risk ore targets first.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.furnaces < 1) {
    if (inventory.cobblestone < profile.mission.cobblestoneForFurnace) {
      return mission({
        stage: 'smelt_iron',
        objective: 'Prepare the smelting chain for iron tools.',
        reason: `furnace=${inventory.furnaces}, cobblestone=${inventory.cobblestone}`,
        nextStepId: 'collect_cobblestone',
        templatePatternId: 'resource.collect_cobblestone_local_scan',
        nextStep: 'Collect enough cobblestone to craft a furnace.',
        blockers: [`${profile.mission.cobblestoneForFurnace} cobblestone are required before a furnace can be crafted.`],
        suggestedActions: [
          { tool: 'collectBlocks', reason: 'Mine the extra cobblestone required for the furnace.' },
          { tool: 'mineBlockAt', reason: 'Use only for a specific known-safe stone block.' },
        ],
        recoveryHint: buildRecoveryHint('Do not attempt smelting until furnace materials are secured locally.', lastFailureReason),
        inventory,
      })
    }

    return mission({
      stage: 'smelt_iron',
      objective: 'Prepare the smelting chain for iron tools.',
      reason: `furnace=${inventory.furnaces}, cobblestone=${inventory.cobblestone}`,
      nextStepId: 'craft_furnace',
      templatePatternId: 'craft.furnace',
      nextStep: 'Craft a furnace so raw iron can be smelted nearby.',
      suggestedActions: [
        { tool: 'craftRecipe', reason: 'Craft the furnace immediately with existing cobblestone.' },
        { tool: 'placeHere', reason: 'Place the furnace nearby after crafting so smelting can begin.' },
      ],
      recoveryHint: buildRecoveryHint('Keep the furnace local. Avoid long relocation before the first iron smelt is complete.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.ironIngots < profile.mission.ironIngotTarget) {
    return mission({
      stage: 'smelt_iron',
      objective: 'Convert raw iron into usable ingots.',
      reason: `raw_iron=${inventory.rawIron}, iron_ingot=${inventory.ironIngots}, coal=${inventory.coal}, furnace=${inventory.furnaces}`,
      nextStepId: 'smelt_raw_iron',
      templatePatternId: 'craft.smelt_raw_iron',
      nextStep: `Smelt raw iron into at least ${profile.mission.ironIngotTarget} iron ingots.`,
      blockers: inventory.rawIron > 0 ? [] : ['No raw iron is currently available to smelt.'],
      suggestedActions: [
        { tool: 'smeltItem', reason: 'Primary action for converting raw iron into ingots.' },
        { tool: 'clearFurnace', reason: 'Recover from a blocked furnace if smelting fails because it is occupied.' },
      ],
      recoveryHint: buildRecoveryHint('Only use smeltItem when raw iron, fuel, and a furnace are all present. Clear a blocked furnace before retrying.', lastFailureReason),
      inventory,
    })
  }

  if (!inventory.hasIronPickaxe) {
    if (inventory.sticks < profile.mission.stickTarget) {
      return mission({
        stage: 'smelt_iron',
        objective: 'Convert early-game resources into an iron pickaxe.',
        reason: `iron_ingot=${inventory.ironIngots}, sticks=${inventory.sticks}, planks=${inventory.planks}`,
        nextStepId: 'craft_sticks',
        templatePatternId: 'craft.sticks_from_planks',
        nextStep: 'Craft sticks so the iron pickaxe recipe can be completed.',
        blockers: inventory.planks >= profile.mission.stickTarget ? [] : ['Need more planks before sticks can be crafted.'],
        suggestedActions: inventory.planks >= profile.mission.stickTarget
          ? [
              { tool: 'craftRecipe', reason: 'Craft sticks now so the iron pickaxe is unblocked.' },
              { tool: 'recipePlan', reason: 'Use this if stick crafting fails unexpectedly.' },
            ]
          : [
              { tool: 'craftRecipe', reason: 'Craft planks first, then craft sticks.' },
              { tool: 'recipePlan', reason: 'Confirm the missing wood intermediate materials.' },
            ],
        recoveryHint: buildRecoveryHint('Keep the final iron upgrade deterministic: ensure sticks, then craft the pickaxe immediately.', lastFailureReason),
        inventory,
      })
    }

    return mission({
      stage: 'smelt_iron',
      objective: 'Convert early-game resources into an iron pickaxe.',
      reason: `iron_pickaxe=${inventory.hasIronPickaxe}, iron_ingot=${inventory.ironIngots}, sticks=${inventory.sticks}`,
      nextStepId: 'craft_iron_pickaxe',
      templatePatternId: 'craft.iron_pickaxe',
      nextStep: 'Craft an iron pickaxe to unlock higher-tier progression.',
      suggestedActions: [
        { tool: 'craftRecipe', reason: 'Craft the iron pickaxe now that smelting prerequisites are met.' },
        { tool: 'equip', reason: 'Equip the new pickaxe immediately after crafting.' },
      ],
      recoveryHint: buildRecoveryHint('Do not keep mining with stone once the iron pickaxe is craftable. Finish the upgrade and verify it is in inventory.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.foodItems < profile.mission.foodBufferTarget) {
    return mission({
      stage: 'secure_food',
      objective: 'Build a small food reserve before extended exploration.',
      reason: `food_items=${inventory.foodItems}`,
      nextStepId: 'secure_food_buffer',
      templatePatternId: 'resource.collect_food_local_scan',
      nextStep: `Collect a safe food buffer of about ${profile.mission.foodBufferTarget} items before leaving the local area.`,
      blockers: inventory.foodItems > 0 ? [] : ['Food reserves are currently empty.'],
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Gather crops or other easy food blocks if available.' },
        { tool: 'attack', reason: 'Hunt passive animals only when the path and area are safe.' },
        { tool: 'consume', reason: 'Eat first if hunger is already below a comfortable threshold.' },
      ],
      recoveryHint: buildRecoveryHint('Avoid long cave or night exploration until at least a small food buffer is secured.', lastFailureReason),
      inventory,
    })
  }

  return mission({
    stage: 'explore_progression',
    objective: 'Progress safely toward stronger gear, better resources, and the nether path.',
    reason: 'Basic survival baseline is satisfied.',
    nextStepId: 'explore_progression',
    templatePatternId: null,
    nextStep: 'Scout nearby safe terrain for the next deterministic upgrade, not random wandering.',
    suggestedActions: [
      { tool: 'collectBlocks', reason: 'Gather the next visible low-risk resource target.' },
      { tool: 'recipePlan', reason: 'Plan the next important craft before spending materials.' },
      { tool: 'skip', reason: 'Observe first if the next progression target is unclear.' },
    ],
    recoveryHint: buildRecoveryHint('Prefer short, verified progression loops over long autonomous detours.', lastFailureReason),
    inventory,
  })
}

export class MissionManager {
  private readonly optimizer: AutonomyOptimizer
  private readonly strategyRegistry: StrategyRegistry
  private state: MissionState | null = null
  private watchdog: WatchdogState = {
    status: 'healthy',
    idleForMs: 0,
    queueStalled: false,
    executingTool: null,
    executingForMs: null,
    stuckCount: 0,
    reason: 'No issues detected.',
    shouldInterrupt: false,
    updatedAt: Date.now(),
  }
  private safety: SafetyState = {
    status: 'safe',
    health: 20,
    food: 20,
    recentDamageTaken: null,
    recentDamageAgeMs: null,
    recentDeaths: 0,
    lastDeathAgeMs: null,
    deathLoopSuspected: false,
    reason: 'No immediate danger detected.',
    suggestedActions: [],
    shouldInterrupt: false,
    shouldPauseAutonomy: false,
    updatedAt: Date.now(),
  }
  private lastProgressSignature: string | null = null
  private lastProgressAt = Date.now()
  private lastProgressReason = 'startup'
  private lastFailureReason: string | null = null
  private previousHealth = 20
  private recentDeathTimestamps: number[] = []

  constructor(
    private readonly watchdogStuckMs: number,
    options?: {
      strategyStateFilePath?: string
    },
  ) {
    this.optimizer = new AutonomyOptimizer()
    this.strategyRegistry = new StrategyRegistry(Date.now(), options?.strategyStateFilePath)
  }

  public refresh(bot: Mineflayer, actionQueue: ActionQueueSnapshot, event: BotEvent): { mission: MissionState, watchdog: WatchdogState, safety: SafetyState, optimizer: OptimizerState, strategy: StrategyState } {
    const now = Date.now()
    const activeStrategy = this.strategyRegistry.getActiveProfile()
    const derived = deriveMission(bot, this.lastFailureReason, activeStrategy)
    const runtimeBot = bot?.bot
    const health = typeof runtimeBot?.health === 'number' ? runtimeBot.health : 20
    const food = typeof runtimeBot?.food === 'number' ? runtimeBot.food : 20
    const recentDamageAgeMs = typeof bot?.health?.lastDamageTime === 'number'
      ? now - bot.health.lastDamageTime
      : null
    const recentDamageTaken = typeof bot?.health?.lastDamageTaken === 'number'
      ? bot.health.lastDamageTaken
      : null
    const tookFatalDamageThisRefresh = this.previousHealth > 0 && health <= 0
    if (tookFatalDamageThisRefresh)
      this.recentDeathTimestamps.push(now)
    this.previousHealth = health
    this.recentDeathTimestamps = this.recentDeathTimestamps.filter(timestamp => now - timestamp <= activeStrategy.survival.deathLoopWindowMs)
    const recentDeaths = this.recentDeathTimestamps.length
    const lastDeathAt = recentDeaths > 0 ? this.recentDeathTimestamps[recentDeaths - 1] : null
    const lastDeathAgeMs = lastDeathAt === null ? null : now - lastDeathAt
    const tookRecentDamage = recentDamageAgeMs !== null && recentDamageAgeMs <= activeStrategy.survival.recentDamageWindowMs
    const respawnRecoveryActive = lastDeathAgeMs !== null && lastDeathAgeMs <= activeStrategy.survival.respawnRecoveryWindowMs
    const deathLoopSuspected = recentDeaths >= activeStrategy.survival.deathLoopThreshold
    const signature = JSON.stringify({
      stage: derived.stage,
      nextStepId: derived.nextStepId,
      inventory: derived.inventory,
      health,
      food,
      position: {
        x: Math.floor((runtimeBot?.entity?.position?.x ?? 0) / 8),
        y: Math.floor((runtimeBot?.entity?.position?.y ?? 0) / 8),
        z: Math.floor((runtimeBot?.entity?.position?.z ?? 0) / 8),
      },
    })

    if (this.lastProgressSignature === null || this.lastProgressSignature !== signature) {
      this.lastProgressSignature = signature
      this.lastProgressAt = now
      this.lastProgressReason = `state:${derived.stage}`
    }

    const executingForMs = actionQueue.executing?.startedAt
      ? now - actionQueue.executing.startedAt
      : null
    const effectiveWatchdogStuckMs = activeStrategy.navigation.watchdogStuckMsOverride ?? this.watchdogStuckMs
    const queueStalled = typeof executingForMs === 'number' && executingForMs >= effectiveWatchdogStuckMs
    const idleForMs = now - this.lastProgressAt

    let status: WatchdogState['status'] = 'healthy'
    let reason = 'No issues detected.'
    if (queueStalled) {
      status = 'stuck'
      reason = `Control action "${actionQueue.executing?.tool ?? 'unknown'}" has been running for ${executingForMs}ms.`
    }
    else if (idleForMs >= effectiveWatchdogStuckMs) {
      status = 'stuck'
      reason = `No meaningful progress for ${idleForMs}ms during ${derived.stage}.`
    }
    else if (idleForMs >= Math.floor(effectiveWatchdogStuckMs / 2)) {
      status = 'idle'
      reason = `Progress is slow (${idleForMs}ms since last progress).`
    }

    if (status === 'stuck' && event.source.id === 'autonomy:tick')
      this.watchdog.stuckCount += 1

    this.watchdog = {
      status,
      idleForMs,
      queueStalled,
      executingTool: actionQueue.executing?.tool ?? null,
      executingForMs,
      stuckCount: this.watchdog.stuckCount,
      reason,
      shouldInterrupt: queueStalled,
      updatedAt: now,
    }

    let safetyStatus: SafetyState['status'] = 'safe'
    let safetyReason = 'No immediate danger detected.'
    let safetySuggestedActions: MissionActionHint[] = []
    let safetyShouldInterrupt = false
    let safetyShouldPauseAutonomy = false

    if (health <= 0) {
      safetyStatus = 'critical'
      safetyReason = 'Bot is dead or in the death screen.'
      safetySuggestedActions = [
        { tool: 'stop', reason: 'Interrupt lingering actions while respawn is pending.' },
        { tool: 'skip', reason: 'Wait for respawn before resuming autonomous work.' },
      ]
      safetyShouldInterrupt = true
      safetyShouldPauseAutonomy = true
    }
    else if (deathLoopSuspected) {
      safetyStatus = 'critical'
      safetyReason = `Repeated deaths detected (${recentDeaths} within ${activeStrategy.survival.deathLoopWindowMs}ms).`
      safetySuggestedActions = [
        { tool: 'stop', reason: 'Immediately stop movement or mining that may be feeding the death loop.' },
        { tool: 'skip', reason: 'Pause autonomy until the spawn area is stable.' },
      ]
      safetyShouldInterrupt = true
      safetyShouldPauseAutonomy = true
    }
    else if (respawnRecoveryActive) {
      safetyStatus = 'recovering'
      safetyReason = `Recently respawned ${lastDeathAgeMs}ms ago.`
      safetySuggestedActions = [
        { tool: 'skip', reason: 'Stabilize after respawn before resuming autonomous movement.' },
      ]
      safetyShouldPauseAutonomy = true
    }
    else if (health <= activeStrategy.survival.criticalHealthThreshold && tookRecentDamage) {
      safetyStatus = 'critical'
      safetyReason = `Critical health (${health}) with recent damage ${recentDamageAgeMs}ms ago.`
      safetySuggestedActions = [
        { tool: 'stop', reason: 'Cancel risky queued work immediately.' },
        { tool: 'consume', reason: 'Eat if food is already available.' },
        { tool: 'skip', reason: 'Avoid all movement until damage pressure stops.' },
      ]
      safetyShouldInterrupt = true
      safetyShouldPauseAutonomy = true
    }
    else if (health <= activeStrategy.survival.lowHealthThreshold || tookRecentDamage) {
      safetyStatus = 'recovering'
      safetyReason = tookRecentDamage
        ? `Recent damage ${recentDamageAgeMs}ms ago (health=${health}).`
        : `Health is low (${health}/20).`
      safetySuggestedActions = [
        { tool: 'consume', reason: 'Recover hunger/health first if food is available.' },
        { tool: 'skip', reason: 'Prefer waiting over pathing into more danger.' },
      ]
    }

    this.safety = {
      status: safetyStatus,
      health,
      food,
      recentDamageTaken,
      recentDamageAgeMs,
      recentDeaths,
      lastDeathAgeMs,
      deathLoopSuspected,
      reason: safetyReason,
      suggestedActions: safetySuggestedActions,
      shouldInterrupt: safetyShouldInterrupt,
      shouldPauseAutonomy: safetyShouldPauseAutonomy,
      updatedAt: now,
    }

    this.state = {
      ...derived,
      lastProgressAt: this.lastProgressAt,
      lastProgressReason: this.lastProgressReason,
      lastFailureReason: this.lastFailureReason,
      updatedAt: now,
    }

    const optimizer = this.optimizer.observe({
      event,
      mission: this.state,
      watchdog: this.watchdog,
      safety: this.safety,
    })
    const strategyCandidates = generateStrategyExperiments(optimizer, activeStrategy, now)
    const strategyEvaluations = strategyCandidates.map(candidate => evaluateStrategyCandidate(candidate, activeStrategy, optimizer, this.watchdogStuckMs))
    const strategy = this.strategyRegistry.sync(strategyCandidates, strategyEvaluations, now)

    return {
      mission: this.state,
      watchdog: this.watchdog,
      safety: this.safety,
      optimizer,
      strategy,
    }
  }

  public noteActionSuccess(actionTool: string): void {
    this.lastProgressAt = Date.now()
    this.lastProgressReason = `action:${actionTool}`
    this.lastFailureReason = null
    this.optimizer.noteActionSuccess()
  }

  public noteActionFailure(actionTool: string, error: string): void {
    this.lastFailureReason = `${actionTool}: ${error}`
    this.optimizer.noteActionFailure(actionTool, error)
  }

  public noteGiveUp(reason: string | undefined): void {
    this.lastFailureReason = reason ?? 'giveUp'
    this.optimizer.noteGiveUp(reason)
  }

  public noteTemplateExecution(
    patternId: string,
    outcome: 'success' | 'failure' | 'neutral',
    detail?: string,
  ): void {
    // NOTICE: `resource.log_search_backoff` is a bounded recovery step used to
    // reset stale local scan state after one `goToCoordinate` noPath/timeout.
    // If we keep the original action failure forever, autonomy will keep
    // reselecting the backoff template and appear frozen. A neutral/successful
    // backoff means the failure has been acknowledged and the next tick should
    // retry normal mission selection with fresh state.
    if (patternId === 'resource.log_search_backoff' && outcome !== 'failure') {
      this.lastFailureReason = null
      this.lastProgressAt = Date.now()
      this.lastProgressReason = `template:${patternId}`
    }

    this.optimizer.noteTemplateExecution(patternId, outcome, detail)
  }

  public getMission(): MissionState | null {
    return this.state
      ? {
          ...this.state,
          blockers: [...this.state.blockers],
          suggestedActions: this.state.suggestedActions.map(action => ({ ...action })),
          inventory: { ...this.state.inventory },
        }
      : null
  }

  public getWatchdog(): WatchdogState {
    return { ...this.watchdog }
  }

  public getSafety(): SafetyState {
    return {
      ...this.safety,
      suggestedActions: this.safety.suggestedActions.map(action => ({ ...action })),
    }
  }

  public getOptimizer(): OptimizerState {
    return this.optimizer.getState()
  }

  public getStrategy(): StrategyState {
    return this.strategyRegistry.getState()
  }
}
