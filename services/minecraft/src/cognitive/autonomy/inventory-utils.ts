import type { Mineflayer } from '../../libs/mineflayer/core'

export interface InventorySnapshot {
  logs: number
  planks: number
  sticks: number
  craftingTables: number
  cobblestone: number
  furnaces: number
  rawIron: number
  ironIngots: number
  coal: number
  foodItems: number
  cookedFoodItems: number
  rawMeatItems: number
  wheatSeeds: number
  hoes: number
  hasFurnaceSupport: boolean
  hasWaterBucket: boolean
  breadCraftableCount: number
  diamonds: number
  obsidian: number
  blazeRods: number
  blazePowder: number
  enderPearls: number
  eyesOfEnder: number
  shields: number
  buckets: number
  waterBuckets: number
  flint: number
  flintAndSteel: number
  beds: number
  bows: number
  arrows: number
  ironArmorPieces: number
  diamondArmorPieces: number
  hasWoodenPickaxe: boolean
  hasStonePickaxe: boolean
  hasIronPickaxe: boolean
  hasDiamondPickaxe: boolean
}

const LOG_ITEMS = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log']
const PLANK_ITEMS = ['oak_planks', 'birch_planks', 'spruce_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'mangrove_planks', 'cherry_planks']
const FOOD_ITEMS = [
  'bread',
  'cooked_beef',
  'cooked_porkchop',
  'cooked_mutton',
  'cooked_chicken',
  'cooked_rabbit',
  'baked_potato',
  'apple',
  'carrot',
  'potato',
  'beef',
  'porkchop',
  'mutton',
  'chicken',
  'rabbit',
]
const COOKED_FOOD_ITEMS = [
  'bread',
  'cooked_beef',
  'cooked_porkchop',
  'cooked_mutton',
  'cooked_chicken',
  'cooked_rabbit',
  'baked_potato',
]
const RAW_MEAT_ITEMS = ['beef', 'porkchop', 'mutton', 'chicken', 'rabbit']
const BED_MATCHER = (name: string) => name.includes('bed')
const HOE_MATCHER = (name: string) => name.includes('hoe')
const IRON_ARMOR_ITEMS = ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots']
const DIAMOND_ARMOR_ITEMS = ['diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'diamond_boots']

type InventoryItem = { name: string, count: number }

/**
 * Normalize the runtime inventory into a stable item list so higher-level
 * autonomy modules do not each need to guard disconnected or partial bot state.
 */
export function getInventoryItems(bot: Mineflayer['bot'] | undefined): InventoryItem[] {
  if (!bot?.inventory || typeof bot.inventory.items !== 'function')
    return []

  return bot.inventory.items()
}

/**
 * Count inventory items by exact names. This keeps mission logic deterministic
 * and avoids scattering ad-hoc item aggregation rules across autonomy code.
 */
export function countItems(bot: Mineflayer['bot'] | undefined, names: string[]): number {
  const set = new Set(names)
  return getInventoryItems(bot)
    .filter(item => set.has(item.name))
    .reduce((sum, item) => sum + item.count, 0)
}

/**
 * Count inventory items by predicate for item groups that are broader than
 * a fixed item list, such as beds or future block-family categories.
 */
export function countItemsWhere(bot: Mineflayer['bot'] | undefined, predicate: (name: string) => boolean): number {
  return getInventoryItems(bot)
    .filter(item => predicate(item.name))
    .reduce((sum, item) => sum + item.count, 0)
}

export function hasItem(bot: Mineflayer['bot'] | undefined, names: string[]): boolean {
  return countItems(bot, names) > 0
}

/**
 * Build the shared inventory snapshot used by mission, progression, and
 * expedition logic so all higher-level decisions read the same resource state.
 */
export function createInventorySnapshot(bot: Mineflayer['bot'] | undefined): InventorySnapshot {
  return {
    logs: countItems(bot, LOG_ITEMS),
    planks: countItems(bot, PLANK_ITEMS),
    sticks: countItems(bot, ['stick']),
    craftingTables: countItems(bot, ['crafting_table']),
    cobblestone: countItems(bot, ['cobblestone', 'cobbled_deepslate']),
    furnaces: countItems(bot, ['furnace']),
    rawIron: countItems(bot, ['raw_iron']),
    ironIngots: countItems(bot, ['iron_ingot']),
    coal: countItems(bot, ['coal', 'charcoal']),
    foodItems: countItems(bot, FOOD_ITEMS),
    cookedFoodItems: countItems(bot, COOKED_FOOD_ITEMS),
    rawMeatItems: countItems(bot, RAW_MEAT_ITEMS),
    wheatSeeds: countItems(bot, ['wheat_seeds']),
    hoes: countItemsWhere(bot, HOE_MATCHER),
    hasFurnaceSupport: countItems(bot, ['furnace']) > 0,
    hasWaterBucket: countItems(bot, ['water_bucket']) > 0,
    breadCraftableCount: Math.floor(countItems(bot, ['wheat']) / 3),
    diamonds: countItems(bot, ['diamond']),
    obsidian: countItems(bot, ['obsidian']),
    blazeRods: countItems(bot, ['blaze_rod']),
    blazePowder: countItems(bot, ['blaze_powder']),
    enderPearls: countItems(bot, ['ender_pearl']),
    eyesOfEnder: countItems(bot, ['ender_eye']),
    shields: countItems(bot, ['shield']),
    buckets: countItems(bot, ['bucket']),
    waterBuckets: countItems(bot, ['water_bucket']),
    flint: countItems(bot, ['flint']),
    flintAndSteel: countItems(bot, ['flint_and_steel']),
    beds: countItemsWhere(bot, BED_MATCHER),
    bows: countItems(bot, ['bow']),
    arrows: countItems(bot, ['arrow']),
    ironArmorPieces: countItems(bot, IRON_ARMOR_ITEMS),
    diamondArmorPieces: countItems(bot, DIAMOND_ARMOR_ITEMS),
    hasWoodenPickaxe: hasItem(bot, ['wooden_pickaxe']),
    hasStonePickaxe: hasItem(bot, ['stone_pickaxe']),
    hasIronPickaxe: hasItem(bot, ['iron_pickaxe']),
    hasDiamondPickaxe: hasItem(bot, ['diamond_pickaxe']),
  }
}
