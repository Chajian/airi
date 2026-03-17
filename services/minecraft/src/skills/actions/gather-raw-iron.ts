import type { Block } from 'prismarine-block'

import type { Mineflayer } from '../../libs/mineflayer'

import { sleep } from '@moeru/std'
import { Vec3 } from 'vec3'

import { useLogger } from '../../utils/logger'
import { breakBlockAt } from '../blocks'
import { goToPosition } from '../movement'
import { getNearestBlocks } from '../world'
import { stripMine } from './strip-mine'
import { pickupNearbyItems } from './world-interactions'

const logger = useLogger()
const RAW_IRON_BLOCK_NAMES = ['iron_ore', 'deepslate_iron_ore']
const WALKABLE_BLOCK_NAMES = new Set(['air', 'cave_air', 'void_air'])
const HAZARDOUS_BLOCK_NAMES = new Set(['lava', 'water'])

function blockKey(block: Block): string {
  return `${Math.floor(block.position.x)},${Math.floor(block.position.y)},${Math.floor(block.position.z)}`
}

function getRawIronCount(mineflayer: Mineflayer): number {
  return mineflayer.bot.inventory
    .items()
    .filter(item => item.name === 'raw_iron')
    .reduce((sum, item) => sum + item.count, 0)
}

function getOreClusterKey(block: Block): string {
  return `${Math.floor(block.position.x)},${Math.floor(block.position.z)}`
}

function getHorizontalDistance(a: Block, b: Block): number {
  return Math.hypot(a.position.x - b.position.x, a.position.z - b.position.z)
}

function getOreCandidates(mineflayer: Mineflayer, maxDistance: number): Block[] {
  return getNearestBlocks(mineflayer, RAW_IRON_BLOCK_NAMES, maxDistance, 128)
}

function isWalkableBlockName(name: string | null | undefined): boolean {
  return typeof name === 'string' && WALKABLE_BLOCK_NAMES.has(name)
}

function isSafeDiggableApproachBlock(name: string | null | undefined): boolean {
  if (typeof name !== 'string')
    return false

  if (RAW_IRON_BLOCK_NAMES.includes(name))
    return false

  return !HAZARDOUS_BLOCK_NAMES.has(name)
}

// NOTICE: Visible ore coordinates are often embedded in walls or shallow cliff faces. Restricting the
// approach target to the six immediately-adjacent cells is too strict in hilly terrain, so we search a
// small surrounding prism for a standable cell that stays close enough to mine from.
export function findRawIronApproachPosition(mineflayer: Mineflayer, oreBlock: Block): Vec3 | null {
  const bot = mineflayer.bot
  const originX = Math.floor(oreBlock.position.x)
  const originY = Math.floor(oreBlock.position.y)
  const originZ = Math.floor(oreBlock.position.z)
  const candidateOffsets = [
    [0, 0],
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
  ] as const

  const tryFindApproach = (allowDiggableOccupancy: boolean): Vec3 | null => {
    for (const [offsetX, offsetZ] of candidateOffsets) {
      const standX = originX + offsetX
      const standZ = originZ + offsetZ
      const minY = Math.max(originY - 8, -64)
      const maxY = originY + 2

      for (let floorY = minY; floorY <= maxY; floorY++) {
        const floor = bot.blockAt(new Vec3(standX, floorY, standZ))
        const feet = bot.blockAt(new Vec3(standX, floorY + 1, standZ))
        const head = bot.blockAt(new Vec3(standX, floorY + 2, standZ))

        if (!floor || !feet || !head)
          continue

        if (floor.boundingBox !== 'block')
          continue

        if (RAW_IRON_BLOCK_NAMES.includes(floor.name))
          continue

        const occupiable = allowDiggableOccupancy
          ? isSafeDiggableApproachBlock(feet.name) && isSafeDiggableApproachBlock(head.name)
          : isWalkableBlockName(feet.name) && isWalkableBlockName(head.name)
        if (!occupiable)
          continue

        const standPos = new Vec3(standX, floorY + 1, standZ)
        if (standPos.distanceTo(oreBlock.position) > 4.5)
          continue

        return standPos
      }
    }

    return null
  }

  return tryFindApproach(false) ?? tryFindApproach(true)
}

function getClusterCandidates(mineflayer: Mineflayer, anchor: Block): Block[] {
  return getNearestBlocks(mineflayer, RAW_IRON_BLOCK_NAMES, 8, 64)
    .filter(candidate =>
      getHorizontalDistance(candidate, anchor) <= 5
      && Math.abs(candidate.position.y - anchor.position.y) <= 5,
    )
}

