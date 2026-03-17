import type { Mineflayer } from '../../libs/mineflayer/core'
import type { BaseState } from './base-manager'
import type { MissionState, SafetyState, WatchdogState } from './mission-manager'
import type { OptimizerState } from './optimizer'
import type { StrategyState } from './strategy-registry'

export type SurvivalMode =
  | 'stable'
  | 'hungry'
  | 'injured'
  | 'mob_pressure'
  | 'night_danger'
  | 'return_to_base'
  | 'respawn_recovery'
  | 'death_loop_recovery'
  | 'homeless'
  | 'shelter_recovery'

export type TimePhase = 'day' | 'dusk' | 'night'
export type RecoveryPhase = 'none' | 'observe' | 'stabilize' | 'return_base' | 'recover_items' | 'rebootstrap'

export interface SurvivalState {
  mode: SurvivalMode
  priority: 'critical' | 'high' | 'medium' | 'low'
  timePhase: TimePhase
  recoveryPhase: RecoveryPhase
  deathPoint: null | { x: number, y: number, z: number }
  deathPointAgeMs: null | number
  nearbyHostiles: number
  shouldPauseMission: boolean
  shouldReturnBase: boolean
  shouldPauseAutonomy: boolean
  reason: string
  suggestedTemplates: string[]
  updatedAt: number
}

const RESPAWN_OBSERVE_WINDOW_MS = 5_000
const RECOVERY_STABILIZE_WINDOW_MS = 20_000
const RECOVER_ITEMS_WINDOW_MS = 90_000
const REBOOTSTRAP_FOOD_THRESHOLD = 2
const REBOOTSTRAP_WOOD_THRESHOLD = 1
const DEATH_POINT_REACHED_DISTANCE = 5
const DEATH_DROP_SCAN_RADIUS = 6
const DEATH_POINT_NO_DROP_CHECK_LIMIT = 2
const LOCAL_FOOD_BUFFER_TARGET_CAP = 8

function buildBaseRecoveryTemplates(base: BaseState, options?: { includeSleep?: boolean, includeWait?: boolean, includeReturn?: boolean }): string[] {
  const templates = [
    ...((options?.includeReturn ?? false) && base.anchor && !base.isNearBase ? ['survival.return_to_safe_base'] : []),
    ...((options?.includeSleep ?? false) && base.hasBed ? ['survival.sleep_if_possible'] : []),
    ...(!base.hasBed ? ['base.place_bed'] : []),
    ...(!base.hasFurnace ? ['base.place_furnace'] : []),
    ...(!base.hasChest ? ['base.place_chest'] : []),
    'base.basic_shelter_setup',
    ...((options?.includeWait ?? false) ? ['survival.wait_for_daylight'] : []),
  ]

  return [...new Set(templates)]
}

function getTimePhase(timeOfDay: number | null | undefined): TimePhase {
  if (typeof timeOfDay !== 'number')
    return 'day'
  if (timeOfDay >= 12000 && timeOfDay < 13000)
    return 'dusk'
  if (timeOfDay >= 13000 && timeOfDay < 23000)
    return 'night'
  return 'day'
}

function countNearbyHostiles(bot: Mineflayer['bot'] | undefined, maxDistance: number): number {
  if (!bot?.entities || !bot.entity?.position)
    return 0

  const hostileNames = new Set(['zombie', 'skeleton', 'creeper', 'spider', 'drowned', 'husk', 'phantom'])
  return Object.values(bot.entities)
    .filter((entity: any) => {
      if (!entity?.position || !hostileNames.has(entity.name))
        return false
      return bot.entity.position.distanceTo(entity.position) <= maxDistance
    })
    .length
}

function toPos(position: { x: number, y: number, z: number } | undefined | null): null | { x: number, y: number, z: number } {
  if (!position)
    return null

  return {
    x: Math.floor(position.x),
    y: Math.floor(position.y),
    z: Math.floor(position.z),
  }
}

