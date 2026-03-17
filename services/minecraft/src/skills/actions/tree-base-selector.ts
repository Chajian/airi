import type { Mineflayer } from '../../libs/mineflayer'
import type { Block } from 'prismarine-block'

import { Vec3 } from 'vec3'

import { getNearestBlocks } from '../world'

export const LOG_BLOCK_NAMES = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log']

export interface TreeCandidate {
  baseBlock: Block
  baseKey: string
  approachPosition: null | Vec3
  clusterCenter: Vec3
  clusterLogs: Block[]
  horizontalDistance: number
  logCountEstimate: number
  trunkHeightEstimate: number
}

export interface TreeCandidateSelectionOptions {
  preferredTarget?: null | { x: number, y: number, z: number }
}

function getHorizontalDistance(a: { position: Vec3 } | { x: number, z: number }, b: { position: Vec3 } | { x: number, z: number }): number {
  const ax = 'position' in a ? a.position.x : a.x
  const az = 'position' in a ? a.position.z : a.z
  const bx = 'position' in b ? b.position.x : b.x
  const bz = 'position' in b ? b.position.z : b.z
  return Math.hypot(ax - bx, az - bz)
}

function getTreeColumnKey(block: Block): string {
  return `${Math.floor(block.position.x)},${Math.floor(block.position.z)}`
}

function sortLogsBottomUp(logs: Block[]): Block[] {
  return [...logs].sort((a, b) => {
    if (a.position.y !== b.position.y)
      return a.position.y - b.position.y
    if (a.position.x !== b.position.x)
      return a.position.x - b.position.x
    return a.position.z - b.position.z
  })
}

function isWalkableBlockName(name: null | string | undefined): boolean {
  return name === 'air' || name === 'cave_air' || name === 'void_air'
}

// NOTICE: Tree-level targeting needs a grounded stand position near the trunk. Directly
// pathing to visible canopy logs produces interrupted or stagnant paths in uneven terrain.
export function findTreeApproachPosition(mineflayer: Mineflayer, logBlock: Block): null | Vec3 {
  const bot = mineflayer.bot
  const baseX = Math.floor(logBlock.position.x)
  const baseY = Math.floor(logBlock.position.y)
  const baseZ = Math.floor(logBlock.position.z)
  const offsets = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
    [2, 0],
    [-2, 0],
    [0, 2],
    [0, -2],
    [0, 0],
  ] as const

  for (const [offsetX, offsetZ] of offsets) {
    const x = baseX + offsetX
    const z = baseZ + offsetZ
    const minY = Math.max(baseY - 32, -64)

    // NOTICE: Prefer the highest valid stand position near the trunk. Scanning upward from
    // deep underground lets cave floors win over the local surface and produces impossible
    // approach targets like `y=-14` for trees whose trunk base is at `y=10`.
    for (let y = baseY; y >= minY; y--) {
      const floor = bot.blockAt(new Vec3(x, y, z))
      const feet = bot.blockAt(new Vec3(x, y + 1, z))
      const head = bot.blockAt(new Vec3(x, y + 2, z))

      if (!floor || !feet || !head)
        continue

      if (floor.boundingBox !== 'block')
        continue

      if (LOG_BLOCK_NAMES.includes(floor.name))
        continue

      if (!isWalkableBlockName(feet.name) || !isWalkableBlockName(head.name))
        continue

      return new Vec3(x, y + 1, z)
    }
  }

  return null
}

function getTreeBaseBlocks(mineflayer: Mineflayer, maxDistance: number): Block[] {
  const logs = getNearestBlocks(mineflayer, LOG_BLOCK_NAMES, maxDistance, 256)
  const baseByColumn = new Map<string, Block>()

  for (const log of logs) {
    const key = getTreeColumnKey(log)
    const current = baseByColumn.get(key)
    if (!current || log.position.y < current.position.y)
      baseByColumn.set(key, log)
  }

  return [...baseByColumn.values()]
}

