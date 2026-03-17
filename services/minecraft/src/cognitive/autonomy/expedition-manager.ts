import type { InventorySnapshot } from './inventory-utils'
import type { ProgressionState } from './progression-manager'
import type { StrategyProfile } from './strategy-profile'

export interface ExpeditionState {
  foodReserve: number
  blockReserve: number
  eyeReserve: number
  expeditionReady: boolean
  netherReady: boolean
  strongholdReady: boolean
  endFightReady: boolean
  blockers: {
    expedition: string[]
    nether: string[]
    stronghold: string[]
    endFight: string[]
  }
}

/**
 * Convert raw inventory and progression into explicit expedition readiness so
 * mid/late-game mission transitions stay deterministic and debuggable.
 */
export function assessExpedition(
  inventory: InventorySnapshot,
  progression: ProgressionState,
  profile: StrategyProfile,
): ExpeditionState {
  const foodReserve = inventory.foodItems
  const blockReserve = inventory.cobblestone + inventory.obsidian
  const eyeReserve = inventory.eyesOfEnder
  const expeditionBlockers: string[] = []
  const netherBlockers: string[] = []
  const strongholdBlockers: string[] = []
  const endFightBlockers: string[] = []

  if (foodReserve < profile.mission.expeditionFoodTarget)
    expeditionBlockers.push(`Need more food for extended travel (${foodReserve}/${profile.mission.expeditionFoodTarget}).`)
  if (blockReserve < profile.mission.expeditionBlockTarget)
    expeditionBlockers.push(`Need more disposable building blocks (${blockReserve}/${profile.mission.expeditionBlockTarget}).`)
  if (inventory.shields < 1)
    expeditionBlockers.push('Shield is missing for midgame survivability.')
  if (inventory.waterBuckets + inventory.buckets < 1)
    expeditionBlockers.push('Bucket is missing for traversal and emergency recovery.')

  if (!progression.hasDiamondUpgrade)
    netherBlockers.push('Diamond pickaxe is required before relying on deterministic portal progression.')
  if ((inventory.obsidian < profile.mission.obsidianTarget) && progression.nearbyPortalBlocks === 0)
    netherBlockers.push(`Need obsidian for a portal frame (${inventory.obsidian}/${profile.mission.obsidianTarget}).`)
  if (inventory.flintAndSteel < 1 && inventory.flint < 1)
    netherBlockers.push('Need flint or flint_and_steel to light a portal.')
  if (inventory.blazeRods < profile.mission.blazeRodTarget)
    strongholdBlockers.push(`Need more blaze rods (${inventory.blazeRods}/${profile.mission.blazeRodTarget}).`)
  if ((inventory.enderPearls + inventory.eyesOfEnder) < profile.mission.enderPearlTarget)
    strongholdBlockers.push(`Need more ender pearls or finished eyes (${inventory.enderPearls + inventory.eyesOfEnder}/${profile.mission.enderPearlTarget}).`)
  if (eyeReserve < profile.mission.eyeOfEnderTarget)
    endFightBlockers.push(`Need enough eyes of ender to locate and activate the portal (${eyeReserve}/${profile.mission.eyeOfEnderTarget}).`)
  if (foodReserve < profile.mission.endFightFoodTarget)
    endFightBlockers.push(`Need more food before the end fight (${foodReserve}/${profile.mission.endFightFoodTarget}).`)
  if (blockReserve < profile.mission.endFightBlockTarget)
    endFightBlockers.push(`Need more blocks before the end fight (${blockReserve}/${profile.mission.endFightBlockTarget}).`)

  const expeditionReady = expeditionBlockers.length === 0
  const netherReady = expeditionReady && netherBlockers.length === 0
  const strongholdReady = strongholdBlockers.length === 0
  const endFightReady = strongholdReady && endFightBlockers.length === 0

  return {
    foodReserve,
    blockReserve,
    eyeReserve,
    expeditionReady,
    netherReady,
    strongholdReady,
    endFightReady,
    blockers: {
      expedition: expeditionBlockers,
      nether: netherBlockers,
      stronghold: strongholdBlockers,
      endFight: endFightBlockers,
    },
  }
}
