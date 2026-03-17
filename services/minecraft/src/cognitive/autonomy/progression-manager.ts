import type { Mineflayer } from '../../libs/mineflayer/core'

import type { InventorySnapshot } from './inventory-utils'

function toRoundedPos(position: { x: number, y: number, z: number } | undefined | null): null | { x: number, y: number, z: number } {
  if (!position)
    return null

  return {
    x: Math.floor(position.x),
    y: Math.floor(position.y),
    z: Math.floor(position.z),
  }
}

function detectNearbyBlocks(runtimeBot: Mineflayer['bot'] | undefined, matcher: (name: string) => boolean, maxDistance: number, count: number): number {
  if (!runtimeBot?.findBlocks || !runtimeBot.blockAt)
    return 0

  try {
    const positions = runtimeBot.findBlocks({
      matching: (block: { name: string }) => matcher(block.name),
      maxDistance,
      count,
    })
    return Array.isArray(positions) ? positions.length : 0
  }
  catch {
    return 0
  }
}

export interface ProgressionState {
  dimension: 'overworld' | 'the_end' | 'the_nether' | 'unknown'
  nearbyPortalBlocks: number
  nearbyFortressBlocks: number
  nearbyEndPortalFrames: number
  nearbyActivatedEndPortalBlocks: number
  hasMidgameGear: boolean
  hasDiamondUpgrade: boolean
  hasNetherEntryCapability: boolean
  hasBlazeMaterials: boolean
  hasEyeMaterials: boolean
  currentPos: null | { x: number, y: number, z: number }
}

/**
 * Assess the deterministic progression ceiling from local world state plus
 * inventory so mission selection can move beyond early-game iron bootstrap.
 */
export function assessProgression(bot: Mineflayer, inventory: InventorySnapshot): ProgressionState {
  const runtimeBot = bot?.bot
  const rawDimension = runtimeBot?.game?.dimension
  const dimensionName = typeof rawDimension === 'string' ? rawDimension : String(rawDimension ?? '')
  const dimension = dimensionName === 'minecraft:the_nether' || dimensionName === 'the_nether'
    ? 'the_nether'
    : dimensionName === 'minecraft:the_end' || dimensionName === 'the_end'
      ? 'the_end'
      : dimensionName === 'minecraft:overworld' || dimensionName === 'overworld' || dimensionName === ''
        ? 'overworld'
        : 'unknown'
  const nearbyPortalBlocks = detectNearbyBlocks(runtimeBot, name => name === 'nether_portal', 24, 24)
  const nearbyFortressBlocks = detectNearbyBlocks(
    runtimeBot,
    name => name === 'nether_bricks' || name === 'nether_brick_fence' || name === 'nether_brick_stairs',
    48,
    64,
  )
  const nearbyEndPortalFrames = detectNearbyBlocks(runtimeBot, name => name === 'end_portal_frame', 24, 16)
  const nearbyActivatedEndPortalBlocks = detectNearbyBlocks(runtimeBot, name => name === 'end_portal', 24, 16)

  return {
    dimension,
    nearbyPortalBlocks,
    nearbyFortressBlocks,
    nearbyEndPortalFrames,
    nearbyActivatedEndPortalBlocks,
    hasMidgameGear: inventory.shields > 0 && (inventory.waterBuckets > 0 || inventory.buckets > 0),
    hasDiamondUpgrade: inventory.hasDiamondPickaxe,
    hasNetherEntryCapability: inventory.hasDiamondPickaxe && (inventory.flintAndSteel > 0 || inventory.flint > 0) && (inventory.obsidian >= 10 || nearbyPortalBlocks > 0),
    hasBlazeMaterials: inventory.blazeRods > 0 || inventory.blazePowder > 0,
    hasEyeMaterials: inventory.enderPearls > 0 || inventory.eyesOfEnder > 0,
    currentPos: toRoundedPos(runtimeBot?.entity?.position),
  }
}
