import type { Mineflayer } from '../../libs/mineflayer'
import type { Block } from 'prismarine-block'

import { sleep } from '@moeru/std'

import { useLogger } from '../../utils/logger'
import { breakBlockAt } from '../blocks'
import { goToPosition, moveAway } from '../movement'
import { getNearestBlocks } from '../world'
import { pickupNearbyItems } from './world-interactions'

const logger = useLogger()
const LOG_BLOCK_NAMES = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log']

function getTreeBaseCandidates(mineflayer: Mineflayer, maxDistance: number): Block[] {
  const logs = getNearestBlocks(mineflayer, LOG_BLOCK_NAMES, maxDistance, 256)
  const baseByColumn = new Map<string, Block>()

  for (const log of logs) {
    const key = `${log.position.x},${log.position.z}`
    const current = baseByColumn.get(key)
    if (!current || log.position.y < current.position.y)
      baseByColumn.set(key, log)
  }

  return [...baseByColumn.values()].sort((a, b) => {
    const aHorizontal = Math.hypot(
      a.position.x - mineflayer.bot.entity.position.x,
      a.position.z - mineflayer.bot.entity.position.z,
    )
    const bHorizontal = Math.hypot(
      b.position.x - mineflayer.bot.entity.position.x,
      b.position.z - mineflayer.bot.entity.position.z,
    )
    if (aHorizontal !== bHorizontal)
      return aHorizontal - bHorizontal
    return a.position.y - b.position.y
  })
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
): Promise<boolean> {
  logger.log(`Gathering wood... I need to collect ${num} logs.`)
  mineflayer.bot.chat(`Gathering wood... I need to collect ${num} logs.`)

  try {
    let logsCount = getLogsCount(mineflayer)
    logger.log(`I currently have ${logsCount} logs.`)

    while (logsCount < num) {
      logsCount = getLogsCount(mineflayer)
      if (logsCount >= num)
        break

      // Gather 1 extra log to account for any failures
      logger.log(`Looking for wood blocks nearby...`, logsCount, num)

      const woodBlock = getTreeBaseCandidates(mineflayer, maxDistance)[0] ?? null

      if (!woodBlock) {
        logger.log('No wood blocks found nearby.')
        await moveAway(mineflayer, 50)
        continue
      }

      const destinationReached = await goToPosition(
        mineflayer,
        woodBlock.position.x,
        woodBlock.position.y,
        woodBlock.position.z,
        2,
      )

      if (!destinationReached) {
        logger.log('Unable to reach the wood block.')
        continue // Try finding another wood block
      }

      const aTree = sortLogsBottomUp(await getNearestBlocks(mineflayer, woodBlock.name, 4, 16))
      if (aTree.length === 0) {
        logger.log('No wood blocks found nearby.')
        await moveAway(mineflayer, 15)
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
        logger.log(`Collected logs. Total logs now: ${logsCount}.`)
      }
      catch (digError) {
        console.error('Failed to break the wood block:', digError)
        continue // Attempt to find and break another wood block
      }
    }

    logger.log(`Wood gathering complete! Total logs collected: ${logsCount}.`)
    return true
  }
  catch (error) {
    console.error('Failed to gather wood:', error)
    return false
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
