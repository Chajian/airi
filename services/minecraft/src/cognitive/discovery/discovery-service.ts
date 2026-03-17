import type { Mineflayer } from '../../libs/mineflayer/core'
import { getResourceProfile } from './resource-profile'
import { SearchMemoryStore } from './search-memory'
import type {
  CandidateKind,
  DiscoveryCandidate,
  DiscoveryContext,
  DiscoveryDecision,
  DiscoveryOutcome,
  DiscoveryPosition,
  SearchMemoryEntry,
  SearchMode,
} from './types'

const FOOD_CROP_NAMES = ['wheat', 'carrots', 'potatoes', 'beetroots']
const FOOD_CROP_MATURE_AGE: Record<string, number> = {
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
}
const LOG_BLOCK_NAMES = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log']
const RAW_IRON_BLOCK_NAMES = ['iron_ore', 'deepslate_iron_ore']
const PASSIVE_ANIMAL_NAMES = new Set(['cow', 'pig', 'sheep', 'chicken', 'rabbit'])

function makeId(kind: CandidateKind, pos: DiscoveryPosition): string {
  return `${kind}:${Math.floor(pos.x)}:${Math.floor(pos.y)}:${Math.floor(pos.z)}`
}

function distance(left: DiscoveryPosition, right: DiscoveryPosition): number {
  return Math.hypot(left.x - right.x, left.y - right.y, left.z - right.z)
}

function scoreMemory(entries: SearchMemoryEntry[]): number {
  return entries.reduce((sum, entry) => {
    if (entry.type === 'hotspot')
      return sum + Math.max(0.5, entry.score)
    if (entry.type === 'coldspot' || entry.type === 'failed_route')
      return sum - Math.max(0.5, entry.score)
    if (entry.type === 'hazard')
      return sum - Math.max(0.75, entry.score)
    return sum
  }, 0)
}

function scoreCandidate(candidate: DiscoveryCandidate, nearbyMemory: SearchMemoryEntry[]): DiscoveryCandidate {
  const memoryScore = scoreMemory(nearbyMemory)
  const totalScore = Math.round((
    candidate.estimatedYield * 10
    - candidate.distance * 0.8
    - Math.abs(candidate.verticalDelta) * 1.2
    - candidate.riskScore * 8
    + candidate.reachabilityScore * 6
    + memoryScore * 10
  ) * 10) / 10

  return {
    ...candidate,
    memoryScore,
    totalScore,
  }
}

function computeRingExpansionTarget(context: DiscoveryContext, nearbyMemory: SearchMemoryEntry[]): DiscoveryPosition {
  const center = context.anchorPos ?? context.botPos
  const stride = Math.max(8, Math.min(16, context.strategy.localScanRadius))
  const index = nearbyMemory.length % 4
  const offsets = [
    { x: stride, z: 0 },
    { x: 0, z: stride },
    { x: -stride, z: 0 },
    { x: 0, z: -stride },
  ]
  const offset = offsets[index] ?? offsets[0]
  return {
    x: center.x + offset.x,
    y: center.y,
    z: center.z + offset.z,
  }
}

function classifyRecoveryMode(context: DiscoveryContext, nearbyMemory: SearchMemoryEntry[]): { mode: SearchMode, target: DiscoveryPosition | null, reason: string } {
  const lastFailure = context.lastFailureReason?.toLowerCase() ?? ''
  const isNavigationFailure = lastFailure.includes('gotocoordinate') && (
    lastFailure.includes('interrupted')
    || lastFailure.includes('no path')
    || lastFailure.includes('nopath')
    || lastFailure.includes('timeout')
  )

  if (context.health <= Math.max(5, context.strategy.lowHealthThreshold - 2) || context.nearbyHostiles >= 2) {
    return {
      mode: 'fallback_recovery',
      target: context.anchorPos ?? null,
      reason: 'Food discovery is paused because the area is unsafe for new search movement.',
    }
  }

  if (isNavigationFailure) {
    return {
      mode: 'anchor_reset',
      target: context.anchorPos ?? context.botPos,
      reason: 'Recent navigation failure suggests resetting to the local anchor before widening the food search.',
    }
  }

  return {
    mode: 'ring_expansion',
    target: computeRingExpansionTarget(context, nearbyMemory),
    reason: 'No visible local food source was found, so expand the bounded search ring.',
  }
}

function averagePosition(points: DiscoveryPosition[]): DiscoveryPosition {
  if (points.length === 0)
    return { x: 0, y: 0, z: 0 }
  const total = points.reduce((sum, point) => ({
    x: sum.x + point.x,
    y: sum.y + point.y,
    z: sum.z + point.z,
  }), { x: 0, y: 0, z: 0 })
  return {
    x: total.x / points.length,
    y: total.y / points.length,
    z: total.z / points.length,
  }
}