function collectTreeClusterLogs(mineflayer: Mineflayer, baseBlock: Block): Block[] {
  const bot = mineflayer.bot
  const baseX = Math.floor(baseBlock.position.x)
  const baseY = Math.floor(baseBlock.position.y)
  const baseZ = Math.floor(baseBlock.position.z)
  const clusterLogs: Block[] = []

  for (let x = baseX - 2; x <= baseX + 2; x++) {
    for (let z = baseZ - 2; z <= baseZ + 2; z++) {
      for (let y = baseY; y <= baseY + 12; y++) {
        const block = bot.blockAt(new Vec3(x, y, z))
        if (!block || !LOG_BLOCK_NAMES.includes(block.name))
          continue

        const blockPosition = block.position ?? new Vec3(x, y, z)
        if (Math.hypot(blockPosition.x - baseX, blockPosition.z - baseZ) > 3)
          continue

        clusterLogs.push({
          ...block,
          position: blockPosition,
        } as Block)
      }
    }
  }

  return sortLogsBottomUp(clusterLogs)
}

// NOTICE: This selector promotes tree-level targeting over block-level targeting. It groups
// nearby trunk columns into a reusable candidate so higher-level search can blacklist or score
// an entire tree zone instead of repeatedly retrying a single canopy block.
export function selectTreeBaseCandidates(
  mineflayer: Mineflayer,
  maxDistance: number,
  options: TreeCandidateSelectionOptions = {},
): TreeCandidate[] {
  const treeBases = getTreeBaseBlocks(mineflayer, maxDistance)
  const botPos = mineflayer.bot.entity.position
  const preferredTarget = options.preferredTarget ?? null

  return treeBases
    .map((baseBlock) => {
      const clusterLogs = collectTreeClusterLogs(mineflayer, baseBlock)
      const lowestY = clusterLogs.reduce((minY, log) => Math.min(minY, log.position.y), baseBlock.position.y)
      const highestY = clusterLogs.reduce((maxY, log) => Math.max(maxY, log.position.y), baseBlock.position.y)
      const centerX = clusterLogs.reduce((sum, log) => sum + log.position.x, 0) / Math.max(1, clusterLogs.length)
      const centerZ = clusterLogs.reduce((sum, log) => sum + log.position.z, 0) / Math.max(1, clusterLogs.length)

      return {
        baseBlock,
        baseKey: getTreeColumnKey(baseBlock),
        approachPosition: findTreeApproachPosition(mineflayer, baseBlock),
        clusterCenter: new Vec3(centerX || baseBlock.position.x, lowestY, centerZ || baseBlock.position.z),
        clusterLogs,
        horizontalDistance: getHorizontalDistance(baseBlock, botPos),
        logCountEstimate: clusterLogs.length,
        trunkHeightEstimate: Math.max(1, highestY - lowestY + 1),
      }
    })
    .sort((left, right) => {
      if (preferredTarget) {
        const leftPreferredDistance = Math.hypot(left.clusterCenter.x - preferredTarget.x, left.clusterCenter.z - preferredTarget.z)
        const rightPreferredDistance = Math.hypot(right.clusterCenter.x - preferredTarget.x, right.clusterCenter.z - preferredTarget.z)
        if (leftPreferredDistance !== rightPreferredDistance)
          return leftPreferredDistance - rightPreferredDistance
      }
      if (left.approachPosition && !right.approachPosition)
        return -1
      if (!left.approachPosition && right.approachPosition)
        return 1
      if (left.logCountEstimate !== right.logCountEstimate)
        return right.logCountEstimate - left.logCountEstimate
      if (left.trunkHeightEstimate !== right.trunkHeightEstimate)
        return right.trunkHeightEstimate - left.trunkHeightEstimate
      if (left.horizontalDistance !== right.horizontalDistance)
        return left.horizontalDistance - right.horizontalDistance
      return left.baseBlock.position.y - right.baseBlock.position.y
    })
}

export function isWithinTreeCandidateZone(candidate: Pick<TreeCandidate, 'clusterCenter'>, failedTreeZones: Vec3[], radius = 5): boolean {
  return failedTreeZones.some(zone => Math.hypot(candidate.clusterCenter.x - zone.x, candidate.clusterCenter.z - zone.z) <= radius)
}
