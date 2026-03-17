import type { Mineflayer } from '../../libs/mineflayer/core'
import type { BotEvent } from '../types'
import type { DiscoveryDecision, DiscoveryPosition, ResourceDomain } from '../discovery/types'
import type { InventorySnapshot } from './inventory-utils'
import type { OptimizerState } from './optimizer'
import type { StrategyState } from './strategy-registry'

import { Vec3 } from 'vec3'

import { DiscoveryService } from '../discovery/discovery-service'
import { assessExpedition } from './expedition-manager'
import { FoodPolicyStore } from './food-policy-store'
import {
  decideFoodStrategy,
  type FoodPolicyContext,
  type FoodStrategy,
  type FoodStrategyCandidate,
  type FoodStrategyPerformanceHint,
} from './food-policy'
import { createInventorySnapshot } from './inventory-utils'
import { evaluateStrategyCandidate } from './policy-evaluator'
import { assessProgression } from './progression-manager'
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
    | 'prepare_midgame'
    | 'collect_diamond'
    | 'upgrade_diamond_tools'
    | 'prepare_expedition'
    | 'build_nether_portal'
    | 'enter_nether'
    | 'find_fortress'
    | 'collect_blaze_rods'
    | 'collect_ender_pearls'
    | 'craft_eyes_of_ender'
    | 'locate_stronghold'
    | 'activate_end_portal'
    | 'prepare_end_fight'
    | 'fight_ender_dragon'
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
    | 'smelt_charcoal'
    | 'collect_raw_iron'
    | 'craft_furnace'
    | 'smelt_raw_iron'
    | 'craft_iron_pickaxe'
    | 'secure_food_buffer'
    | 'craft_shield'
    | 'craft_bucket'
    | 'collect_diamond'
    | 'craft_diamond_pickaxe'
    | 'secure_expedition_loadout'
    | 'collect_obsidian'
    | 'collect_gravel'
    | 'craft_flint_and_steel'
    | 'build_nether_portal'
    | 'enter_nether_portal'
    | 'scan_fortress'
    | 'collect_blaze_rods'
    | 'collect_ender_pearls'
    | 'craft_eyes_of_ender'
    | 'locate_stronghold'
    | 'activate_end_portal'
    | 'prepare_end_fight'
    | 'fight_ender_dragon'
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
  resourceDomain?: ResourceDomain | null
  discoveryDecision?: DiscoveryDecision | null
  foodStrategyHint?: FoodStrategy | null
  foodStrategyCandidates?: FoodStrategyCandidate[]
  foodPressureLevel?: 'low' | 'medium' | 'high'
  foodInfrastructureReady?: boolean
  foodPolicyContext?: FoodPolicyContext | null
  inventory: InventorySnapshot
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
  | 'resourceDomain'
  | 'discoveryDecision'
  | 'foodStrategyHint'
  | 'foodStrategyCandidates'
  | 'foodPressureLevel'
  | 'foodInfrastructureReady'
  | 'foodPolicyContext'
  | 'inventory'
>

const LOCAL_FOOD_BUFFER_TARGET_CAP = 8

function mission(params: Omit<DerivedMission, 'blockers' | 'suggestedActions'> & {
  blockers?: string[]
  suggestedActions?: MissionActionHint[]
}): DerivedMission {
  return {
    ...params,
    blockers: params.blockers ?? [],
    suggestedActions: params.suggestedActions ?? [],
    resourceDomain: params.resourceDomain ?? null,
    discoveryDecision: params.discoveryDecision
      ? JSON.parse(JSON.stringify(params.discoveryDecision)) as DiscoveryDecision
      : null,
    foodStrategyHint: params.foodStrategyHint ?? null,
    foodStrategyCandidates: params.foodStrategyCandidates?.map(candidate => ({ ...candidate, blockedBy: [...candidate.blockedBy] })) ?? [],
    foodPressureLevel: params.foodPressureLevel ?? 'low',
    foodInfrastructureReady: params.foodInfrastructureReady ?? false,
    foodPolicyContext: params.foodPolicyContext ? JSON.parse(JSON.stringify(params.foodPolicyContext)) as FoodPolicyContext : null,
  }
}

function getEffectiveLocalFoodBufferTarget(requestedTarget: number | undefined): number {
  return Math.max(2, Math.min(LOCAL_FOOD_BUFFER_TARGET_CAP, requestedTarget ?? 6))
}

function buildRecoveryHint(base: string, lastFailureReason: string | null): string {
  if (!lastFailureReason)
    return base

  return `${base} Avoid blindly repeating the last failed step until you confirm a new condition or a safer fallback. Recent failure: ${lastFailureReason}.`
}

function canBootstrapCharcoal(inventory: InventorySnapshot): boolean {
  const hasLogInput = inventory.logs > 0
  const hasSpareWoodFuel = inventory.planks > 0 || inventory.logs > 1
  return inventory.furnaces > 0 && hasLogInput && hasSpareWoodFuel
}

const FOOD_CROP_NAMES = ['wheat', 'carrots', 'potatoes', 'beetroots']
const FOOD_CROP_MATURE_AGE: Record<string, number> = {
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
}
const PASSIVE_ANIMAL_NAMES = new Set(['cow', 'pig', 'sheep', 'chicken', 'rabbit'])
const HOSTILE_ENTITY_NAMES = new Set(['zombie', 'skeleton', 'creeper', 'spider', 'enderman', 'witch', 'phantom', 'slime', 'drowned', 'husk'])

function countNearbyEntities(
  runtimeBot: Mineflayer['bot'] | undefined,
  names: Set<string>,
  maxDistance: number,
): number {
  const selfPosition = runtimeBot?.entity?.position
  const entities = runtimeBot?.entities
  if (!selfPosition || !entities)
    return 0

  let total = 0
  for (const entity of Object.values(entities)) {
    const name = entity?.name ?? entity?.displayName ?? ''
    if (!name || !names.has(String(name)))
      continue
    if (entity.position && entity.position.distanceTo(selfPosition) <= maxDistance)
      total += 1
  }
  return total
}

function countNearbyMatureCrops(
  runtimeBot: Mineflayer['bot'] | undefined,
  maxDistance: number,
  count: number,
): number {
  if (!runtimeBot?.findBlocks || !runtimeBot.blockAt)
    return 0

  try {
    const positions = runtimeBot.findBlocks({
      matching: (block: { name: string }) => FOOD_CROP_NAMES.includes(block.name),
      maxDistance,
      count,
    })
    if (!Array.isArray(positions))
      return 0

    let mature = 0
    for (const position of positions) {
      const block = runtimeBot.blockAt(new Vec3(position.x, position.y, position.z))
      if (!block)
        continue
      const props = (block as { getProperties?: () => { age?: number } }).getProperties?.()
      const matureAge = FOOD_CROP_MATURE_AGE[block.name]
      if (typeof matureAge === 'number' && props?.age === matureAge)
        mature += 1
    }
    return mature
  }
  catch {
    return 0
  }
}

