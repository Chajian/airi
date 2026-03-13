import type { Block } from 'prismarine-block'
import type { Item } from 'prismarine-item'
import type { Recipe } from 'prismarine-recipe'

import type { Mineflayer } from '../libs/mineflayer'

import { ActionError } from '../utils/errors'
import { useLogger } from '../utils/logger'
import { McData } from '../utils/mcdata'
import { planRecipe } from '../utils/recipe-planner'
import { ensureCraftingTable } from './actions/ensure'
import { collectBlock, placeBlock } from './blocks'
import { goToNearestBlock, goToPosition, moveAway } from './movement'
import { getInventoryCounts, getNearestBlock, getNearestFreeSpace } from './world'

const logger = useLogger()

export async function craftRecipe(
  mineflayer: Mineflayer,
  incomingItemName: string,
  num = 1,
): Promise<boolean> {
  let itemName = incomingItemName.replaceAll(' ', '_').toLowerCase()

  if (itemName.endsWith('plank'))
    itemName += 's' // Correct common mistakes

  const mcData = McData.fromBot(mineflayer.bot)
  const itemId = mcData.getItemId(itemName)
  if (!itemId) {
    throw new ActionError('UNKNOWN', `Invalid item name: ${itemName}`)
  }

  // Helper function to attempt crafting
  async function attemptCraft(
    recipes: Recipe[] | null,
    craftingTable: Block | null = null,
  ): Promise<boolean> {
    if (recipes && recipes.length > 0) {
      const recipe = recipes[0]
      try {
        await mineflayer.bot.craft(recipe, num, craftingTable ?? undefined)
        logger.log(
          `Successfully crafted ${num} ${itemName}${craftingTable ? ' using crafting table' : ''
          }.`,
        )
        return true
      }
      catch (err) {
        throw new ActionError('CRAFTING_FAILED', `Failed to craft ${itemName}`, { error: err })
      }
    }
    return false
  }

  // Helper function to move to a crafting table and attempt crafting with retry logic
  async function moveToAndCraft(craftingTable: Block): Promise<boolean> {
    logger.log(`Crafting table found, moving to it.`)
    const maxRetries = 2
    let attempts = 0
    let success = false

    while (attempts < maxRetries && !success) {
      try {
        const navResult = await goToPosition(
          mineflayer,
          craftingTable.position.x,
          craftingTable.position.y,
          craftingTable.position.z,
          1,
        )
        if (!navResult.ok) {
          throw new ActionError('NAVIGATION_FAILED', `Could not reach crafting table: ${navResult.reason}`, {
            target: craftingTable.position,
            reason: navResult.reason,
            message: navResult.message,
          })
        }
        const recipes = mineflayer.bot.recipesFor(itemId, null, 1, craftingTable)
        if (!recipes || recipes.length === 0) {
          // If we have a crafting table but still no recipes, we are missing materials
          return false // Let the caller decide or fall through
        }
        success = await attemptCraft(recipes, craftingTable)
      }
      catch (err) {
        logger.log(
          `Attempt ${attempts + 1} to move to crafting table failed: ${(err as Error).message
          }`,
        )
        if (err instanceof ActionError)
          throw err
      }
      attempts++
    }

    if (!success) {
      throw new ActionError('NAVIGATION_FAILED', 'Could not reach crafting table')
    }

    return success
  }

  // Helper function to find and use or place a crafting table
  async function findAndUseCraftingTable(
    craftingTableRange: number,
  ): Promise<boolean> {
    let craftingTable = getNearestBlock(mineflayer, 'crafting_table', craftingTableRange)
    if (craftingTable) {
      try {
        return await moveToAndCraft(craftingTable)
      }
      catch (error) {
        if (!(error instanceof ActionError) || error.code !== 'NAVIGATION_FAILED')
          throw error

        logger.log('Existing crafting table is unreachable. Falling back to placing a local crafting table.')
      }
    }

    logger.log(`No crafting table nearby, attempting to place one.`)
    // valid: ensureCraftingTable now throws ActionError if it fails
    await ensureCraftingTable(mineflayer)

    const pos = getNearestFreeSpace(mineflayer, 1, 10)
    if (pos) {
      await moveAway(mineflayer, 4)
      logger.log(
        `Placing crafting table at position (${pos.x}, ${pos.y}, ${pos.z}).`,
      )
      await placeBlock(mineflayer, 'crafting_table', pos.x, pos.y, pos.z)
      craftingTable = getNearestBlock(mineflayer, 'crafting_table', craftingTableRange)
      if (craftingTable) {
        return await moveToAndCraft(craftingTable)
      }
    }
    else {
      throw new ActionError('CRAFTING_FAILED', 'No suitable position found to place the crafting table')
    }

    return false
  }

  // Step 1: Try to craft without a crafting table
  logger.log(`Step 1: Try to craft without a crafting table`)
  const recipes = mineflayer.bot.recipesFor(itemId, null, 1, null)
  if (recipes && recipes.length > 0) {
    // We have recipes without table
    if (await attemptCraft(recipes)) {
      return true
    }
  }

  // RECURSION GUARD + AUTO-CRAFT INTERMEDIATE MATERIALS:
  // If we failed to craft basic items (planks, sticks) without a table,
  // check if we can craft from raw materials using the recipe planner.
  if (itemName.includes('planks') || itemName === 'stick' || itemName === 'crafting_table') {
    logger.log(`Recursion Guard: Checking if we can craft ${itemName} from raw materials`)

    // Use the recipe planner to see if we can craft this item
    const plan = planRecipe(mineflayer.bot, itemName, num)

    if (plan.status === 'unknown_item') {
      throw new ActionError('UNKNOWN', `Unknown item: ${itemName}`)
    }

    // If we can craft now (have all materials including intermediates), do it
    if (plan.canCraftNow && plan.steps.length > 0) {
      logger.log(`Recipe planner found craftable path with ${plan.steps.length} steps`)

      // Craft all intermediate steps first (in reverse order = base materials first)
      for (const step of [...plan.steps].reverse()) {
        if (step.action === 'craft') {
          logger.log(`Auto-crafting intermediate: ${step.amount}x ${step.item}`)
          // Use direct bot.craft for intermediates to avoid infinite recursion
          const stepItemId = mcData.getItemId(step.item)
          if (!stepItemId) {
            throw new ActionError('UNKNOWN', `Unknown intermediate item: ${step.item}`)
          }
          const stepRecipes = mineflayer.bot.recipesFor(stepItemId, null, 1, null)
          if (stepRecipes && stepRecipes.length > 0) {
            const outputPerCraft = stepRecipes[0].result?.count ?? 1
            const craftCount = Math.ceil(step.amount / outputPerCraft)
            await mineflayer.bot.craft(stepRecipes[0], craftCount)
            logger.log(`Successfully crafted ${craftCount}x ${step.item}`)
          }
        }
      }

      return true
    }

    // Can't craft - provide helpful error message
    if (Object.keys(plan.missing).length > 0) {
      const missingList = Object.entries(plan.missing)
        .map(([item, count]) => `${count}x ${item}`)
        .join(', ')
      throw new ActionError('RESOURCE_MISSING', `Cannot craft ${itemName} - missing: ${missingList}`, {
        item: itemName,
        missing: plan.missing,
      })
    }

    throw new ActionError('RESOURCE_MISSING', `Cannot craft ${itemName} - missing ingredients`, { item: itemName })
  }

  // Step 2: Find and use a crafting table
  // This will throw if it fails hard
  logger.log(`Step 2: Find and use a crafting table`)
  const craftingTableRange = 32
  if (await findAndUseCraftingTable(craftingTableRange)) {
    return true
  }

  // If we got here, maybe we didn't have recipes even with a table?
  // Let's verify if resources are missing
  // We can check recipes again assuming table is available (which we tried to ensure)
  // Simple fallback:
  throw new ActionError('RESOURCE_MISSING', `Cannot craft ${itemName}, possibly missing resources`, { item: itemName })
}

