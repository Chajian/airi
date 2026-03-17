import type { FailurePattern, OptimizerFailureId, OptimizerFocusArea, OptimizerState } from './optimizer'
import type { StrategyProfile } from './strategy-profile'

import { cloneStrategyProfile, describeStrategyDiff } from './strategy-profile'

export interface StrategyExperimentCandidate {
  id: string
  label: string
  basedOn: OptimizerFailureId
  focusArea: OptimizerFocusArea
  rationale: string
  profile: StrategyProfile
  diff: string[]
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function withMetadata(
  activeProfile: StrategyProfile,
  profile: StrategyProfile,
  failure: FailurePattern,
): StrategyExperimentCandidate | null {
  const diff = describeStrategyDiff(activeProfile, profile)
  if (diff.length === 0)
    return null

  return {
    id: `${failure.id}:v${profile.version}`,
    label: `${failure.id} recovery`,
    basedOn: failure.id,
    focusArea: failure.id === 'resource_scan_dead_end' || failure.id === 'action_timeout'
      ? 'navigation'
      : failure.id === 'food_insecurity' || failure.id === 'food_search_dead_end' || failure.id === 'farm_setup_low_roi'
        ? 'resource'
        : 'survival',
    rationale: failure.evidence,
    profile,
    diff,
  }
}

function createCandidateProfile(
  activeProfile: StrategyProfile,
  failure: FailurePattern,
  now: number,
): StrategyExperimentCandidate | null {
  const profile = cloneStrategyProfile(activeProfile)
  profile.version = activeProfile.version + 1
  profile.id = `${failure.id}:candidate:v${profile.version}`
  profile.label = `${failure.id} adaptive profile`
  profile.derivedFrom = activeProfile.id
  profile.createdAt = now

  switch (failure.id) {
    case 'death_loop':
      profile.survival.criticalHealthThreshold = clamp(Math.max(profile.survival.criticalHealthThreshold, 6), 4, 10)
      profile.survival.lowHealthThreshold = clamp(Math.max(profile.survival.lowHealthThreshold, 12), 8, 16)
      profile.survival.respawnRecoveryWindowMs = clamp(profile.survival.respawnRecoveryWindowMs + 15_000, 20_000, 60_000)
      profile.mission.foodBufferTarget = clamp(profile.mission.foodBufferTarget + 4, 6, 16)
      profile.navigation.watchdogStuckMsOverride = Math.min(profile.navigation.watchdogStuckMsOverride ?? 90_000, 90_000)
      profile.navigation.localSearchWaypoints = clamp(profile.navigation.localSearchWaypoints - 1, 2, 8)
      return withMetadata(activeProfile, profile, failure)
    case 'critical_damage_pressure':
      profile.survival.lowHealthThreshold = clamp(profile.survival.lowHealthThreshold + 2, 8, 16)
      profile.survival.recentDamageWindowMs = clamp(profile.survival.recentDamageWindowMs + 10_000, 15_000, 45_000)
      profile.mission.foodBufferTarget = clamp(profile.mission.foodBufferTarget + 2, 6, 16)
      return withMetadata(activeProfile, profile, failure)
    case 'food_insecurity':
      profile.survival.lowHealthThreshold = clamp(profile.survival.lowHealthThreshold + 1, 8, 16)
      profile.mission.foodBufferTarget = clamp(profile.mission.foodBufferTarget + 4, 6, 16)
      return withMetadata(activeProfile, profile, failure)
    case 'food_search_dead_end':
      profile.navigation.localScanRadius = clamp(profile.navigation.localScanRadius + 6, 12, 48)
      profile.navigation.localSearchWaypoints = clamp(profile.navigation.localSearchWaypoints + 1, 2, 8)
      profile.mission.foodBufferTarget = clamp(profile.mission.foodBufferTarget + 2, 6, 16)
      return withMetadata(activeProfile, profile, failure)
    case 'unsafe_hunt_under_low_health':
      profile.survival.lowHealthThreshold = clamp(profile.survival.lowHealthThreshold + 2, 8, 16)
      profile.survival.criticalHealthThreshold = clamp(profile.survival.criticalHealthThreshold + 1, 4, 10)
      profile.mission.foodBufferTarget = clamp(profile.mission.foodBufferTarget + 2, 6, 16)
      return withMetadata(activeProfile, profile, failure)
    case 'farm_setup_low_roi':
      profile.mission.foodBufferTarget = clamp(profile.mission.foodBufferTarget + 1, 6, 16)
      profile.navigation.localSearchWaypoints = clamp(profile.navigation.localSearchWaypoints - 1, 2, 8)
      return withMetadata(activeProfile, profile, failure)
    case 'action_timeout':
      profile.navigation.watchdogStuckMsOverride = Math.min(profile.navigation.watchdogStuckMsOverride ?? 60_000, 60_000)
      profile.navigation.localScanRadius = clamp(profile.navigation.localScanRadius - 4, 12, 40)
      profile.navigation.localSearchWaypoints = clamp(profile.navigation.localSearchWaypoints - 1, 2, 8)
      return withMetadata(activeProfile, profile, failure)
    case 'resource_scan_dead_end':
      profile.navigation.localScanRadius = clamp(profile.navigation.localScanRadius + 8, 12, 48)
      profile.navigation.localSearchWaypoints = clamp(profile.navigation.localSearchWaypoints + 2, 2, 8)
      return withMetadata(activeProfile, profile, failure)
    case 'action_failure_burst':
      profile.navigation.watchdogStuckMsOverride = Math.min(profile.navigation.watchdogStuckMsOverride ?? 45_000, 45_000)
      profile.navigation.localSearchWaypoints = clamp(profile.navigation.localSearchWaypoints - 1, 2, 8)
      return withMetadata(activeProfile, profile, failure)
    case 'giveup_loop':
      profile.navigation.localScanRadius = clamp(profile.navigation.localScanRadius + 6, 12, 48)
      profile.navigation.localSearchWaypoints = clamp(profile.navigation.localSearchWaypoints + 1, 2, 8)
      return withMetadata(activeProfile, profile, failure)
  }
}

export function generateStrategyExperiments(
  optimizer: OptimizerState,
  activeProfile: StrategyProfile,
  now: number = Date.now(),
): StrategyExperimentCandidate[] {
  const seen = new Set<string>()
  const candidates: StrategyExperimentCandidate[] = []

  for (const failure of optimizer.failures.slice(0, 3)) {
    if (seen.has(failure.id))
      continue

    const candidate = createCandidateProfile(activeProfile, failure, now)
    if (!candidate)
      continue

    seen.add(failure.id)
    candidates.push(candidate)
  }

  return candidates
}
