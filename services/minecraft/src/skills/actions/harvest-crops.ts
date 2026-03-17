import type { Mineflayer } from '../../libs/mineflayer'

import { sleep } from '@moeru/std'

import { useLogger } from '../../utils/logger'
import { goToPosition } from '../movement'
import { getNearestBlocks } from '../world'
import { breakBlockAt, pickupNearbyItems, tillAndSow } from './world-interactions'

const logger = useLogger()

const MATURE_CROP_AGE: Record<string, number> = {
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
}

const CROP_SEED_MAP: Record<string, string> = {
  wheat: 'wheat_seeds',
  carrots: 'carrot',
  potatoes: 'potato',
  beetroots: 'beetroot_seeds',
}

export async function harvestCrops(
  mineflayer: Mineflayer,
  maxDistance = 32,
  maxHarvest = 16,
): Promise<{ ok: boolean, collected: number, replanted: number }> {
  logger.log(`Harvesting crops within ${maxDistance} blocks...`)
  mineflayer.bot.chat('Harvesting nearby crops...')

  try {
    const cropNames = Object.keys(MATURE_CROP_AGE)
    const blocks = getNearestBlocks(mineflayer, cropNames, maxDistance, 64)

    const matureBlocks = blocks.filter((block) => {
      const props = (block as any).getProperties?.()
      const age = typeof props?.age === 'number' ? props.age : -1
      return age === MATURE_CROP_AGE[block.name]
    })

    if (matureBlocks.length === 0) {
      logger.log('No mature crops found nearby.')
      return { ok: false, collected: 0, replanted: 0 }
    }

    let collected = 0
    let replanted = 0

    for (const crop of matureBlocks.slice(0, maxHarvest)) {
      try {
        const pos = crop.position
        await goToPosition(mineflayer, pos.x, pos.y, pos.z, 4)
        await breakBlockAt(mineflayer, pos.x, pos.y, pos.z)
        await sleep(600)
        await pickupNearbyItems(mineflayer, 6)
        collected++

        const seedType = CROP_SEED_MAP[crop.name]
        if (seedType) {
          const hasSeeds = mineflayer.bot.inventory
            .items()
            .some(item => item.name === seedType)
          if (hasSeeds) {
            try {
              await tillAndSow(mineflayer, pos.x, pos.y - 1, pos.z, seedType)
              replanted++
            }
            catch {
              // replanting failed, continue
            }
          }
        }
      }
      catch {
        // failed to harvest this crop, continue to next
      }
    }

    logger.log(`Harvested ${collected} crops, replanted ${replanted}.`)
    return { ok: collected > 0, collected, replanted }
  }
  catch (error) {
    console.error('Failed to harvest crops:', error)
    return { ok: false, collected: 0, replanted: 0 }
  }
}
