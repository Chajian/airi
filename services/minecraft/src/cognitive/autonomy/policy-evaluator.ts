import type { OptimizerState, OptimizerFailureId } from './optimizer'
import type { StrategyExperimentCandidate } from './experiment-generator'
import type { StrategyProfile } from './strategy-profile'

export interface StrategyEvaluation {
  candidateId: string
  score: number
  scoreDelta: number
  accepted: boolean
  reasons: string[]
}

function round(value: number): number {
  return Math.round(value * 10) / 10
}

function scoreFailureAlignment(
  failureId: OptimizerFailureId,
  profile: StrategyProfile,
  baseWatchdogStuckMs: number,
): number {
  const effectiveWatchdogMs = profile.navigation.watchdogStuckMsOverride ?? baseWatchdogStuckMs

  switch (failureId) {
    case 'death_loop':
      return profile.survival.lowHealthThreshold * 1.3
        + profile.survival.criticalHealthThreshold * 1.1
        + profile.survival.respawnRecoveryWindowMs / 5_000
        + profile.mission.foodBufferTarget * 1.5
        - profile.navigation.localSearchWaypoints * 0.8
    case 'critical_damage_pressure':
      return profile.survival.lowHealthThreshold * 1.4
        + profile.survival.recentDamageWindowMs / 7_500
        + profile.mission.foodBufferTarget
    case 'food_insecurity':
      return profile.mission.foodBufferTarget * 2 + profile.survival.lowHealthThreshold * 0.5
    case 'action_timeout':
      return (baseWatchdogStuckMs - effectiveWatchdogMs) / 10_000
        + (24 - profile.navigation.localScanRadius) * 0.8
        + (5 - profile.navigation.localSearchWaypoints) * 1.2
    case 'resource_scan_dead_end':
      return profile.navigation.localScanRadius / 3 + profile.navigation.localSearchWaypoints * 2
    case 'action_failure_burst':
      return (baseWatchdogStuckMs - effectiveWatchdogMs) / 12_000
        + (5 - profile.navigation.localSearchWaypoints) * 1.2
    case 'giveup_loop':
      return profile.navigation.localScanRadius / 4 + profile.navigation.localSearchWaypoints
  }
}

function scoreProfile(
  profile: StrategyProfile,
  optimizer: OptimizerState,
  baseWatchdogStuckMs: number,
): number {
  let score = optimizer.telemetry.reward.total

  for (const failure of optimizer.failures)
    score += scoreFailureAlignment(failure.id, profile, baseWatchdogStuckMs)

  if (profile.survival.lowHealthThreshold < profile.survival.criticalHealthThreshold)
    score -= 50

  return round(score)
}

export function evaluateStrategyCandidate(
  candidate: StrategyExperimentCandidate,
  activeProfile: StrategyProfile,
  optimizer: OptimizerState,
  baseWatchdogStuckMs: number,
): StrategyEvaluation {
  const currentScore = scoreProfile(activeProfile, optimizer, baseWatchdogStuckMs)
  const candidateScore = scoreProfile(candidate.profile, optimizer, baseWatchdogStuckMs)
  const scoreDelta = round(candidateScore - currentScore)
  const topFailure = optimizer.failures[0]
  const minimumDelta = topFailure?.priority === 'critical' ? 0.5 : topFailure?.priority === 'high' ? 1 : 2

  return {
    candidateId: candidate.id,
    score: candidateScore,
    scoreDelta,
    accepted: scoreDelta >= minimumDelta,
    reasons: [
      `current=${currentScore}`,
      `candidate=${candidateScore}`,
      `minimumDelta=${minimumDelta}`,
      ...candidate.diff,
    ],
  }
}
