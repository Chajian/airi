import type { Block } from 'prismarine-block'

import type { Mineflayer } from '../../libs/mineflayer'

import pathfinder from 'mineflayer-pathfinder'

import { ActionError } from '../../utils/errors'
import { useLogger } from '../../utils/logger'
import { McData } from '../../utils/mcdata'
import { breakBlockAt } from '../blocks'
import { patchedGoto } from '../patched-goto'
import { getNearestBlocks } from '../world'
import { expandBlockAliases } from './block-type-normalizer'
import { ensurePickaxe } from './ensure'
import { pickupNearbyItems } from './world-interactions'

const logger = useLogger()
const MAX_TARGET_FAILURES = 2
const MAX_NAVIGATION_FAILURES = 8
const MAX_COLLECTION_TIME_MS = 45_000
const MAX_OUTER_PASSES = 12

function isMessagable(err: unknown): err is { message: string } {
  return (err instanceof Error || (typeof err === 'object' && !!err && 'message' in err && typeof err.message === 'string'))
}

function isRetryableNavigationFailure(reason: string): boolean {
  return reason === 'noPath'
    || reason === 'timeout'
    || reason === 'stagnation'
    || reason === 'interrupted'
}

function blockKey(block: Block): string {
  return `${block.position.x},${block.position.y},${block.position.z}`
}

function resolveCollectibleBlockTypes(mineflayer: Mineflayer, blockType: string): string[] {
  const normalizedBlockType = blockType.trim().toLowerCase()
  const blockTypes = new Set(expandBlockAliases(normalizedBlockType))
  const mcData = McData.fromBot(mineflayer.bot)

  if (
    [
      'coal',
      'diamond',
      'emerald',
      'iron',
      'gold',
      'lapis_lazuli',
      'redstone',
      'copper',
    ].includes(normalizedBlockType)
  ) {
    blockTypes.add(`${normalizedBlockType}_ore`)
    blockTypes.add(`deepslate_${normalizedBlockType}_ore`)
  }
  if (normalizedBlockType.endsWith('ore'))
    blockTypes.add(`deepslate_${normalizedBlockType}`)
  if (normalizedBlockType === 'dirt')
    blockTypes.add('grass_block')

  return [...blockTypes].filter(name => mcData.getBlockId(name) !== 0)
}

