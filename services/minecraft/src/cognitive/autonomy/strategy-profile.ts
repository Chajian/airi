export interface StrategyProfile {
  id: string
  version: number
  label: string
  derivedFrom: string | null
  createdAt: number
  survival: {
    criticalHealthThreshold: number
    lowHealthThreshold: number
    recentDamageWindowMs: number
    respawnRecoveryWindowMs: number
    deathLoopWindowMs: number
    deathLoopThreshold: number
  }
  mission: {
    foodBufferTarget: number
    plankTarget: number
    stickTarget: number
    cobblestoneForStonePickaxe: number
    cobblestoneForFurnace: number
    ironIngotTarget: number
  }
  navigation: {
    watchdogStuckMsOverride: number | null
    localScanRadius: number
    localSearchWaypoints: number
  }
}

export function cloneStrategyProfile(profile: StrategyProfile): StrategyProfile {
  return JSON.parse(JSON.stringify(profile)) as StrategyProfile
}

export function createBaselineStrategyProfile(now: number = Date.now()): StrategyProfile {
  return {
    id: 'baseline:v1',
    version: 1,
    label: 'Baseline Survival Bootstrap',
    derivedFrom: null,
    createdAt: now,
    survival: {
      criticalHealthThreshold: 4,
      lowHealthThreshold: 8,
      recentDamageWindowMs: 15_000,
      respawnRecoveryWindowMs: 20_000,
      deathLoopWindowMs: 90_000,
      deathLoopThreshold: 2,
    },
    mission: {
      foodBufferTarget: 6,
      plankTarget: 4,
      stickTarget: 2,
      cobblestoneForStonePickaxe: 3,
      cobblestoneForFurnace: 8,
      ironIngotTarget: 3,
    },
    navigation: {
      watchdogStuckMsOverride: null,
      localScanRadius: 24,
      localSearchWaypoints: 4,
    },
  }
}

function describeChange(label: string, before: number | null, after: number | null): string | null {
  if (before === after)
    return null

  return `${label}: ${before ?? 'default'} -> ${after ?? 'default'}`
}

export function describeStrategyDiff(previous: StrategyProfile, next: StrategyProfile): string[] {
  return [
    describeChange('criticalHealthThreshold', previous.survival.criticalHealthThreshold, next.survival.criticalHealthThreshold),
    describeChange('lowHealthThreshold', previous.survival.lowHealthThreshold, next.survival.lowHealthThreshold),
    describeChange('recentDamageWindowMs', previous.survival.recentDamageWindowMs, next.survival.recentDamageWindowMs),
    describeChange('respawnRecoveryWindowMs', previous.survival.respawnRecoveryWindowMs, next.survival.respawnRecoveryWindowMs),
    describeChange('deathLoopWindowMs', previous.survival.deathLoopWindowMs, next.survival.deathLoopWindowMs),
    describeChange('deathLoopThreshold', previous.survival.deathLoopThreshold, next.survival.deathLoopThreshold),
    describeChange('foodBufferTarget', previous.mission.foodBufferTarget, next.mission.foodBufferTarget),
    describeChange('plankTarget', previous.mission.plankTarget, next.mission.plankTarget),
    describeChange('stickTarget', previous.mission.stickTarget, next.mission.stickTarget),
    describeChange('cobblestoneForStonePickaxe', previous.mission.cobblestoneForStonePickaxe, next.mission.cobblestoneForStonePickaxe),
    describeChange('cobblestoneForFurnace', previous.mission.cobblestoneForFurnace, next.mission.cobblestoneForFurnace),
    describeChange('ironIngotTarget', previous.mission.ironIngotTarget, next.mission.ironIngotTarget),
    describeChange('watchdogStuckMsOverride', previous.navigation.watchdogStuckMsOverride, next.navigation.watchdogStuckMsOverride),
    describeChange('localScanRadius', previous.navigation.localScanRadius, next.navigation.localScanRadius),
    describeChange('localSearchWaypoints', previous.navigation.localSearchWaypoints, next.navigation.localSearchWaypoints),
  ].filter((item): item is string => Boolean(item))
}
