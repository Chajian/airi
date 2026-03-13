import type { Mineflayer } from '../../libs/mineflayer'

import { sleep } from '@moeru/std'
import { Vec3 } from 'vec3'

import { useLogger } from '../../utils/logger'
import { breakBlockAt } from '../blocks'
import { goToPosition, moveAway } from '../movement'
import { getNearestBlocks } from '../world'
import { findTreeApproachPosition, isWithinTreeCandidateZone, LOG_BLOCK_NAMES, selectTreeBaseCandidates } from './tree-base-selector'
import { pickupNearbyItems } from './world-interactions'

const logger = useLogger()

export { findTreeApproachPosition } from './tree-base-selector'
function getHorizontalDistance(a: { position: Vec3 }, b: { position: Vec3 }): number {
  return Math.hypot(a.position.x - b.position.x, a.position.z - b.position.z)
}

export interface GatherWoodOptions {
  preferredTarget?: null | { x: number, y: number, z: number }
  failedTreeZones?: Array<{ x: number, y: number, z: number }>
  failedTreeZoneRadius?: number
}

/**
 * Gather wood blocks nearby to collect logs.
 *
 * @param mineflayer The mineflayer instance.
 * @param num The number of wood logs to gather.
 * @param maxDistance The maximum distance to search for wood blocks.
 * @returns Whether the wood gathering was successful.
 */
export async function gatherWood(
  mineflayer: Mineflayer,
  num: number,
  maxDistance = 64,
  options: GatherWoodOptions = {},
): Promise<{ ok: boolean, collected: number }> {
  logger.log(`Gathering wood... I need to collect ${num} logs.`)
  mineflayer.bot.chat(`Gathering wood... I need to collect ${num} logs.`)

  try {
    let logsCount = getLogsCount(mineflayer)
    const startingLogsCount = logsCount
    const failedTreeColumns = new Set<string>()
    const failedTreeZones: Vec3[] = (options.failedTreeZones ?? []).map(zone => new Vec3(zone.x, zone.y, zone.z))
    let moveAwayAttempts = 0
    const MAX_MOVE_AWAY_ATTEMPTS = 3
    logger.log(`I currently have ${logsCount} logs.`)

    while (logsCount < num) {
      logsCount = getLogsCount(mineflayer)
      if (logsCount >= num)
        break

      // Gather 1 extra log to account for any failures
      logger.log(`Looking for wood blocks nearby...`, logsCount, num)

      const candidates = selectTreeBaseCandidates(mineflayer, maxDistance, {
        preferredTarget: options.preferredTarget ?? null,
      })
        .filter(candidate => !failedTreeColumns.has(candidate.baseKey))
        .filter(candidate => !isWithinTreeCandidateZone(candidate, failedTreeZones, options.failedTreeZoneRadius ?? 8))
      const treeCandidate = candidates[0] ?? null

      if (!treeCandidate) {
        if (failedTreeColumns.size > 0) {
          if (logsCount > startingLogsCount) {
            logger.log(`Wood gathering made partial progress before local tree candidates ran out. Total logs now: ${logsCount}.`)
            return { ok: true, collected: logsCount - startingLogsCount }
          }
          logger.log('Visible tree candidates are unreachable from the current position.')
          return { ok: false, collected: 0 }
        }
        moveAwayAttempts++
        if (moveAwayAttempts > MAX_MOVE_AWAY_ATTEMPTS) {
          logger.log(`No wood blocks found after ${MAX_MOVE_AWAY_ATTEMPTS} move-away attempts. Giving up.`)
          return { ok: false, collected: 0 }
        }
        logger.log('No wood blocks found nearby.')
        await moveAway(mineflayer, 50)
        continue
      }

      const woodBlock = treeCandidate.baseBlock
      const approachPosition = treeCandidate.approachPosition ?? findTreeApproachPosition(mineflayer, woodBlock)
      const destinationReached = await goToPosition(
        mineflayer,
        approachPosition?.x ?? woodBlock.position.x,
        approachPosition?.y ?? woodBlock.position.y,
        approachPosition?.z ?? woodBlock.position.z,
        2,
      )

      if (!destinationReached) {
        logger.log('Unable to reach the wood block.')
        failedTreeColumns.add(treeCandidate.baseKey)
        failedTreeZones.push(treeCandidate.clusterCenter)
        continue
      }

      const aTree = treeCandidate.clusterLogs.length > 0
        ? treeCandidate.clusterLogs
        : getNearestBlocks(mineflayer, LOG_BLOCK_NAMES, 8, 32)
            .filter(log => getHorizontalDistance(log, woodBlock) <= 5)
      if (aTree.length === 0) {
        logger.log('No wood blocks found nearby.')
        failedTreeColumns.add(treeCandidate.baseKey)
        failedTreeZones.push(treeCandidate.clusterCenter)
        continue
      }

      try {
        for (const aLog of aTree) {
          await breakBlockAt(mineflayer, aLog.position.x, aLog.position.y, aLog.position.z)
          await sleep(1200) // Simulate gathering delay
        }
        await pickupNearbyItems(mineflayer)
        await sleep(2500)
        logsCount = getLogsCount(mineflayer)
        failedTreeColumns.clear()
        logger.log(`Collected logs. Total logs now: ${logsCount}.`)
      }
      catch (digError) {
        console.error('Failed to break the wood block:', digError)
        failedTreeColumns.add(treeCandidate.baseKey)
        failedTreeZones.push(treeCandidate.clusterCenter)
        continue
      }
    }

    logger.log(`Wood gathering complete! Total logs collected: ${logsCount}.`)
    return { ok: logsCount >= num || logsCount > startingLogsCount, collected: logsCount - startingLogsCount }
  }
  catch (error) {
    console.error('Failed to gather wood:', error)
    return { ok: false, collected: 0 }
  }
}

/**
 * Helper function to count the number of logs in the inventory.
 * @returns The total number of logs.
 */
export function getLogsCount(mineflayer: Mineflayer): number {
  return mineflayer.bot.inventory
    .items()
    .filter(item => item.name.includes('log'))
    .reduce((acc, item) => acc + item.count, 0)
}
