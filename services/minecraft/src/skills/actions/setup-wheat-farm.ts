import type { Mineflayer } from '../../libs/mineflayer'

import { Vec3 } from 'vec3'

import { useLogger } from '../../utils/logger'
import { goToPosition } from '../movement'
import { breakBlockAt, placeBlock, tillAndSow } from './world-interactions'

const logger = useLogger()

const TILLABLE_BLOCKS = new Set(['grass_block', 'dirt', 'farmland'])

export async function setupWheatFarm(
  mineflayer: Mineflayer,
  centerX: number,
  centerY: number,
  centerZ: number,
): Promise<{ ok: boolean, tilesPlanted: number, waterPlaced: boolean }> {
  logger.log(`Setting up wheat farm at ${centerX}, ${centerY}, ${centerZ}...`)
  mineflayer.bot.chat('Setting up a wheat farm...')

  try {
    const hasHoe = mineflayer.bot.inventory.items().some(item => item.name.includes('hoe'))
    const wheatSeedCount = mineflayer.bot.inventory
      .items()
      .filter(item => item.name === 'wheat_seeds')
      .reduce((sum, item) => sum + item.count, 0)

    if (!hasHoe || wheatSeedCount === 0) {
      logger.log(`Cannot set up farm: hasHoe=${hasHoe}, wheatSeeds=${wheatSeedCount}`)
      return { ok: false, tilesPlanted: 0, waterPlaced: false }
    }

    await goToPosition(mineflayer, centerX, centerY, centerZ, 2)

    // Place water at center if we have a water bucket
    let waterPlaced = false
    const hasWaterBucket = mineflayer.bot.inventory.items().some(item => item.name === 'water_bucket')
    if (hasWaterBucket) {
      try {
        await breakBlockAt(mineflayer, centerX, centerY, centerZ)
        await placeBlock(mineflayer, 'water_bucket', centerX, centerY, centerZ)
        waterPlaced = true
      }
      catch {
        // water placement failed, continue without water
      }
    }

    // Till and sow 5x5 grid
    let tilesPlanted = 0
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        if (dx === 0 && dz === 0 && waterPlaced)
          continue

        const tx = centerX + dx
        const tz = centerZ + dz
        const ty = centerY

        const block = mineflayer.bot.blockAt(new Vec3(tx, ty, tz))
        if (!block)
          continue

        if (!TILLABLE_BLOCKS.has(block.name))
          continue

        const above = mineflayer.bot.blockAt(new Vec3(tx, ty + 1, tz))
        if (!above || above.name !== 'air')
          continue

        const seedsLeft = mineflayer.bot.inventory
          .items()
          .filter(item => item.name === 'wheat_seeds')
          .reduce((sum, item) => sum + item.count, 0)
        if (seedsLeft === 0)
          break

        try {
          await tillAndSow(mineflayer, tx, ty, tz, 'wheat_seeds')
          tilesPlanted++
        }
        catch {
          // failed to till/sow this tile, continue
        }
      }
    }

    logger.log(`Set up wheat farm: ${tilesPlanted} tiles planted, water: ${waterPlaced}.`)
    return { ok: tilesPlanted > 0, tilesPlanted, waterPlaced }
  }
  catch (error) {
    console.error('Failed to set up wheat farm:', error)
    return { ok: false, tilesPlanted: 0, waterPlaced: false }
  }
}