function cropCandidateKind(count: number): CandidateKind {
  return count >= 8 ? 'village_farmland' : 'mature_crop_patch'
}

function visibleLogCandidateKind(count: number): CandidateKind {
  return count >= 3 ? 'tree_cluster' : 'visible_log_block'
}

function oreCandidateKind(_count: number): CandidateKind {
  return 'exposed_ore'
}

function findFoodCandidates(bot: Mineflayer['bot'] | undefined, context: DiscoveryContext): DiscoveryCandidate[] {
  const candidates: DiscoveryCandidate[] = []
  if (!bot?.entity?.position)
    return candidates

  const selfPos = bot.entity.position as DiscoveryPosition
  const scanRadius = Math.max(16, context.strategy.localScanRadius)
  const matureCropPositions: DiscoveryPosition[] = []

  if (bot.findBlocks && bot.blockAt) {
    const positions = bot.findBlocks({
      matching: (block: { name: string }) => FOOD_CROP_NAMES.includes(block.name),
      maxDistance: Math.max(16, Math.min(32, scanRadius)),
      count: 24,
    })
    if (Array.isArray(positions)) {
      for (const position of positions) {
        const block = bot.blockAt(position)
        if (!block)
          continue
        const props = (block as { getProperties?: () => { age?: number } }).getProperties?.()
        const matureAge = FOOD_CROP_MATURE_AGE[block.name]
        if (typeof matureAge === 'number' && props?.age === matureAge)
          matureCropPositions.push({ x: position.x, y: position.y, z: position.z })
      }
    }
  }
  if (matureCropPositions.length > 0) {
    const pos = averagePosition(matureCropPositions)
    candidates.push({
      id: makeId(cropCandidateKind(matureCropPositions.length), pos),
      domain: 'food',
      kind: cropCandidateKind(matureCropPositions.length),
      pos,
      distance: distance(selfPos, pos),
      verticalDelta: pos.y - selfPos.y,
      estimatedYield: matureCropPositions.length,
      riskScore: context.nearbyHostiles > 0 ? 1 : 0,
      reachabilityScore: 1,
      memoryScore: 0,
      totalScore: 0,
      evidence: [`mature_crops=${matureCropPositions.length}`],
    })
  }

  const animalPositions: DiscoveryPosition[] = []
  for (const entity of Object.values(bot.entities ?? {})) {
    const name = entity?.name ?? entity?.displayName ?? ''
    if (!PASSIVE_ANIMAL_NAMES.has(String(name)))
      continue
    if (!entity.position)
      continue
    if (entity.position.distanceTo(selfPos as any) > Math.max(scanRadius, 32))
      continue
    animalPositions.push({ x: entity.position.x, y: entity.position.y, z: entity.position.z })
  }
  if (animalPositions.length > 0) {
    const pos = averagePosition(animalPositions)
    candidates.push({
      id: makeId('animal_cluster', pos),
      domain: 'food',
      kind: 'animal_cluster',
      pos,
      distance: distance(selfPos, pos),
      verticalDelta: pos.y - selfPos.y,
      estimatedYield: animalPositions.length,
      riskScore: context.nearbyHostiles > 0 ? 1 : 0,
      reachabilityScore: 0.85,
      memoryScore: 0,
      totalScore: 0,
      evidence: [`passive_animals=${animalPositions.length}`],
    })
  }

  return candidates
}

function findBlockCandidates(
  bot: Mineflayer['bot'] | undefined,
  context: DiscoveryContext,
  blockNames: string[],
  kindForCount: (count: number) => CandidateKind,
): DiscoveryCandidate[] {
  const candidates: DiscoveryCandidate[] = []
  if (!bot?.entity?.position || !bot.findBlocks || !bot.blockAt)
    return candidates

  const selfPos = bot.entity.position as DiscoveryPosition
  const scanRadius = Math.max(16, context.strategy.localScanRadius)
  const positions = bot.findBlocks({
    matching: (block: { name: string }) => blockNames.includes(block.name),
    maxDistance: Math.max(16, Math.min(48, scanRadius + 8)),
    count: 24,
  })
  const matchedPositions: DiscoveryPosition[] = []
  if (!Array.isArray(positions))
    return candidates

  for (const position of positions) {
    const block = bot.blockAt(position)
    if (!block || !blockNames.includes(block.name))
      continue
    matchedPositions.push({ x: position.x, y: position.y, z: position.z })
  }

  if (matchedPositions.length <= 0)
    return candidates

  const pos = averagePosition(matchedPositions)
  const kind = kindForCount(matchedPositions.length)
  candidates.push({
    id: makeId(kind, pos),
    domain: context.domain,
    kind,
    pos,
    distance: distance(selfPos, pos),
    verticalDelta: pos.y - selfPos.y,
    estimatedYield: matchedPositions.length,
    riskScore: context.nearbyHostiles > 0 ? 1 : 0,
    reachabilityScore: kind === 'exposed_ore' ? 0.8 : 0.9,
    memoryScore: 0,
    totalScore: 0,
    evidence: [`visible_blocks=${matchedPositions.length}`],
  })

  return candidates
}