function distance(a: { x: number, y: number, z: number }, b: { x: number, y: number, z: number }): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  const dz = a.z - b.z
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function getEffectiveLocalFoodBufferTarget(requestedTarget: number | undefined): number {
  return Math.max(2, Math.min(LOCAL_FOOD_BUFFER_TARGET_CAP, requestedTarget ?? 6))
}

function countDroppedItemsNear(
  bot: Mineflayer['bot'] | undefined,
  center: null | { x: number, y: number, z: number },
  maxDistance: number,
): number {
  if (!bot?.entities || !center)
    return 0

  return Object.values(bot.entities)
    .filter((entity: any) => {
      if (!entity?.position)
        return false

      const isDroppedItem = entity.name === 'item' || (entity.type === 'object' && entity.name === 'item')
      if (!isDroppedItem)
        return false

      return distance(center, entity.position) <= maxDistance
    })
    .length
}

export class SurvivalManager {
  private lastAlivePos: null | { x: number, y: number, z: number } = null
  private lastRecordedDeaths = 0
  private deathPoint: null | { x: number, y: number, z: number } = null
  private deathPointRecordedAt: null | number = null
  private deathPointNoDropChecks = 0

  private state: SurvivalState = {
    mode: 'stable',
    priority: 'low',
    timePhase: 'day',
    recoveryPhase: 'none',
    deathPoint: null,
    deathPointAgeMs: null,
    nearbyHostiles: 0,
    shouldPauseMission: false,
    shouldReturnBase: false,
    shouldPauseAutonomy: false,
    reason: 'No immediate survival pressure.',
    suggestedTemplates: [],
    updatedAt: Date.now(),
  }

