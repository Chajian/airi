import type { Mineflayer } from '../../libs/mineflayer'

import { sleep } from '@moeru/std'

import { useLogger } from '../../utils/logger'
import { attackEntity } from '../combat'
import { getNearbyEntities } from '../world'
import { pickupNearbyItems } from './world-interactions'

const logger = useLogger()

const HUNTABLE_ANIMALS = ['cow', 'pig', 'sheep', 'chicken', 'rabbit']
const ALL_FOOD_ITEMS = [
  'bread', 'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken',
  'cooked_rabbit', 'baked_potato', 'apple', 'carrot', 'potato',
  'beef', 'porkchop', 'mutton', 'chicken', 'rabbit',
]

function getFoodCount(mineflayer: Mineflayer): number {
  return mineflayer.bot.inventory
    .items()
    .filter(item => ALL_FOOD_ITEMS.includes(item.name))
    .reduce((sum, item) => sum + item.count, 0)
}

export async function huntAnimals(
  mineflayer: Mineflayer,
  targetCount: number,
  maxDistance = 32,
): Promise<{ ok: boolean, collected: number, animalsKilled: number }> {
  logger.log(`Hunting animals... I need to collect ${targetCount} food.`)
  mineflayer.bot.chat(`Hunting animals... I need to collect ${targetCount} food.`)

  try {
    const startingFoodCount = getFoodCount(mineflayer)
    let collected = 0
    let animalsKilled = 0

    while (collected < targetCount) {
      const entities = getNearbyEntities(mineflayer, maxDistance)
      const animals = entities.filter(e => e.name != null && HUNTABLE_ANIMALS.includes(e.name))

      if (animals.length === 0) {
        logger.log(`No huntable animals found nearby. Hunted ${animalsKilled} animals so far.`)
        return { ok: collected > 0, collected, animalsKilled }
      }

      const batch = animals.slice(0, Math.min(animals.length, 5))

      for (const animal of batch) {
        try {
          await attackEntity(mineflayer, animal, true)
          animalsKilled++
          await sleep(300)

          collected = getFoodCount(mineflayer) - startingFoodCount
          if (collected >= targetCount)
            break
        }
        catch {
          // Skip this animal and continue
        }
      }

      await pickupNearbyItems(mineflayer, 8)
      collected = getFoodCount(mineflayer) - startingFoodCount
    }

    logger.log(`Hunted ${animalsKilled} animals, collected ${collected} food.`)
    return { ok: collected > 0, collected, animalsKilled }
  }
  catch (error) {
    console.error('Failed to hunt animals:', error)
    return { ok: false, collected: 0, animalsKilled: 0 }
  }
}