function findCandidates(bot: Mineflayer['bot'] | undefined, context: DiscoveryContext): DiscoveryCandidate[] {
  switch (context.domain) {
    case 'food':
      return findFoodCandidates(bot, context)
    case 'logs':
      return findBlockCandidates(bot, context, LOG_BLOCK_NAMES, visibleLogCandidateKind)
    case 'raw_iron':
      return findBlockCandidates(bot, context, RAW_IRON_BLOCK_NAMES, oreCandidateKind)
    default:
      return []
  }
}

export class DiscoveryService {
  constructor(private readonly memory: SearchMemoryStore = new SearchMemoryStore()) {}

  public plan(bot: Mineflayer['bot'] | undefined, context: DiscoveryContext): DiscoveryDecision {
    const profile = getResourceProfile(context.domain)
    const nearbyMemory = this.memory.getNearby(context.domain, context.anchorPos ?? context.botPos, Math.max(16, profile.maxLocalRadius))
    const rawCandidates = findCandidates(bot, context)
    const candidates = rawCandidates
      .map(candidate => scoreCandidate(candidate, this.memory.getNearby(context.domain, candidate.pos, 12)))
      .sort((left, right) => right.totalScore - left.totalScore)
    const selectedCandidate = candidates[0] ?? null

    if (selectedCandidate) {
      return {
        domain: context.domain,
        mode: 'visible_local_scan',
        selectedCandidate,
        candidates,
        navigationTarget: selectedCandidate.pos,
        reason: `Prefer the highest-scoring visible food candidate: ${selectedCandidate.kind}.`,
        fallback: {
          onNoCandidate: 'ring_expansion',
          onInterrupted: 'anchor_reset',
          onNoPath: 'anchor_reset',
        },
      }
    }

    const recovery = classifyRecoveryMode(context, nearbyMemory)
    return {
      domain: context.domain,
      mode: recovery.mode,
      selectedCandidate: null,
      candidates,
      navigationTarget: recovery.target,
      reason: recovery.reason,
      fallback: {
        onNoCandidate: recovery.mode === 'fallback_recovery' ? 'fallback_recovery' : 'ring_expansion',
        onInterrupted: 'anchor_reset',
        onNoPath: 'anchor_reset',
      },
    }
  }

  public planFoodDiscovery(bot: Mineflayer['bot'] | undefined, context: DiscoveryContext): DiscoveryDecision {
    return this.plan(bot, {
      ...context,
      domain: 'food',
    })
  }

  public report(context: DiscoveryContext, decision: DiscoveryDecision, outcome: DiscoveryOutcome): void {
    const pos = decision.selectedCandidate?.pos ?? decision.navigationTarget ?? context.botPos

    if (outcome.ok && outcome.yieldScore >= 2) {
      this.memory.record({
        domain: context.domain,
        type: 'hotspot',
        pos,
        radius: 10,
        score: Math.max(1, outcome.yieldScore),
        reason: `food_yield=${outcome.yieldScore}`,
        expiresAt: Date.now() + 15 * 60_000,
      })
      return
    }

    if (outcome.failureType === 'interrupted' || outcome.failureType === 'no_path' || outcome.failureType === 'timeout') {
      this.memory.record({
        domain: context.domain,
        type: 'failed_route',
        pos,
        radius: 10,
        score: 1,
        reason: outcome.failureType,
        expiresAt: Date.now() + 10 * 60_000,
      })
      return
    }

    if (outcome.failureType === 'no_candidate' || outcome.failureType === 'low_yield' || (!outcome.ok && outcome.failureType === null)) {
      this.memory.record({
        domain: context.domain,
        type: 'coldspot',
        pos,
        radius: 12,
        score: 1,
        reason: outcome.failureType ?? 'low_yield',
        expiresAt: Date.now() + 10 * 60_000,
      })
    }
  }

  public reportFoodDiscovery(context: DiscoveryContext, decision: DiscoveryDecision, outcome: DiscoveryOutcome): void {
    this.report({
      ...context,
      domain: 'food',
    }, decision, outcome)
  }
}