  public refresh(
    bot: Mineflayer,
    mission: MissionState,
    watchdog: WatchdogState,
    safety: SafetyState,
    optimizer: OptimizerState,
    strategy: StrategyState,
    base: BaseState,
  ): SurvivalState {
    const now = Date.now()
    const runtimeBot = bot?.bot
    const selfPos = toPos(runtimeBot?.entity?.position)
    const timePhase = getTimePhase(runtimeBot?.time?.timeOfDay)
    const nearbyHostiles = countNearbyHostiles(runtimeBot, 10)
    const selectedFailure = strategy.selectedExperiment?.accepted
      ? strategy.selectedExperiment.basedOn
      : optimizer.failures[0]?.id
    if (safety.health > 0 && selfPos)
      this.lastAlivePos = selfPos
    if (safety.recentDeaths > this.lastRecordedDeaths && this.lastAlivePos) {
      this.deathPoint = { ...this.lastAlivePos }
      this.deathPointRecordedAt = now
      this.deathPointNoDropChecks = 0
    }
    this.lastRecordedDeaths = safety.recentDeaths
    const distanceToDeathPoint = selfPos && this.deathPoint ? distance(selfPos, this.deathPoint) : null
    const deathDropsNearPoint = countDroppedItemsNear(runtimeBot, this.deathPoint, DEATH_DROP_SCAN_RADIUS)
    let deathPointRecoveryExhausted = false

    if (
      this.deathPoint
      && typeof distanceToDeathPoint === 'number'
      && distanceToDeathPoint <= DEATH_POINT_REACHED_DISTANCE
      && safety.health > 0
      && nearbyHostiles === 0
      && safety.status === 'safe'
    ) {
      if (deathDropsNearPoint > 0) {
        this.deathPointNoDropChecks = 0
      }
      else {
        this.deathPointNoDropChecks += 1
        if (this.deathPointNoDropChecks >= DEATH_POINT_NO_DROP_CHECK_LIMIT) {
          this.deathPoint = null
          this.deathPointRecordedAt = null
          this.deathPointNoDropChecks = 0
          deathPointRecoveryExhausted = true
        }
      }
    }
    else if (typeof distanceToDeathPoint === 'number' && distanceToDeathPoint > DEATH_POINT_REACHED_DISTANCE) {
      this.deathPointNoDropChecks = 0
    }

    const deathPointAgeMs = this.deathPointRecordedAt === null ? null : now - this.deathPointRecordedAt
    const updatedDistanceToDeathPoint = selfPos && this.deathPoint ? distance(selfPos, this.deathPoint) : null
    const updatedDeathDropsNearPoint = countDroppedItemsNear(runtimeBot, this.deathPoint, DEATH_DROP_SCAN_RADIUS)
    const bootstrapBroken = mission.inventory.foodItems <= REBOOTSTRAP_FOOD_THRESHOLD
      || (mission.inventory.logs + mission.inventory.planks) <= REBOOTSTRAP_WOOD_THRESHOLD

    let mode: SurvivalMode = 'stable'
    let priority: SurvivalState['priority'] = 'low'
    let recoveryPhase: RecoveryPhase = 'none'
    let shouldPauseMission = false
    let shouldReturnBase = false
    let shouldPauseAutonomy = false
    let reason = 'No immediate survival pressure.'
    let suggestedTemplates: string[] = []

    if (safety.health <= 0) {
      mode = 'respawn_recovery'
      priority = 'critical'
      recoveryPhase = 'observe'
      shouldPauseMission = true
      shouldPauseAutonomy = true
      reason = 'Bot is dead or waiting to respawn.'
      suggestedTemplates = ['recovery.observe_after_respawn']
    }
    else if (safety.lastDeathAgeMs !== null && safety.lastDeathAgeMs <= RESPAWN_OBSERVE_WINDOW_MS) {
      mode = 'respawn_recovery'
      priority = 'critical'
      recoveryPhase = 'observe'
      shouldPauseMission = true
      reason = `Fresh respawn detected ${safety.lastDeathAgeMs}ms ago.`
      suggestedTemplates = ['recovery.observe_after_respawn']
    }
    else if (safety.deathLoopSuspected || selectedFailure === 'death_loop') {
      mode = 'death_loop_recovery'
      priority = 'critical'
      recoveryPhase = base.anchor ? 'return_base' : 'rebootstrap'
      shouldPauseMission = true
      shouldReturnBase = base.anchor !== null
      reason = safety.reason
      suggestedTemplates = shouldReturnBase
        ? ['survival.return_to_safe_base', 'survival.death_loop_stabilize', 'recovery.rebootstrap_after_loss']
        : ['survival.death_loop_stabilize', 'recovery.rebootstrap_after_loss', 'recovery.stabilize_after_respawn']
    }
    else if (
      safety.lastDeathAgeMs !== null
      && safety.lastDeathAgeMs <= RECOVERY_STABILIZE_WINDOW_MS
      && (nearbyHostiles > 0 || safety.status !== 'safe' || safety.food <= 12)
    ) {
      mode = 'respawn_recovery'
      priority = 'high'
      recoveryPhase = 'stabilize'
      shouldPauseMission = true
      shouldReturnBase = base.anchor !== null && !base.isNearBase
      reason = `Post-respawn stabilization needed (${safety.lastDeathAgeMs}ms since death).`
      suggestedTemplates = shouldReturnBase
        ? ['survival.return_to_safe_base', 'recovery.stabilize_after_respawn', 'survival.cover_heal_recover']
        : ['recovery.stabilize_after_respawn', 'survival.cover_heal_recover']
    }
    else if (
      deathPointAgeMs !== null
      && deathPointAgeMs <= RECOVER_ITEMS_WINDOW_MS
      && this.deathPoint
      && nearbyHostiles === 0
      && safety.status === 'safe'
      && safety.food >= 12
      && !safety.deathLoopSuspected
    ) {
      mode = 'respawn_recovery'
      priority = 'medium'
      recoveryPhase = 'recover_items'
      shouldPauseMission = true
      const atDeathPoint = typeof updatedDistanceToDeathPoint === 'number' && updatedDistanceToDeathPoint <= DEATH_POINT_REACHED_DISTANCE
      reason = atDeathPoint
        ? updatedDeathDropsNearPoint > 0
          ? `Reached death point and detected ${updatedDeathDropsNearPoint} nearby drops.`
          : 'Reached death point; perform one bounded drop inspection before giving up.'
        : `Recent death point is still recoverable (${deathPointAgeMs}ms old).`
      suggestedTemplates = atDeathPoint
        ? ['recovery.inspect_death_point_drops', 'survival.return_to_safe_base', 'recovery.rebootstrap_after_loss']
        : ['recovery.return_to_death_point_if_safe', 'recovery.inspect_death_point_drops', 'survival.return_to_safe_base']
    }
    else if (
      bootstrapBroken
      && (deathPointAgeMs !== null || deathPointRecoveryExhausted)
    ) {
      mode = 'respawn_recovery'
      priority = 'high'
      recoveryPhase = 'rebootstrap'
      shouldPauseMission = true
      reason = deathPointRecoveryExhausted
        ? 'Death point no longer has recoverable drops; rebuild essentials first.'
        : 'Recent death likely broke the bootstrap chain; rebuild essentials first.'
      suggestedTemplates = ['recovery.rebootstrap_after_loss', 'resource.collect_food_local_scan', 'resource.collect_logs_local_scan']
    }
    else if (nearbyHostiles > 0 && (safety.status !== 'safe' || timePhase !== 'day')) {
      mode = 'mob_pressure'
      priority = 'high'
      shouldPauseMission = true
      shouldReturnBase = base.anchor !== null
      reason = `Nearby hostile pressure detected (${nearbyHostiles} hostiles within 10 blocks).`
      suggestedTemplates = shouldReturnBase
        ? ['survival.return_to_safe_base', 'survival.cover_heal_recover']
        : ['survival.cover_heal_recover']
    }
    else if (safety.status !== 'safe' && (safety.recentDamageAgeMs !== null || selectedFailure === 'critical_damage_pressure')) {
      mode = 'injured'
      priority = safety.status === 'critical' ? 'critical' : 'high'
      shouldPauseMission = true
      shouldReturnBase = base.anchor !== null && !base.isNearBase
      reason = safety.reason
      suggestedTemplates = shouldReturnBase
        ? ['survival.return_to_safe_base', 'survival.cover_heal_recover']
        : ['survival.cover_heal_recover']
    }
    else if (
      mission.inventory.foodItems < getEffectiveLocalFoodBufferTarget(strategy.active.mission.foodBufferTarget)
      && (safety.food <= 12 || mission.nextStepId === 'collect_food' || mission.nextStepId === 'secure_food_buffer')
    ) {
      mode = 'hungry'
      priority = 'high'
      shouldPauseMission = mission.stage !== 'survive'
      reason = `Food buffer below target (${mission.inventory.foodItems}/${getEffectiveLocalFoodBufferTarget(strategy.active.mission.foodBufferTarget)}).`
      suggestedTemplates = ['resource.collect_food_local_scan']
    }
    else if (timePhase !== 'day' && base.anchor && !base.isReady && nearbyHostiles === 0 && safety.status === 'safe') {
      mode = 'shelter_recovery'
      priority = 'high'
      shouldPauseMission = true
      shouldReturnBase = !base.isNearBase
      reason = `Time phase is ${timePhase}; return to base and finish minimum shelter recovery before resuming progression.`
      suggestedTemplates = buildBaseRecoveryTemplates(base, {
        includeSleep: true,
        includeWait: true,
        includeReturn: true,
      })
    }
    else if (timePhase !== 'day' && base.hasBed) {
      mode = 'night_danger'
      priority = 'high'
      shouldPauseMission = true
      shouldReturnBase = !base.isNearBase && base.anchor !== null
      reason = `Time phase is ${timePhase}; sleeping is preferred.`
      suggestedTemplates = shouldReturnBase
        ? ['survival.return_to_safe_base', 'survival.sleep_if_possible']
        : ['survival.sleep_if_possible', 'survival.wait_for_daylight']
    }
    else if (timePhase !== 'day') {
      mode = 'night_danger'
      priority = 'medium'
      shouldPauseMission = true
      shouldReturnBase = base.anchor !== null && !base.isNearBase
      reason = `Time phase is ${timePhase}; avoid outdoor progression at night.`
      suggestedTemplates = shouldReturnBase
        ? ['survival.return_to_safe_base', 'survival.wait_for_daylight']
        : ['survival.wait_for_daylight']
    }
    else if (
      base.anchor
      && !base.isNearBase
      && !(
        mission.nextStepId === 'collect_logs'
        && mission.templatePatternId === 'resource.collect_logs_local_scan'
      )
      && !(
        mission.nextStepId === 'secure_food_buffer'
        && mission.templatePatternId === 'resource.collect_food_local_scan'
      )
      && !(
        mission.nextStepId === 'collect_food'
        && mission.templatePatternId === 'resource.collect_food_local_scan'
      )
      && (watchdog.status === 'idle' || selectedFailure === 'action_timeout')
    ) {
      mode = 'return_to_base'
      priority = 'medium'
      shouldPauseMission = false
      shouldReturnBase = true
      reason = 'Return to base before resuming longer-range work.'
      suggestedTemplates = ['survival.return_to_safe_base']
    }
    else if (
      base.anchor
      && !base.hasBed
      && base.hasFurnace
      && timePhase === 'day'
      && nearbyHostiles === 0
      && safety.status === 'safe'
    ) {
      mode = 'stable'
      priority = 'low'
      shouldPauseMission = false
      reason = base.hasChest
        ? 'Base lacks a bed, but daytime conditions are safe enough to keep progressing until a bed is available.'
        : 'Base has furnace support and daytime conditions are safe enough to keep progressing while bed/chest remain optional.'
      suggestedTemplates = base.hasChest ? ['base.place_bed'] : ['base.place_bed', 'base.place_chest']
    }
    else if (
      timePhase === 'day'
      && nearbyHostiles === 0
      && safety.status === 'safe'
      && !base.isReady
      && (mission.stage === 'gather_wood' || mission.stage === 'craft_stone_tools')
    ) {
      mode = base.anchor ? 'stable' : 'homeless'
      priority = 'low'
      shouldPauseMission = false
      reason = base.anchor
        ? 'Early wood-and-tool bootstrap stays active during daytime even if the current base anchor lacks support blocks.'
        : 'No stable home anchor exists yet, but the initial wood-and-tool bootstrap should finish before shelter setup takes priority.'
      suggestedTemplates = []
    }
    else if (!base.hasBed || !base.isReady) {
      const earlyBootstrapWithoutAnchor = !base.anchor && (
        mission.stage === 'gather_wood'
        || mission.stage === 'craft_stone_tools'
      )
      mode = base.anchor ? 'shelter_recovery' : 'homeless'
      priority = earlyBootstrapWithoutAnchor ? 'low' : 'medium'
      shouldPauseMission = earlyBootstrapWithoutAnchor ? false : mission.stage !== 'survive'
      reason = base.anchor
        ? 'Base infrastructure is incomplete; bootstrap bed and support blocks.'
        : earlyBootstrapWithoutAnchor
          ? 'No stable home anchor exists yet, but the initial wood-and-tool bootstrap should finish before shelter setup takes priority.'
          : 'No stable home anchor exists yet.'
      suggestedTemplates = earlyBootstrapWithoutAnchor ? [] : buildBaseRecoveryTemplates(base)
    }

    this.state = {
      mode,
      priority,
      timePhase,
      recoveryPhase,
      deathPoint: this.deathPoint ? { ...this.deathPoint } : null,
      deathPointAgeMs,
      nearbyHostiles,
      shouldPauseMission,
      shouldReturnBase,
      shouldPauseAutonomy,
      reason,
      suggestedTemplates,
      updatedAt: now,
    }

    return this.getState()
  }

  public getState(): SurvivalState {
    return JSON.parse(JSON.stringify(this.state)) as SurvivalState
  }
}