function getFoodPressureLevel(health: number, food: number, inventory: InventorySnapshot): 'low' | 'medium' | 'high' {
  if (food <= 6 || inventory.foodItems <= 0 || health <= 8)
    return 'high'
  if (food <= 10 || inventory.foodItems < 3)
    return 'medium'
  return 'low'
}

function buildFoodPolicyContext(
  runtimeBot: Mineflayer['bot'] | undefined,
  inventory: InventorySnapshot,
  health: number,
  food: number,
  nextStepId: MissionNextStepId,
  lastFailureReason: string | null,
  profile: StrategyProfile,
): FoodPolicyContext {
  const nearbyHostiles = countNearbyEntities(runtimeBot, HOSTILE_ENTITY_NAMES, 16)
  const timeOfDay = runtimeBot?.time?.timeOfDay ?? 0
  const isNight = timeOfDay >= 13000 && timeOfDay <= 23000

  return {
    now: Date.now(),
    health,
    food,
    safetyStatus: health <= 5 ? 'critical' : health <= 8 || nearbyHostiles > 0 ? 'recovering' : 'safe',
    survivalMode: 'mission',
    nearbyHostiles,
    isNight,
    isNearBase: false,
    distanceToBase: null,
    missionStep: nextStepId,
    lastFailureReason,
    inventory: {
      foodItems: inventory.foodItems,
      cookedFoodItems: inventory.cookedFoodItems,
      rawMeatItems: inventory.rawMeatItems,
      wheatSeeds: inventory.wheatSeeds,
      hoes: inventory.hoes,
      coal: inventory.coal,
      furnaces: inventory.furnaces,
      waterBuckets: inventory.waterBuckets,
      breadCraftableCount: inventory.breadCraftableCount,
      hasFurnaceSupport: inventory.hasFurnaceSupport,
    },
    world: {
      nearbyMatureCrops: countNearbyMatureCrops(runtimeBot, 24, 24),
      nearbyPassiveAnimals: countNearbyEntities(runtimeBot, PASSIVE_ANIMAL_NAMES, 32),
    },
    searchState: {
      attempt: 0,
      sweep: 0,
      navFailureCount: lastFailureReason?.toLowerCase().includes('gotocoordinate') ? 1 : 0,
    },
    strategy: {
      foodBufferTarget: profile.mission.foodBufferTarget,
      lowHealthThreshold: profile.survival.lowHealthThreshold,
      localSearchWaypoints: profile.navigation.localSearchWaypoints,
      localScanRadius: profile.navigation.localScanRadius,
    },
  }
}

function shouldIncludePositionInProgressSignature(nextStepId: MissionNextStepId): boolean {
  return ![
    'collect_logs',
    'collect_food',
    'secure_food_buffer',
    'collect_cobblestone',
    'collect_coal',
    'collect_raw_iron',
  ].includes(nextStepId)
}

function shouldTreatActionSuccessAsProgress(nextStepId: MissionNextStepId | undefined, actionTool: string): boolean {
  if (actionTool !== 'goToCoordinate')
    return true

  return ![
    'collect_logs',
    'collect_food',
    'secure_food_buffer',
    'collect_cobblestone',
    'collect_coal',
    'collect_raw_iron',
  ].includes(nextStepId ?? 'explore_progression')
}

function normalizeTemplateOutcome(
  patternId: string,
  outcome: 'success' | 'failure' | 'neutral',
  detail?: string,
): 'success' | 'failure' | 'neutral' {
  if (outcome !== 'success')
    return outcome

  const normalizedDetail = detail?.trim().toLowerCase() ?? ''
  if (patternId === 'resource.collect_raw_iron_local_scan' && normalizedDetail === 'gotocoordinate')
    return 'neutral'

  return outcome
}

function deriveWoodSupportMission(
  stage: MissionStage,
  objective: string,
  inventory: InventorySnapshot,
  lastFailureReason: string | null,
  profile: StrategyProfile,
  discoveryDecision?: DiscoveryDecision | null,
): DerivedMission {
  if (inventory.logs <= 0) {
    return mission({
      stage,
      objective,
      reason: `logs=${inventory.logs}, planks=${inventory.planks}`,
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
      resourceDomain: 'logs',
      discoveryDecision,
      nextStep: `Collect more logs locally so the blocked craft step can continue without leaving the deterministic progression path. Keep scans within about ${profile.navigation.localScanRadius} blocks.`,
      blockers: ['Not enough logs remain for the required crafting chain.'],
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Refill wood first so shield, bucket, and later crafts stop failing on missing planks.' },
        { tool: 'skip', reason: 'Pause instead of wandering farther when no safe local tree target is visible.' },
      ],
      recoveryHint: buildRecoveryHint('Refill logs before retrying the blocked craft step.', lastFailureReason),
      inventory,
    })
  }

  return mission({
    stage,
    objective,
    reason: `logs=${inventory.logs}, planks=${inventory.planks}`,
    nextStepId: 'craft_planks',
    templatePatternId: 'craft.planks_from_logs',
    nextStep: 'Convert current logs into planks so the blocked midgame craft can resume immediately.',
    suggestedActions: [
      { tool: 'craftRecipe', reason: 'Use the existing logs before searching for more wood.' },
      { tool: 'recipePlan', reason: 'Verify the plank recipe only if the wood variant is unclear.' },
    ],
    recoveryHint: buildRecoveryHint('Do not leave the area for more wood if logs are already available in inventory.', lastFailureReason),
    inventory,
  })
}

function deriveStickSupportMission(
  stage: MissionStage,
  objective: string,
  inventory: InventorySnapshot,
  lastFailureReason: string | null,
  profile: StrategyProfile,
  discoveryDecision?: DiscoveryDecision | null,
): DerivedMission {
  if (inventory.planks < profile.mission.stickTarget) {
    return deriveWoodSupportMission(stage, objective, inventory, lastFailureReason, profile, discoveryDecision)
  }

  return mission({
    stage,
    objective,
    reason: `sticks=${inventory.sticks}, planks=${inventory.planks}`,
    nextStepId: 'craft_sticks',
    templatePatternId: 'craft.sticks_from_planks',
    nextStep: 'Craft a small stick reserve so the blocked tool or weapon craft can proceed.',
    suggestedActions: [
      { tool: 'craftRecipe', reason: 'Craft the missing sticks directly from current planks.' },
      { tool: 'recipePlan', reason: 'Use this if the expected stick output looks inconsistent.' },
    ],
    recoveryHint: buildRecoveryHint('Keep stick recovery deterministic: planks first, then one stick craft.', lastFailureReason),
    inventory,
  })
}