/**
 * Gather nearby raw iron deterministically by approaching a reachable ore face,
 * mining the local vein, and treating partial ore gains as valid progress.
 */
export async function gatherRawIron(
  mineflayer: Mineflayer,
  num: number,
  maxDistance = 32,
): Promise<{ ok: boolean, collected: number }> {
  logger.log(`Gathering raw iron... I need to collect ${num} raw iron.`)
  mineflayer.bot.chat(`Gathering raw iron... I need to collect ${num} raw iron.`)

  try {
    let rawIronCount = getRawIronCount(mineflayer)
    const startingRawIronCount = rawIronCount
    const requiredRawIronCount = startingRawIronCount + Math.max(1, num)
    const failedOreClusters = new Set<string>()

    while (rawIronCount < requiredRawIronCount) {
      rawIronCount = getRawIronCount(mineflayer)
      if (rawIronCount >= requiredRawIronCount)
        break

      logger.log('Looking for raw iron ore nearby...', {
        currentRawIron: rawIronCount,
        requiredRawIronCount,
        requestedAdditionalRawIron: num,
      })

      const candidates = getOreCandidates(mineflayer, maxDistance)
        .filter(candidate => !failedOreClusters.has(getOreClusterKey(candidate)))
      const oreTarget = candidates[0] ?? null

      if (!oreTarget) {
        if (rawIronCount > startingRawIronCount) {
          logger.log(`Raw iron gathering made partial progress before local ore candidates ran out. Total raw iron now: ${rawIronCount}.`)
          return { ok: true, collected: rawIronCount - startingRawIronCount }
        }

        // Fallback to strip mining
        logger.log('No visible iron ore. Falling back to strip mining.')
        const stripResult = await stripMine(mineflayer, {
          targetOreNames: RAW_IRON_BLOCK_NAMES,
          targetY: 16,
          maxTunnelLength: 32,
        })
        if (stripResult.collected > 0) {
          rawIronCount = getRawIronCount(mineflayer)
          return { ok: true, collected: rawIronCount - startingRawIronCount }
        }
        return { ok: false, collected: 0 }
      }

      const approachPosition = findRawIronApproachPosition(mineflayer, oreTarget)
      if (!approachPosition) {
        failedOreClusters.add(getOreClusterKey(oreTarget))
        continue
      }

      const destinationReached = await goToPosition(
        mineflayer,
        approachPosition.x,
        approachPosition.y,
        approachPosition.z,
        2,
      )

      if (!destinationReached.ok) {
        failedOreClusters.add(getOreClusterKey(oreTarget))
        continue
      }

      const cluster = getClusterCandidates(mineflayer, oreTarget)
        .filter(candidate => !failedOreClusters.has(blockKey(candidate)))
      if (cluster.length === 0) {
        failedOreClusters.add(getOreClusterKey(oreTarget))
        continue
      }

      let minedAnyOre = false
      for (const oreBlock of cluster) {
        rawIronCount = getRawIronCount(mineflayer)
        if (rawIronCount >= requiredRawIronCount)
          break

        try {
          await breakBlockAt(mineflayer, oreBlock.position.x, oreBlock.position.y, oreBlock.position.z)
          minedAnyOre = true
          await sleep(800)
          await pickupNearbyItems(mineflayer, 6)
          await sleep(1200)
          failedOreClusters.delete(blockKey(oreBlock))
        }
        catch {
          failedOreClusters.add(blockKey(oreBlock))
        }
      }

      rawIronCount = getRawIronCount(mineflayer)
      if (minedAnyOre && rawIronCount > startingRawIronCount) {
        failedOreClusters.clear()
      }
      else if (!minedAnyOre) {
        failedOreClusters.add(getOreClusterKey(oreTarget))
      }

      logger.log(`Collected raw iron. Total raw iron now: ${rawIronCount}. Delta: ${rawIronCount - startingRawIronCount}.`)
    }

    logger.log(`Raw iron gathering complete! Total raw iron now: ${rawIronCount}. Delta collected: ${rawIronCount - startingRawIronCount}.`)
    return { ok: rawIronCount >= requiredRawIronCount || rawIronCount > startingRawIronCount, collected: rawIronCount - startingRawIronCount }
  }
  catch (error) {
    console.error('Failed to gather raw iron:', error)
    return { ok: false, collected: 0 }
  }
}