export async function smeltItem(mineflayer: Mineflayer, itemName: string, num = 1): Promise<boolean> {
  const smeltableInputs = [
    // Foods (raw → cooked)
    'beef',
    'chicken',
    'cod',
    'mutton',
    'porkchop',
    'rabbit',
    'salmon',
    'tropical_fish',
    // Logs → charcoal
    'oak_log',
    'birch_log',
    'spruce_log',
    'jungle_log',
    'acacia_log',
    'dark_oak_log',
    'mangrove_log',
    'cherry_log',
    // Other common smeltable inputs
    'sand',
    'red_sand',
    'cobblestone',
    'clay_ball',
    'kelp',
    'cactus',
    'stone',
    'netherrack',
    'ancient_debris',
    'wet_sponge',
    'potato',
  ]
  if (!itemName.includes('raw') && !smeltableInputs.includes(itemName)) {
    throw new ActionError('CRAFTING_FAILED', `Cannot smelt ${itemName}, must be a raw ore, food, log, or other known smeltable input`)
  }

  let placedFurnace = false
  const hasInventoryFurnace = () => getInventoryCounts(mineflayer).furnace > 0
  const placeLocalFurnace = async (): Promise<Block | null> => {
    if (!hasInventoryFurnace())
      return null

    const pos = getNearestFreeSpace(mineflayer, 1, 32)
    if (!pos)
      throw new ActionError('CRAFTING_FAILED', 'No suitable position found to place the furnace')

    await placeBlock(mineflayer, 'furnace', pos.x, pos.y, pos.z)
    placedFurnace = true
    return getNearestBlock(mineflayer, 'furnace', 8)
  }

  let furnaceBlock = getNearestBlock(mineflayer, 'furnace', 6)
  if (!furnaceBlock && hasInventoryFurnace())
    furnaceBlock = await placeLocalFurnace()
  if (!furnaceBlock)
    furnaceBlock = getNearestBlock(mineflayer, 'furnace', 32)
  if (!furnaceBlock) {
    throw new ActionError('RESOURCE_MISSING', 'There is no furnace nearby and I have no furnace to place')
  }

  if (mineflayer.bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
    try {
      await goToNearestBlock(mineflayer, 'furnace', 4, 32)
    }
    catch (error) {
      if (!hasInventoryFurnace())
        throw error

      logger.log('Existing furnace is unreachable. Falling back to placing a local furnace.')
      furnaceBlock = await placeLocalFurnace()
      if (!furnaceBlock)
        throw error
      await goToNearestBlock(mineflayer, 'furnace', 4, 8)
    }
  }
  await mineflayer.bot.lookAt(furnaceBlock.position)

  logger.log('smelting...')
  const furnace = await mineflayer.bot.openFurnace(furnaceBlock)
  // Check if the furnace is already smelting something
  const inputItem = furnace.inputItem()
  const mcData = McData.fromBot(mineflayer.bot)
  if (
    inputItem
    && inputItem.type !== mcData.getItemId(itemName)
    && inputItem.count > 0
  ) {
    if (placedFurnace)
      await collectBlock(mineflayer, 'furnace', 1)
    throw new ActionError('CRAFTING_FAILED', `The furnace is currently smelting ${mcData.getItemName(inputItem.type)}`)
  }

  // Check if the bot has enough items to smelt
  const invCounts = getInventoryCounts(mineflayer)
  if (!invCounts[itemName] || invCounts[itemName] < num) {
    if (placedFurnace)
      await collectBlock(mineflayer, 'furnace', 1)
    throw new ActionError('RESOURCE_MISSING', `I do not have enough ${itemName} to smelt`, { required: num })
  }

  // Fuel the furnace
  if (!furnace.fuelItem()) {
    const fuelInventory = mineflayer.bot.inventory.items()
    const fuelPriorities = [
      { names: ['coal', 'charcoal'], smeltCount: 8 },
      {
        names: ['oak_planks', 'birch_planks', 'spruce_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'mangrove_planks', 'cherry_planks'],
        smeltCount: 1.5,
      },
      {
        names: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'],
        smeltCount: 1.5,
      },
      { names: ['stick'], smeltCount: 0.5 },
    ] as const

    const availableFuel = fuelPriorities
      .flatMap((group) => {
        const nameSet = new Set<string>(group.names)
        return fuelInventory
          .filter(item => nameSet.has(item.name))
          .map((item) => {
            const reservedForInput = item.name === itemName ? num : 0
            const usableCount = Math.max(0, item.count - reservedForInput)
            return {
              item,
              usableCount,
              putFuel: Math.max(1, Math.ceil(num / group.smeltCount)),
            }
          })
      })
      .find(candidate => candidate.usableCount >= candidate.putFuel)

    if (!availableFuel) {
      if (placedFurnace)
        await collectBlock(mineflayer, 'furnace', 1)
      throw new ActionError('RESOURCE_MISSING', `I do not have enough smelting fuel to smelt`, { required: num })
    }

    await furnace.putFuel(availableFuel.item.type, null, availableFuel.putFuel)
  }

  // Put the items in the furnace
  const itemId = mcData.getItemId(itemName)
  if (!itemId) {
    if (placedFurnace)
      await collectBlock(mineflayer, 'furnace', 1)
    throw new ActionError('UNKNOWN', `Invalid item name: ${itemName}`)
  }
  await furnace.putInput(itemId, null, num)

  // Wait for the items to smelt
  let total = 0
  let collectedLast = true
  let smeltedItem: Item | null = null
  let timedOut = false
  await new Promise(resolve => setTimeout(resolve, 200))
  // Wait limit 30s per item?
  const maxWait = num * 12000 // approx 10s per item + buffer
  let waited = 0

  while (total < num) {
    await new Promise(resolve => setTimeout(resolve, 5000))
    waited += 5000

    // Safety break
    if (waited > maxWait) {
      timedOut = true
      logger.log(`Smelt timed out after ${waited}ms waiting for ${num} items (got ${total} so far)`)
      break
    }

    logger.log('checking...')
    let collected = false
    if (furnace.outputItem()) {
      smeltedItem = await furnace.takeOutput()
      if (smeltedItem) {
        total += smeltedItem.count
        collected = true
      }
    }
    if (!collected && !collectedLast) {
      // If we didn't collect anything twice in a row, maybe it stopped?
      // Check input
      if (!furnace.inputItem() && !furnace.outputItem()) {
        break // empty?
      }
    }
    collectedLast = collected
  }
  await mineflayer.bot.closeWindow(furnace)

  if (placedFurnace) {
    await collectBlock(mineflayer, 'furnace', 1)
  }

  if (total < num) {
    const timeoutSuffix = timedOut ? ` (timed out after ${waited}ms)` : ''
    throw new ActionError('CRAFTING_FAILED', `Failed to smelt all items, only got ${total}/${num}${timeoutSuffix}`)
  }

  logger.log(
    `Successfully smelted ${itemName}, got ${total} ${mcData.getItemName(
      smeltedItem?.type || 0,
    )}.`,
  )
  return true
}

export async function clearNearestFurnace(mineflayer: Mineflayer): Promise<boolean> {
  const furnaceBlock = getNearestBlock(mineflayer, 'furnace', 6)
  if (!furnaceBlock) {
    throw new ActionError('NAVIGATION_FAILED', 'No furnace nearby to clear')
  }

  logger.log('clearing furnace...')
  const furnace = await mineflayer.bot.openFurnace(furnaceBlock)
  logger.log('opened furnace...')
  // Take the items out of the furnace
  if (furnace.outputItem())
    await furnace.takeOutput()
  if (furnace.inputItem())
    await furnace.takeInput()
  if (furnace.fuelItem())
    await furnace.takeFuel()

  await mineflayer.bot.closeWindow(furnace)
  return true
}