function deriveIronSupplyMission(
  stage: MissionStage,
  objective: string,
  targetIngots: number,
  inventory: InventorySnapshot,
  lastFailureReason: string | null,
  discoveryDecision?: DiscoveryDecision | null,
): DerivedMission {
  if (inventory.rawIron + inventory.ironIngots < targetIngots) {
    return mission({
      stage,
      objective,
      reason: `raw_iron=${inventory.rawIron}, iron_ingot=${inventory.ironIngots}, required=${targetIngots}`,
      nextStepId: 'collect_raw_iron',
      templatePatternId: 'resource.collect_raw_iron_local_scan',
      resourceDomain: 'raw_iron',
      discoveryDecision,
      nextStep: `Mine enough raw iron to reach ${targetIngots} total ingots for the blocked midgame upgrade.`,
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Collect local raw iron until the blocked craft is satisfied.' },
        { tool: 'skip', reason: 'Pause if no safe iron target is visible instead of pathing deeper blindly.' },
      ],
      recoveryHint: buildRecoveryHint('Use local shallow iron first and avoid deep cave detours during supply backfill.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.coal < 1) {
    return mission({
      stage,
      objective,
      reason: `coal=${inventory.coal}, raw_iron=${inventory.rawIron}, required=${targetIngots}`,
      nextStepId: 'collect_coal',
      templatePatternId: 'resource.collect_coal_local_scan',
      nextStep: 'Collect fuel so the blocked iron backfill can actually be smelted.',
      blockers: ['Iron backfill is blocked by missing furnace fuel.'],
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Gather coal or charcoal before retrying any smelting step.' },
        { tool: 'skip', reason: 'Pause instead of forcing smelting without fuel.' },
      ],
      recoveryHint: buildRecoveryHint('Do not call smeltItem until fuel is confirmed.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.furnaces < 1) {
    if (inventory.cobblestone < 8) {
      return mission({
        stage,
        objective,
        reason: `furnace=${inventory.furnaces}, cobblestone=${inventory.cobblestone}`,
        nextStepId: 'collect_cobblestone',
        templatePatternId: 'resource.collect_cobblestone_local_scan',
        nextStep: 'Collect enough cobblestone to craft the furnace required for iron backfill.',
        blockers: ['A furnace is required before iron can be smelted into usable ingots.'],
        suggestedActions: [
          { tool: 'collectBlocks', reason: 'Mine the missing cobblestone directly.' },
          { tool: 'mineBlockAt', reason: 'Use only for a specific safe stone target.' },
        ],
        recoveryHint: buildRecoveryHint('Secure the furnace first; do not keep retrying smelting without one.', lastFailureReason),
        inventory,
      })
    }

    return mission({
      stage,
      objective,
      reason: `furnace=${inventory.furnaces}, cobblestone=${inventory.cobblestone}`,
      nextStepId: 'craft_furnace',
      templatePatternId: 'craft.furnace',
      nextStep: 'Craft the furnace needed to finish the iron backfill.',
      suggestedActions: [
        { tool: 'craftRecipe', reason: 'Craft the furnace immediately with current cobblestone.' },
        { tool: 'placeHere', reason: 'Place the furnace nearby so smelting can begin without relocation.' },
      ],
      recoveryHint: buildRecoveryHint('Keep furnace setup local and deterministic before resuming the blocked upgrade.', lastFailureReason),
      inventory,
    })
  }

  return mission({
    stage,
    objective,
    reason: `raw_iron=${inventory.rawIron}, iron_ingot=${inventory.ironIngots}, required=${targetIngots}`,
    nextStepId: 'smelt_raw_iron',
    templatePatternId: 'craft.smelt_raw_iron',
    nextStep: `Smelt enough raw iron to reach ${targetIngots} usable ingots for the blocked progression craft.`,
    suggestedActions: [
      { tool: 'smeltItem', reason: 'Convert the already-collected raw iron into the missing ingots.' },
      { tool: 'clearFurnace', reason: 'Recover from a busy or blocked furnace before retrying.' },
    ],
    recoveryHint: buildRecoveryHint('Use smeltItem only after confirming furnace, fuel, and raw iron are all ready.', lastFailureReason),
    inventory,
  })
}

function deriveMission(
  bot: Mineflayer,
  lastFailureReason: string | null,
  profile: StrategyProfile,
  foodPolicyStats?: Partial<Record<FoodStrategy, FoodStrategyPerformanceHint>>,
  discoveryService?: DiscoveryService,
  discoveryAnchors?: Partial<Record<ResourceDomain, DiscoveryPosition>>,
): DerivedMission {
  const runtimeBot = bot?.bot
  const inventory = createInventorySnapshot(runtimeBot)
  const progression = assessProgression(bot, inventory)
  const expedition = assessExpedition(inventory, progression, profile)
  const health = typeof runtimeBot?.health === 'number' ? runtimeBot.health : 20
  const food = typeof runtimeBot?.food === 'number' ? runtimeBot.food : 20
  const hasAnyPickaxe = inventory.hasWoodenPickaxe || inventory.hasStonePickaxe || inventory.hasIronPickaxe || inventory.hasDiamondPickaxe
  const hasStableMiningTier = inventory.hasStonePickaxe || inventory.hasIronPickaxe || inventory.hasDiamondPickaxe
  const foodPressureLevel = getFoodPressureLevel(health, food, inventory)
  const foodInfrastructureReady = inventory.hasFurnaceSupport || (inventory.hoes > 0 && inventory.wheatSeeds >= 4)
  const collectFoodContext = buildFoodPolicyContext(runtimeBot, inventory, health, food, 'collect_food', lastFailureReason, profile)
  const secureFoodContext = buildFoodPolicyContext(runtimeBot, inventory, health, food, 'secure_food_buffer', lastFailureReason, profile)
  const collectFoodPolicy = decideFoodStrategy(collectFoodContext, foodPolicyStats)
  const secureFoodPolicy = decideFoodStrategy(secureFoodContext, foodPolicyStats)
  const nearbyHostiles = countNearbyEntities(runtimeBot, HOSTILE_ENTITY_NAMES, Math.max(16, profile.navigation.localScanRadius))
  const currentPos = runtimeBot?.entity?.position
    ? {
        x: runtimeBot.entity.position.x,
        y: runtimeBot.entity.position.y,
        z: runtimeBot.entity.position.z,
      }
    : { x: 0, y: 64, z: 0 }
  const getDiscoveryAnchor = (domain: ResourceDomain): DiscoveryPosition => discoveryAnchors?.[domain] ?? currentPos
  const collectFoodDiscovery = discoveryService?.planFoodDiscovery(runtimeBot, {
    now: Date.now(),
    domain: 'food',
    botPos: currentPos,
    anchorPos: getDiscoveryAnchor('food'),
    health,
    food,
    nearbyHostiles: collectFoodContext.nearbyHostiles,
    lastFailureReason,
    strategy: {
      localScanRadius: collectFoodContext.strategy.localScanRadius,
      searchBudget: collectFoodContext.strategy.localSearchWaypoints,
      lowHealthThreshold: collectFoodContext.strategy.lowHealthThreshold,
    },
  }) ?? null
  const secureFoodDiscovery = discoveryService?.planFoodDiscovery(runtimeBot, {
    now: Date.now(),
    domain: 'food',
    botPos: currentPos,
    anchorPos: getDiscoveryAnchor('food'),
    health,
    food,
    nearbyHostiles: secureFoodContext.nearbyHostiles,
    lastFailureReason,
    strategy: {
      localScanRadius: secureFoodContext.strategy.localScanRadius,
      searchBudget: secureFoodContext.strategy.localSearchWaypoints,
      lowHealthThreshold: secureFoodContext.strategy.lowHealthThreshold,
    },
  }) ?? null
  const collectLogsDiscovery = discoveryService?.plan(runtimeBot, {
    now: Date.now(),
    domain: 'logs',
    botPos: currentPos,
    anchorPos: getDiscoveryAnchor('logs'),
    health,
    food,
    nearbyHostiles,
    lastFailureReason,
    strategy: {
      localScanRadius: profile.navigation.localScanRadius,
      searchBudget: profile.navigation.localSearchWaypoints,
      lowHealthThreshold: profile.survival.lowHealthThreshold,
    },
  }) ?? null
  const collectRawIronDiscovery = discoveryService?.plan(runtimeBot, {
    now: Date.now(),
    domain: 'raw_iron',
    botPos: currentPos,
    anchorPos: getDiscoveryAnchor('raw_iron'),
    health,
    food,
    nearbyHostiles,
    lastFailureReason,
    strategy: {
      localScanRadius: profile.navigation.localScanRadius,
      searchBudget: profile.navigation.localSearchWaypoints,
      lowHealthThreshold: profile.survival.lowHealthThreshold,
    },
  }) ?? null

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
      resourceDomain: 'food',
      discoveryDecision: collectFoodDiscovery,
      foodStrategyHint: collectFoodPolicy.strategy,
      foodStrategyCandidates: collectFoodPolicy.candidates,
      foodPressureLevel,
      foodInfrastructureReady,
      foodPolicyContext: collectFoodContext,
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
      resourceDomain: 'logs',
      discoveryDecision: collectLogsDiscovery,
      nextStep: `Collect at least 3 nearby logs so crafting can start. Keep the search bounded to roughly ${profile.navigation.localSearchWaypoints} local reposition points within ${profile.navigation.localScanRadius} blocks.`,
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Primary early-game resource collection for wood.' },
        { tool: 'skip', reason: 'Wait rather than wandering if no safe tree target is confirmed.' },
      ],
      recoveryHint: buildRecoveryHint('Stay near the spawn area and prefer the nearest visible tree instead of long pathing.', lastFailureReason),
      inventory,
    })
  }

  if (!hasStableMiningTier && inventory.planks < profile.mission.plankTarget) {
    if (inventory.logs <= 0) {
      return mission({
        stage: 'gather_wood',
        objective: 'Turn raw wood into enough basic crafting material.',
        reason: `logs=${inventory.logs}, planks=${inventory.planks}`,
        nextStepId: 'collect_logs',
        templatePatternId: 'resource.collect_logs_local_scan',
        resourceDomain: 'logs',
        discoveryDecision: collectLogsDiscovery,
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

  if (!hasStableMiningTier && inventory.sticks < profile.mission.stickTarget) {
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

  if (!hasStableMiningTier && inventory.cobblestone < profile.mission.cobblestoneForStonePickaxe) {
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

  if (!hasStableMiningTier) {
    return mission({
      stage: 'craft_stone_tools',
      objective: 'Get a usable pickaxe and enough cobblestone for basic tools.',
      reason: `stable_mining_tier=${hasStableMiningTier}, cobblestone=${inventory.cobblestone}, sticks=${inventory.sticks}`,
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
    if (canBootstrapCharcoal(inventory)) {
      return mission({
        stage: 'smelt_iron',
        objective: 'Prepare the smelting chain for iron tools.',
        reason: `coal=${inventory.coal}, logs=${inventory.logs}, planks=${inventory.planks}, furnace=${inventory.furnaces}`,
        nextStepId: 'smelt_charcoal',
        templatePatternId: 'craft.smelt_charcoal',
        nextStep: 'Use local wood as temporary furnace fuel so the first iron smelt does not stall on unreachable coal.',
        blockers: ['Coal is missing, but charcoal can bootstrap the first smelting cycle.'],
        suggestedActions: [
          { tool: 'smeltItem', reason: 'Smelt one log into charcoal using spare wooden fuel before retrying iron smelting.' },
          { tool: 'craftRecipe', reason: 'Convert logs into planks first if no spare wooden fuel item is available.' },
        ],
        recoveryHint: buildRecoveryHint('Prefer one bounded charcoal bootstrap over repeated coal pathing failures.', lastFailureReason),
        inventory,
      })
    }

    if (inventory.furnaces > 0 && (inventory.logs > 0 || inventory.planks > 0)) {
      return mission({
        stage: 'smelt_iron',
        objective: 'Prepare the smelting chain for iron tools.',
        reason: `coal=${inventory.coal}, logs=${inventory.logs}, planks=${inventory.planks}, furnace=${inventory.furnaces}`,
        nextStepId: 'collect_logs',
        templatePatternId: 'resource.collect_logs_local_scan',
        resourceDomain: 'logs',
        discoveryDecision: collectLogsDiscovery,
        nextStep: 'Gather one more log so charcoal bootstrap has both an input log and spare wooden fuel.',
        blockers: ['Charcoal bootstrap is close, but the current wood stack cannot safely provide both input and fuel.'],
        suggestedActions: [
          { tool: 'gatherWood', reason: 'Refill one small local log stack instead of stalling on an impossible charcoal recipe.' },
          { tool: 'collectBlocks', reason: 'Use direct collection only when a reachable local tree is already identified.' },
        ],
        recoveryHint: buildRecoveryHint('Do not idle on smelt_charcoal until inventory has one log for input and separate spare wood fuel.', lastFailureReason),
        inventory,
      })
    }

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
      resourceDomain: 'raw_iron',
      discoveryDecision: collectRawIronDiscovery,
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
      return deriveStickSupportMission(
        'smelt_iron',
        'Convert early-game resources into an iron pickaxe.',
        inventory,
        lastFailureReason,
        profile,
        collectLogsDiscovery,
      )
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

  const effectiveLocalFoodBufferTarget = getEffectiveLocalFoodBufferTarget(profile.mission.foodBufferTarget)

  if (progression.hasMidgameGear && inventory.foodItems < effectiveLocalFoodBufferTarget) {
    return mission({
      stage: 'secure_food',
      objective: 'Build a small food reserve before extended exploration.',
      reason: `food_items=${inventory.foodItems}/${effectiveLocalFoodBufferTarget}`,
      nextStepId: 'secure_food_buffer',
      templatePatternId: 'resource.collect_food_local_scan',
      nextStep: `Collect a safe food buffer of about ${effectiveLocalFoodBufferTarget} items before leaving the local area.`,
      blockers: inventory.foodItems > 0 ? [] : ['Food reserves are currently empty.'],
      resourceDomain: 'food',
      discoveryDecision: secureFoodDiscovery,
      foodStrategyHint: secureFoodPolicy.strategy,
      foodStrategyCandidates: secureFoodPolicy.candidates,
      foodPressureLevel,
      foodInfrastructureReady,
      foodPolicyContext: secureFoodContext,
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Gather crops or other easy food blocks if available.' },
        { tool: 'attack', reason: 'Hunt passive animals only when the path and area are safe.' },
        { tool: 'consume', reason: 'Eat first if hunger is already below a comfortable threshold.' },
      ],
      recoveryHint: buildRecoveryHint('Avoid long cave or night exploration until at least a small food buffer is secured.', lastFailureReason),
      inventory,
    })
  }

  if (!progression.hasMidgameGear) {
    if (inventory.shields < 1) {
      if (inventory.ironIngots < 1)
        return deriveIronSupplyMission('prepare_midgame', 'Craft a shield before longer expeditions.', 1, inventory, lastFailureReason, collectRawIronDiscovery)
      if (inventory.planks < 6)
        return deriveWoodSupportMission('prepare_midgame', 'Craft a shield before longer expeditions.', inventory, lastFailureReason, profile, collectLogsDiscovery)

      return mission({
        stage: 'prepare_midgame',
        objective: 'Craft a shield before longer expeditions.',
        reason: `shield=${inventory.shields}, iron_ingot=${inventory.ironIngots}, planks=${inventory.planks}`,
        nextStepId: 'craft_shield',
        templatePatternId: 'craft.shield',
        nextStep: 'Craft a shield so combat and projectile pressure are less likely to stall progression.',
        suggestedActions: [
          { tool: 'craftRecipe', reason: 'Craft the shield immediately with the current iron and planks.' },
          { tool: 'equip', reason: 'Equip the shield after crafting if it is not already in use.' },
        ],
        recoveryHint: buildRecoveryHint('Do not start extended expeditions without the basic midgame shield upgrade.', lastFailureReason),
        inventory,
      })
    }

    if (inventory.waterBuckets + inventory.buckets < 1) {
      if (inventory.ironIngots < 3)
        return deriveIronSupplyMission('prepare_midgame', 'Craft a bucket before caves, portal work, or high-risk travel.', 3, inventory, lastFailureReason, collectRawIronDiscovery)

      return mission({
        stage: 'prepare_midgame',
        objective: 'Craft a bucket before caves, portal work, or high-risk travel.',
        reason: `bucket=${inventory.buckets}, water_bucket=${inventory.waterBuckets}, iron_ingot=${inventory.ironIngots}`,
        nextStepId: 'craft_bucket',
        templatePatternId: 'craft.bucket',
        nextStep: 'Craft a bucket so traversal and emergency recovery have a deterministic tool available.',
        suggestedActions: [
          { tool: 'craftRecipe', reason: 'Craft the bucket now that the iron requirement is satisfied.' },
          { tool: 'equip', reason: 'Equip the bucket if immediate traversal risk is likely.' },
        ],
        recoveryHint: buildRecoveryHint('Treat the first bucket as mandatory midgame safety gear, not optional utility.', lastFailureReason),
        inventory,
      })
    }
  }

  if (!progression.hasDiamondUpgrade) {
    if (inventory.diamonds < profile.mission.diamondTarget) {
      return mission({
        stage: 'collect_diamond',
        objective: 'Upgrade to a diamond pickaxe before deterministic portal progression.',
        reason: `diamonds=${inventory.diamonds}, diamond_pickaxe=${inventory.hasDiamondPickaxe}`,
        nextStepId: 'collect_diamond',
        templatePatternId: 'resource.collect_diamond_local_scan',
        nextStep: `Collect at least ${profile.mission.diamondTarget} diamonds so a diamond pickaxe becomes craftable.`,
        blockers: ['Diamond progression is still blocked by missing diamonds.'],
        suggestedActions: [
          { tool: 'collectBlocks', reason: 'Mine visible diamond ore with the iron pickaxe.' },
          { tool: 'skip', reason: 'Pause instead of diving deeper when no safe diamond target is visible.' },
        ],
        recoveryHint: buildRecoveryHint('Keep diamond hunting bounded and deterministic rather than drifting through caves.', lastFailureReason),
        inventory,
      })
    }

    if (inventory.sticks < 2)
      return deriveStickSupportMission('upgrade_diamond_tools', 'Craft the diamond pickaxe as soon as the diamonds are ready.', inventory, lastFailureReason, profile, collectLogsDiscovery)

    return mission({
      stage: 'upgrade_diamond_tools',
      objective: 'Craft the diamond pickaxe as soon as the diamonds are ready.',
      reason: `diamonds=${inventory.diamonds}, sticks=${inventory.sticks}, diamond_pickaxe=${inventory.hasDiamondPickaxe}`,
      nextStepId: 'craft_diamond_pickaxe',
      templatePatternId: 'craft.diamond_pickaxe',
      nextStep: 'Craft the diamond pickaxe so obsidian collection and portal progression can begin.',
      suggestedActions: [
        { tool: 'craftRecipe', reason: 'Spend the reserved diamonds on the required pickaxe upgrade.' },
        { tool: 'equip', reason: 'Equip the diamond pickaxe immediately after crafting.' },
      ],
      recoveryHint: buildRecoveryHint('Do not spend the first deterministic diamond set on optional crafts before the pickaxe exists.', lastFailureReason),
      inventory,
    })
  }

  if (!expedition.expeditionReady) {
    if (inventory.foodItems < profile.mission.expeditionFoodTarget) {
      return mission({
        stage: 'prepare_expedition',
        objective: 'Build a travel loadout before nether and stronghold work.',
        reason: `food_items=${inventory.foodItems}, expedition_food_target=${profile.mission.expeditionFoodTarget}`,
        nextStepId: 'secure_food_buffer',
        templatePatternId: 'resource.collect_food_local_scan',
        nextStep: `Raise the food reserve to at least ${profile.mission.expeditionFoodTarget} before starting an expedition.`,
        blockers: expedition.blockers.expedition,
        resourceDomain: 'food',
        discoveryDecision: secureFoodDiscovery,
        foodStrategyHint: secureFoodPolicy.strategy,
        foodStrategyCandidates: secureFoodPolicy.candidates,
        foodPressureLevel,
        foodInfrastructureReady,
        foodPolicyContext: secureFoodContext,
        suggestedActions: [
          { tool: 'collectBlocks', reason: 'Gather local crops or other safe food sources.' },
          { tool: 'attack', reason: 'Hunt passive animals only if the area is safe.' },
          { tool: 'consume', reason: 'Eat first if hunger is already dipping into the low-risk buffer.' },
        ],
        recoveryHint: buildRecoveryHint('Do not leave for longer-range progression without a real travel food reserve.', lastFailureReason),
        inventory,
      })
    }

    return mission({
      stage: 'prepare_expedition',
      objective: 'Build a travel loadout before nether and stronghold work.',
      reason: `block_reserve=${expedition.blockReserve}, expedition_block_target=${profile.mission.expeditionBlockTarget}`,
      nextStepId: 'secure_expedition_loadout',
      templatePatternId: 'survival.prepare_expedition_loadout',
      nextStep: `Collect a disposable block reserve of about ${profile.mission.expeditionBlockTarget} before portal or fortress travel.`,
      blockers: expedition.blockers.expedition,
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Mine low-risk cobblestone so travel scaffolding does not consume critical base materials.' },
        { tool: 'skip', reason: 'Pause if no safe stone target is currently visible.' },
      ],
      recoveryHint: buildRecoveryHint('Treat block reserve as expedition infrastructure, not a nice-to-have.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.obsidian < profile.mission.obsidianTarget && progression.nearbyPortalBlocks === 0) {
    return mission({
      stage: 'build_nether_portal',
      objective: 'Secure the portal frame materials before entering the nether.',
      reason: `obsidian=${inventory.obsidian}, target=${profile.mission.obsidianTarget}`,
      nextStepId: 'collect_obsidian',
      templatePatternId: 'resource.collect_obsidian_local_scan',
      nextStep: `Collect ${profile.mission.obsidianTarget} obsidian so a minimal portal frame can be built deterministically.`,
      blockers: expedition.blockers.nether,
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Mine visible obsidian with the diamond pickaxe.' },
        { tool: 'skip', reason: 'Pause if there is no safe obsidian target instead of forcing dangerous lava movement.' },
      ],
      recoveryHint: buildRecoveryHint('Keep obsidian collection local and bounded; avoid improvising long cave runs.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.flintAndSteel < 1) {
    if (inventory.ironIngots < 1)
      return deriveIronSupplyMission('build_nether_portal', 'Craft flint and steel before attempting portal activation.', 1, inventory, lastFailureReason, collectRawIronDiscovery)

    if (inventory.flint < 1) {
      return mission({
        stage: 'build_nether_portal',
        objective: 'Craft flint and steel before attempting portal activation.',
        reason: `flint=${inventory.flint}, flint_and_steel=${inventory.flintAndSteel}`,
        nextStepId: 'collect_gravel',
        templatePatternId: 'resource.collect_gravel_local_scan',
        nextStep: 'Collect gravel locally until flint drops for flint and steel.',
        blockers: expedition.blockers.nether,
        suggestedActions: [
          { tool: 'collectBlocks', reason: 'Break local gravel until flint is obtained.' },
          { tool: 'skip', reason: 'Pause when no safe gravel target is visible.' },
        ],
        recoveryHint: buildRecoveryHint('Do not attempt portal activation until an ignition tool is actually available.', lastFailureReason),
        inventory,
      })
    }

    return mission({
      stage: 'build_nether_portal',
      objective: 'Craft flint and steel before attempting portal activation.',
      reason: `flint=${inventory.flint}, iron_ingot=${inventory.ironIngots}, flint_and_steel=${inventory.flintAndSteel}`,
      nextStepId: 'craft_flint_and_steel',
      templatePatternId: 'craft.flint_and_steel',
      nextStep: 'Craft flint and steel so the portal can be lit immediately after the frame is finished.',
      blockers: expedition.blockers.nether,
      suggestedActions: [
        { tool: 'craftRecipe', reason: 'Craft the ignition tool directly from the current materials.' },
        { tool: 'equip', reason: 'Equip flint and steel after crafting so portal activation is the next deterministic step.' },
      ],
      recoveryHint: buildRecoveryHint('Complete ignition prep before trying to place or enter a portal.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.blazeRods < profile.mission.blazeRodTarget && progression.dimension !== 'the_nether') {
    return mission({
      stage: progression.nearbyPortalBlocks > 0 ? 'enter_nether' : 'build_nether_portal',
      objective: 'Move the mainline into the nether to collect blaze rods.',
      reason: `dimension=${progression.dimension}, portal_blocks=${progression.nearbyPortalBlocks}, blaze_rods=${inventory.blazeRods}`,
      nextStepId: progression.nearbyPortalBlocks > 0 ? 'enter_nether_portal' : 'build_nether_portal',
      templatePatternId: progression.nearbyPortalBlocks > 0 ? 'portal.enter_nether' : 'portal.build_nether_portal',
      nextStep: progression.nearbyPortalBlocks > 0
        ? 'Step into the prepared nether portal and wait for the dimension transfer to complete.'
        : 'Build and light the prepared obsidian portal near the current base or staging area.',
      blockers: expedition.blockers.nether,
      suggestedActions: progression.nearbyPortalBlocks > 0
        ? [
            { tool: 'goToCoordinate', reason: 'Move into the nearest portal block to trigger the transfer.' },
            { tool: 'activateBlockAt', reason: 'Relight the portal if it was built but not currently active.' },
          ]
        : [
            { tool: 'placeBlockAt', reason: 'Place the obsidian frame blocks at deterministic local coordinates.' },
            { tool: 'activateBlockAt', reason: 'Light the finished frame with flint and steel.' },
          ],
      recoveryHint: buildRecoveryHint('Do not improvise portal geometry or wander off once obsidian and ignition are ready.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.blazeRods < profile.mission.blazeRodTarget) {
    return mission({
      stage: progression.nearbyFortressBlocks > 0 ? 'collect_blaze_rods' : 'find_fortress',
      objective: 'Collect blaze rods to unlock eyes of ender.',
      reason: `dimension=${progression.dimension}, fortress_blocks=${progression.nearbyFortressBlocks}, blaze_rods=${inventory.blazeRods}`,
      nextStepId: progression.nearbyFortressBlocks > 0 ? 'collect_blaze_rods' : 'scan_fortress',
      templatePatternId: progression.nearbyFortressBlocks > 0 ? 'resource.collect_blaze_rods_local_scan' : 'nether.find_fortress_local_scan',
      nextStep: progression.nearbyFortressBlocks > 0
        ? `Kill blazes until at least ${profile.mission.blazeRodTarget} rods are collected.`
        : 'Scan bounded local nether terrain for fortress blocks instead of freeform wandering.',
      blockers: expedition.blockers.nether,
      suggestedActions: progression.nearbyFortressBlocks > 0
        ? [
            { tool: 'attack', reason: 'Attack nearby blazes when a fortress or blaze is already in sight.' },
            { tool: 'shootNearest', reason: 'Use ranged shots on blazes if a bow is available and the lane is clear.' },
          ]
        : [
            { tool: 'goToCoordinate', reason: 'Traverse bounded nether search waypoints rather than random pathing.' },
            { tool: 'skip', reason: 'Pause if the search lane is unsafe or blocked by lava pressure.' },
          ],
      recoveryHint: buildRecoveryHint('Keep fortress search and blaze farming bounded around the portal anchor or current fortress heading.', lastFailureReason),
      inventory,
    })
  }

  if ((inventory.enderPearls + inventory.eyesOfEnder) < profile.mission.enderPearlTarget) {
    return mission({
      stage: 'collect_ender_pearls',
      objective: 'Collect ender pearls for stronghold locating and portal activation.',
      reason: `ender_pearls=${inventory.enderPearls}, eyes_of_ender=${inventory.eyesOfEnder}`,
      nextStepId: 'collect_ender_pearls',
      templatePatternId: 'resource.collect_ender_pearls_local_scan',
      nextStep: `Collect at least ${profile.mission.enderPearlTarget} pearls or finished eyes before attempting stronghold travel.`,
      blockers: expedition.blockers.stronghold,
      suggestedActions: [
        { tool: 'attack', reason: 'Kill visible endermen in safe open terrain.' },
        { tool: 'shootNearest', reason: 'Use ranged opening shots on endermen if a bow is already available.' },
      ],
      recoveryHint: buildRecoveryHint('Do not drift into random nighttime roaming; keep pearl collection local and conditional on visible endermen.', lastFailureReason),
      inventory,
    })
  }

  if (inventory.eyesOfEnder < profile.mission.eyeOfEnderTarget) {
    return mission({
      stage: 'craft_eyes_of_ender',
      objective: 'Convert blaze and pearl materials into eyes of ender.',
      reason: `blaze_rod=${inventory.blazeRods}, blaze_powder=${inventory.blazePowder}, ender_pearl=${inventory.enderPearls}, eyes=${inventory.eyesOfEnder}`,
      nextStepId: 'craft_eyes_of_ender',
      templatePatternId: 'craft.eyes_of_ender',
      nextStep: `Craft eyes of ender until the reserve reaches ${profile.mission.eyeOfEnderTarget}.`,
      blockers: expedition.blockers.stronghold,
      suggestedActions: [
        { tool: 'craftRecipe', reason: 'Craft blaze powder first if needed, then craft eyes of ender.' },
        { tool: 'recipePlan', reason: 'Inspect the conversion path only if the expected eye count is unclear.' },
      ],
      recoveryHint: buildRecoveryHint('Finish eyes deterministically from current materials before beginning stronghold travel.', lastFailureReason),
      inventory,
    })
  }

  if (progression.dimension !== 'the_end' && progression.nearbyEndPortalFrames < 1) {
    return mission({
      stage: 'locate_stronghold',
      objective: 'Use eyes of ender to locate the stronghold deterministically.',
      reason: `eyes=${inventory.eyesOfEnder}, end_portal_frames=${progression.nearbyEndPortalFrames}`,
      nextStepId: 'locate_stronghold',
      templatePatternId: 'stronghold.throw_eye_and_record',
      nextStep: 'Throw an eye of ender, record the heading, and move along the deterministic search line instead of wandering.',
      blockers: expedition.blockers.stronghold,
      suggestedActions: [
        { tool: 'throwEyeOfEnder', reason: 'Capture a deterministic stronghold heading sample.' },
        { tool: 'goToCoordinate', reason: 'Move along the stored heading or toward the current estimate.' },
      ],
      recoveryHint: buildRecoveryHint('Keep stronghold search stateful. Throw, record, move, then re-throw on a new baseline.', lastFailureReason),
      inventory,
    })
  }

  if (progression.dimension !== 'the_end' && progression.nearbyActivatedEndPortalBlocks < 1) {
    return mission({
      stage: 'activate_end_portal',
      objective: 'Fill the portal frames and open the end portal.',
      reason: `end_portal_frames=${progression.nearbyEndPortalFrames}, end_portal_blocks=${progression.nearbyActivatedEndPortalBlocks}, eyes=${inventory.eyesOfEnder}`,
      nextStepId: 'activate_end_portal',
      templatePatternId: 'portal.activate_end_portal',
      nextStep: 'Insert eyes into nearby end portal frames until the portal activates.',
      blockers: ['The portal room is present but the portal is not active yet.'],
      suggestedActions: [
        { tool: 'activateBlockAt', reason: 'Insert eyes into each visible portal frame deterministically.' },
        { tool: 'equip', reason: 'Ensure an eye of ender is in hand before activating frames.' },
      ],
      recoveryHint: buildRecoveryHint('Stay in the portal room and fill frames methodically instead of roaming the stronghold again.', lastFailureReason),
      inventory,
    })
  }

  if (!expedition.endFightReady) {
    return mission({
      stage: 'prepare_end_fight',
      objective: 'Build a safe end-fight reserve before entering the portal.',
      reason: `food=${expedition.foodReserve}, blocks=${expedition.blockReserve}, eyes=${expedition.eyeReserve}`,
      nextStepId: 'prepare_end_fight',
      templatePatternId: 'survival.prepare_end_fight_loadout',
      nextStep: 'Raise food and block reserves to the deterministic end-fight thresholds before entering the portal.',
      blockers: expedition.blockers.endFight,
      suggestedActions: [
        { tool: 'collectBlocks', reason: 'Mine additional cobblestone for pillar recovery and bridging.' },
        { tool: 'collectBlocks', reason: 'Gather local food or crops if the reserve is still short.' },
      ],
      recoveryHint: buildRecoveryHint('Do not enter the end with a fragile reserve that guarantees a recovery loop.', lastFailureReason),
      inventory,
    })
  }

  return mission({
    stage: 'fight_ender_dragon',
    objective: 'Execute the conservative deterministic end-fight loop.',
    reason: `dimension=${progression.dimension}, end_portal=${progression.nearbyActivatedEndPortalBlocks}, arrows=${inventory.arrows}, bow=${inventory.bows}`,
    nextStepId: 'fight_ender_dragon',
    templatePatternId: 'end.fight_dragon_conservative',
    nextStep: 'Destroy nearby crystals first, then pressure the dragon with ranged or safe melee windows.',
    suggestedActions: [
      { tool: 'shootNearest', reason: 'Use ranged attacks on end crystals or the dragon when a bow is available.' },
      { tool: 'attack', reason: 'Use melee only on safe nearby targets such as perched dragon windows or accessible crystals.' },
      { tool: 'consume', reason: 'Recover immediately if food or health slips during the fight.' },
    ],
    recoveryHint: buildRecoveryHint('Prioritize survival and crystal removal over aggressive damage races.', lastFailureReason),
    inventory,
  })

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
  private readonly foodPolicyStore: FoodPolicyStore
  private readonly discoveryService: DiscoveryService
  private readonly discoveryAnchors: Partial<Record<ResourceDomain, DiscoveryPosition>> = {}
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
      foodPolicyStore?: FoodPolicyStore
      discoveryService?: DiscoveryService
    },
  ) {
    this.optimizer = new AutonomyOptimizer()
    this.strategyRegistry = new StrategyRegistry(Date.now(), options?.strategyStateFilePath)
    this.foodPolicyStore = options?.foodPolicyStore ?? new FoodPolicyStore()
    this.discoveryService = options?.discoveryService ?? new DiscoveryService()
  }

  public refresh(bot: Mineflayer, actionQueue: ActionQueueSnapshot, event: BotEvent): { mission: MissionState, watchdog: WatchdogState, safety: SafetyState, optimizer: OptimizerState, strategy: StrategyState } {
    const now = Date.now()
    const activeStrategy = this.strategyRegistry.getActiveProfile()
    const foodPolicyState = this.foodPolicyStore.getState()
    const runtimeBot = bot?.bot
    const currentPos = runtimeBot?.entity?.position
      ? {
          x: runtimeBot.entity.position.x,
          y: runtimeBot.entity.position.y,
          z: runtimeBot.entity.position.z,
        }
      : { x: 0, y: 64, z: 0 }
    const derived = deriveMission(bot, this.lastFailureReason, activeStrategy, foodPolicyState.byStrategy, this.discoveryService, this.discoveryAnchors)
    if (derived.resourceDomain && !this.discoveryAnchors[derived.resourceDomain])
      this.discoveryAnchors[derived.resourceDomain] = currentPos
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
    const positionSignature = shouldIncludePositionInProgressSignature(derived.nextStepId)
      ? {
          x: Math.floor((runtimeBot?.entity?.position?.x ?? 0) / 8),
          y: Math.floor((runtimeBot?.entity?.position?.y ?? 0) / 8),
          z: Math.floor((runtimeBot?.entity?.position?.z ?? 0) / 8),
        }
      : null
    const signature = JSON.stringify({
      stage: derived.stage,
      nextStepId: derived.nextStepId,
      inventory: derived.inventory,
      health,
      food,
      position: positionSignature,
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
    const strategyEvaluations = strategyCandidates.map(candidate =>
      evaluateStrategyCandidate(candidate, activeStrategy, optimizer, this.watchdogStuckMs, foodPolicyState),
    )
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
    if (shouldTreatActionSuccessAsProgress(this.state?.nextStepId, actionTool)) {
      this.lastProgressAt = Date.now()
      this.lastProgressReason = `action:${actionTool}`
    }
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
    const normalizedOutcome = normalizeTemplateOutcome(patternId, outcome, detail)

    // NOTICE: bounded recovery templates need to count as real progress even
    // if the mission step itself is still `secure_food_buffer` or `collect_logs`.
    // Otherwise watchdog idleness survives across a successful recovery move and
    // the brain will keep reselecting the same recovery template forever.
    if ((patternId === 'resource.log_search_backoff' || patternId === 'survival.return_to_safe_base') && normalizedOutcome !== 'failure') {
      this.lastFailureReason = null
      this.lastProgressAt = Date.now()
      this.lastProgressReason = `template:${patternId}`
    }

    this.optimizer.noteTemplateExecution(patternId, normalizedOutcome, detail)
  }

  public getMission(): MissionState | null {
    return this.state
      ? {
          ...this.state,
          blockers: [...this.state.blockers],
          suggestedActions: this.state.suggestedActions.map(action => ({ ...action })),
          discoveryDecision: this.state.discoveryDecision ? JSON.parse(JSON.stringify(this.state.discoveryDecision)) as DiscoveryDecision : null,
          foodStrategyCandidates: this.state.foodStrategyCandidates?.map(candidate => ({ ...candidate, blockedBy: [...candidate.blockedBy] })) ?? [],
          foodPolicyContext: this.state.foodPolicyContext ? JSON.parse(JSON.stringify(this.state.foodPolicyContext)) as FoodPolicyContext : null,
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