export async function collectBlock(
  mineflayer: Mineflayer,
  blockType: string,
  num = 1,
  range = 24,
): Promise<number> {
  if (num < 1) {
    logger.log(`Invalid number of blocks to collect: ${num}.`)
    return 0
  }

  const blockTypes = resolveCollectibleBlockTypes(mineflayer, blockType)
  const startedAt = Date.now()
  const failedTargets = new Map<string, number>()
  let navigationFailures = 0
  let outerPasses = 0
  let collected = 0

  while (
    collected < num
    && navigationFailures < MAX_NAVIGATION_FAILURES
    && Date.now() - startedAt < MAX_COLLECTION_TIME_MS
    && outerPasses < MAX_OUTER_PASSES
  ) {
    outerPasses += 1
    const blocks = getNearestBlocks(mineflayer, blockTypes, range)
      .filter(block => (failedTargets.get(blockKey(block)) ?? 0) < MAX_TARGET_FAILURES)

    if (blocks.length === 0) {
      if (collected === 0)
        logger.log(`No ${blockType} nearby to collect.`)
      else logger.log(`No more ${blockType} nearby to collect.`)
      break
    }

    const block = blocks[0]

    try {
      if (mineflayer.bot.game.gameMode !== 'creative') {
        await mineflayer.bot.tool.equipForBlock(block)
        let itemId = mineflayer.bot.heldItem ? mineflayer.bot.heldItem.type : null
        if (!block.canHarvest(itemId)) {
          logger.log(`Don't have right tools to harvest ${block.name}.`)
          if (block.name.includes('ore') || block.name.includes('stone')) {
            await ensurePickaxe(mineflayer)
            await mineflayer.bot.tool.equipForBlock(block)
            itemId = mineflayer.bot.heldItem ? mineflayer.bot.heldItem.type : null
          }
          if (!block.canHarvest(itemId)) {
            throw new ActionError(
              'RESOURCE_MISSING',
              `Don't have right tools to harvest ${block.name}`,
              { blockType: block.name },
            )
          }
        }
      }

      const veinBlockLimit = block.name.endsWith('_log')
        ? Math.max(4, Math.min(12, num * 3))
        : 100
      const veinBlocks = findVeinBlocks(mineflayer, block, veinBlockLimit, range, 1)
        .filter(veinBlock => (failedTargets.get(blockKey(veinBlock)) ?? 0) < MAX_TARGET_FAILURES)

      for (const veinBlock of veinBlocks) {
        if (collected >= num)
          break
        if (navigationFailures >= MAX_NAVIGATION_FAILURES || Date.now() - startedAt >= MAX_COLLECTION_TIME_MS)
          break

        const goal = new pathfinder.goals.GoalGetToBlock(
          veinBlock.position.x,
          veinBlock.position.y,
          veinBlock.position.z,
        )
        const navResult = await patchedGoto(mineflayer.bot, goal)
        if (!navResult.ok) {
          logger.log(`Failed to reach ${blockType} block: ${navResult.reason} - ${navResult.message}`)
          if (isRetryableNavigationFailure(navResult.reason)) {
            navigationFailures += 1
            const key = blockKey(veinBlock)
            failedTargets.set(key, (failedTargets.get(key) ?? 0) + 1)
          }
          continue
        }

        await mineAndCollect(mineflayer, veinBlock)
        failedTargets.delete(blockKey(veinBlock))
        collected++

        if (mineflayer.bot.inventory.emptySlotCount() === 0) {
          logger.log('Inventory is full, cannot collect more items.')
          break
        }
      }
    }
    catch (err) {
      logger.log(`Failed to collect ${blockType}: ${err}.`)
      if (isMessagable(err) && err.message.includes('Digging aborted')) {
        break
      }

      if (err instanceof ActionError && (err.code === 'CRAFTING_FAILED' || err.code === 'RESOURCE_MISSING')) {
        throw err
      }

      continue
    }
  }

  if (navigationFailures >= MAX_NAVIGATION_FAILURES)
    logger.log(`Stopping ${blockType} collection after repeated navigation failures (${navigationFailures}).`)
  if (Date.now() - startedAt >= MAX_COLLECTION_TIME_MS)
    logger.log(`Stopping ${blockType} collection after ${MAX_COLLECTION_TIME_MS}ms budget.`)

  logger.log(`Collected ${collected} ${blockType}(s).`)
  return collected
}

async function mineAndCollect(mineflayer: Mineflayer, block: Block): Promise<void> {
  await breakBlockAt(mineflayer, block.position.x, block.position.y, block.position.z)
  await pickupNearbyItems(mineflayer, 5)
}

function findVeinBlocks(
  mineflayer: Mineflayer,
  startBlock: Block,
  maxBlocks = 100,
  maxDistance = 16,
  floodRadius = 1,
): Block[] {
  const veinBlocks: Block[] = []
  const visited = new Set<string>()
  const queue: Block[] = [startBlock]

  while (queue.length > 0 && veinBlocks.length < maxBlocks) {
    const block = queue.shift()
    if (!block)
      continue
    const key = block.position.toString()

    if (visited.has(key))
      continue
    visited.add(key)

    if (block.name !== startBlock.name)
      continue
    if (block.position.distanceTo(startBlock.position) > maxDistance)
      continue

    veinBlocks.push(block)

    for (let dx = -floodRadius; dx <= floodRadius; dx++) {
      for (let dy = -floodRadius; dy <= floodRadius; dy++) {
        for (let dz = -floodRadius; dz <= floodRadius; dz++) {
          if (dx === 0 && dy === 0 && dz === 0)
            continue
          const neighborPos = block.position.offset(dx, dy, dz)
          const neighborBlock = mineflayer.bot.blockAt(neighborPos)
          if (neighborBlock && !visited.has(neighborPos.toString())) {
            queue.push(neighborBlock)
          }
        }
      }
    }
  }

  return veinBlocks
}
