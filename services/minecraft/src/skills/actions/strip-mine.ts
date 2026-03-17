import type { Mineflayer } from '../../libs/mineflayer'

import { sleep } from '@moeru/std'
import { Vec3 } from 'vec3'

import { useLogger } from '../../utils/logger'
import { breakBlockAt } from '../blocks'
import { goToPosition } from '../movement'
import { getInventoryCounts, shouldPlaceTorch } from '../world'
import { pickupNearbyItems } from './world-interactions'

const logger = useLogger()

export const ORE_OPTIMAL_Y: Record<string, { min: number, max: number, best: number, names: string[] }> = {
  coal: { min: 0, max: 192, best: 96, names: ['coal_ore', 'deepslate_coal_ore'] },
  iron: { min: -24, max: 56, best: 16, names: ['iron_ore', 'deepslate_iron_ore'] },
  gold: { min: -64, max: 32, best: -16, names: ['gold_ore', 'deepslate_gold_ore'] },
  diamond: { min: -64, max: 16, best: -59, names: ['diamond_ore', 'deepslate_diamond_ore'] },
  copper: { min: -16, max: 112, best: 48, names: ['copper_ore', 'deepslate_copper_ore'] },
}

const HAZARDOUS_BLOCKS = new Set(['lava', 'flowing_lava', 'water', 'flowing_water'])
const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air'])
const MAX_TUNNEL_LENGTH = 64

export interface StripMineOptions {
  targetOreNames: string[]
  targetY: number
  maxTunnelLength?: number
  direction?: 'north' | 'south' | 'east' | 'west'
}

export interface StripMineResult {
  ok: boolean
  collected: number
  tunnelLength: number
  oresFound: number
}

const DIRECTION_VECTORS: Record<string, Vec3> = {
  north: new Vec3(0, 0, -1),
  south: new Vec3(0, 0, 1),
  east: new Vec3(1, 0, 0),
  west: new Vec3(-1, 0, 0),
}

function hasPickaxe(mineflayer: Mineflayer): boolean {
  return mineflayer.bot.inventory.items().some(item => item.name.includes('pickaxe'))
}

function isInventoryNearFull(mineflayer: Mineflayer): boolean {
  const inventory = mineflayer.bot.inventory
  const emptySlots = inventory.slots.filter((slot, i) => i >= inventory.inventoryStart && i < inventory.inventoryEnd && slot === null).length
  return emptySlots <= 2
}

function chooseDirectionFromYaw(mineflayer: Mineflayer): 'north' | 'south' | 'east' | 'west' {
  const yaw = mineflayer.bot.entity.yaw
  // Normalize yaw to [0, 2*PI)
  const normalized = ((yaw % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
  // Mineflayer yaw: 0 = south, PI/2 = west, PI = north, 3PI/2 = east
  if (normalized >= Math.PI * 0.25 && normalized < Math.PI * 0.75) return 'west'
  if (normalized >= Math.PI * 0.75 && normalized < Math.PI * 1.25) return 'north'
  if (normalized >= Math.PI * 1.25 && normalized < Math.PI * 1.75) return 'east'
  return 'south'
}

function isHazardous(mineflayer: Mineflayer, pos: Vec3): boolean {
  const block = mineflayer.bot.blockAt(pos)
  return block !== null && HAZARDOUS_BLOCKS.has(block.name)
}

function isAir(mineflayer: Mineflayer, pos: Vec3): boolean {
  const block = mineflayer.bot.blockAt(pos)
  return block !== null && AIR_BLOCKS.has(block.name)
}

function isTargetOre(mineflayer: Mineflayer, pos: Vec3, targetOreNames: string[]): boolean {
  const block = mineflayer.bot.blockAt(pos)
  return block !== null && targetOreNames.includes(block.name)
}

function isDiggable(mineflayer: Mineflayer, pos: Vec3): boolean {
  const block = mineflayer.bot.blockAt(pos)
  if (!block) return false
  if (AIR_BLOCKS.has(block.name)) return false
  if (HAZARDOUS_BLOCKS.has(block.name)) return false
  return true
}

async function tryBreak(mineflayer: Mineflayer, pos: Vec3): Promise<boolean> {
  if (!isDiggable(mineflayer, pos)) return false
  try {
    await breakBlockAt(mineflayer, pos.x, pos.y, pos.z)
    return true
  }
  catch {
    return false
  }
}

async function tryPlaceTorch(mineflayer: Mineflayer): Promise<void> {
  if (!shouldPlaceTorch(mineflayer)) return
  const torch = mineflayer.bot.inventory.items().find(item => item.name === 'torch')
  if (!torch) return

  const pos = mineflayer.bot.entity.position
  const floorPos = new Vec3(Math.floor(pos.x), Math.floor(pos.y) - 1, Math.floor(pos.z))
  const floorBlock = mineflayer.bot.blockAt(floorPos)
  if (!floorBlock || AIR_BLOCKS.has(floorBlock.name)) return

  const placePos = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  const placeBlock = mineflayer.bot.blockAt(placePos)
  if (!placeBlock || !AIR_BLOCKS.has(placeBlock.name)) return

  try {
    await mineflayer.bot.equip(torch, 'hand')
    await mineflayer.bot.placeBlock(floorBlock, new Vec3(0, 1, 0))
  }
  catch {
    // Non-critical failure
  }
}

/**
 * Dig a staircase to reach the target Y level.
 */
async function digStaircaseTo(
  mineflayer: Mineflayer,
  targetY: number,
  direction: Vec3,
  maxSteps = 20,
): Promise<boolean> {
  const pos = mineflayer.bot.entity.position
  let currentY = Math.floor(pos.y)
  const goingDown = currentY > targetY

  for (let step = 0; step < maxSteps; step++) {
    if (goingDown && currentY <= targetY) return true
    if (!goingDown && currentY >= targetY) return true

    const nextX = Math.floor(pos.x) + direction.x * (step + 1)
    const nextZ = Math.floor(pos.z) + direction.z * (step + 1)

    if (goingDown) {
      const nextY = currentY - 1
      // Check for hazards below
      const belowTarget = new Vec3(nextX, nextY - 1, nextZ)
      if (isHazardous(mineflayer, belowTarget)) {
        logger.log('Staircase stopped: hazard detected below.')
        return false
      }

      // Dig: floor ahead, feet level, head level
      await tryBreak(mineflayer, new Vec3(nextX, nextY, nextZ)) // floor
      await tryBreak(mineflayer, new Vec3(nextX, nextY + 1, nextZ)) // feet
      await tryBreak(mineflayer, new Vec3(nextX, nextY + 2, nextZ)) // head

      const moveResult = await goToPosition(mineflayer, nextX + 0.5, nextY + 1, nextZ + 0.5, 1)
      if (!moveResult.ok) return false
      currentY = nextY
    }
    else {
      const nextY = currentY + 1
      // Dig: head+1 ahead, head level, feet level
      await tryBreak(mineflayer, new Vec3(nextX, nextY + 2, nextZ)) // above head
      await tryBreak(mineflayer, new Vec3(nextX, nextY + 1, nextZ)) // head
      await tryBreak(mineflayer, new Vec3(nextX, nextY, nextZ)) // feet

      const moveResult = await goToPosition(mineflayer, nextX + 0.5, nextY + 1, nextZ + 0.5, 1)
      if (!moveResult.ok) return false
      currentY = nextY
    }
  }

  return Math.abs(currentY - targetY) <= 2
}

/**
 * Strip mine: dig a 1x2 tunnel at the target Y level, mining any target ores
 * exposed in the tunnel walls, floor, and ceiling.
 */
export async function stripMine(
  mineflayer: Mineflayer,
  options: StripMineOptions,
): Promise<StripMineResult> {
  const {
    targetOreNames,
    targetY,
    maxTunnelLength: requestedLength = 32,
    direction: requestedDirection,
  } = options

  const maxTunnelLength = Math.min(requestedLength, MAX_TUNNEL_LENGTH)

  const result: StripMineResult = {
    ok: false,
    collected: 0,
    tunnelLength: 0,
    oresFound: 0,
  }

  // Tool check
  if (!hasPickaxe(mineflayer)) {
    logger.log('Strip mining aborted: no pickaxe in inventory.')
    return result
  }

  // Snapshot starting inventory for target ores
  const startCounts = getInventoryCounts(mineflayer)
  const countTargetItems = (): number => {
    const current = getInventoryCounts(mineflayer)
    let delta = 0
    for (const name of targetOreNames) {
      // Ore drops: coal_ore -> coal, iron_ore -> raw_iron, etc.
      // We count all items that increased
      delta += Math.max(0, (current[name] ?? 0) - (startCounts[name] ?? 0))
    }
    // Also check common drop items
    const dropNames = getDropNames(targetOreNames)
    for (const name of dropNames) {
      delta += Math.max(0, (current[name] ?? 0) - (startCounts[name] ?? 0))
    }
    return delta
  }

  const dir = requestedDirection
    ? DIRECTION_VECTORS[requestedDirection]
    : DIRECTION_VECTORS[chooseDirectionFromYaw(mineflayer)]

  // Navigate to target Y if needed
  const currentY = Math.floor(mineflayer.bot.entity.position.y)
  const yDiff = Math.abs(currentY - targetY)
  if (yDiff > 4) {
    logger.log(`Strip mine: navigating from Y=${currentY} to target Y=${targetY}`)
    const stairOk = await digStaircaseTo(mineflayer, targetY, dir)
    if (!stairOk) {
      logger.log('Strip mine: failed to reach target Y level.')
      result.collected = countTargetItems()
      result.ok = result.collected > 0
      return result
    }
  }

  logger.log(`Strip mining tunnel: direction=${requestedDirection ?? 'auto'}, targetY=${targetY}, maxLength=${maxTunnelLength}`)

  // Tunnel digging loop
  const botPos = mineflayer.bot.entity.position
  const startX = Math.floor(botPos.x)
  const startZ = Math.floor(botPos.z)
  const tunnelY = Math.floor(mineflayer.bot.entity.position.y)

  for (let step = 1; step <= maxTunnelLength; step++) {
    // Inventory full check
    if (isInventoryNearFull(mineflayer)) {
      logger.log('Strip mine: inventory nearly full, stopping.')
      break
    }

    const nextX = startX + dir.x * step
    const nextZ = startZ + dir.z * step
    const feetPos = new Vec3(nextX, tunnelY, nextZ)
    const headPos = new Vec3(nextX, tunnelY + 1, nextZ)

    // Hazard check: look 1 block ahead of the tunnel face
    const aheadFeet = new Vec3(nextX + dir.x, tunnelY, nextZ + dir.z)
    const aheadHead = new Vec3(nextX + dir.x, tunnelY + 1, nextZ + dir.z)
    if (isHazardous(mineflayer, aheadFeet) || isHazardous(mineflayer, aheadHead)) {
      logger.log('Strip mine: hazardous block detected ahead, stopping tunnel.')
      break
    }

    // Also check the blocks we're about to dig for hazards
    if (isHazardous(mineflayer, feetPos) || isHazardous(mineflayer, headPos)) {
      logger.log('Strip mine: hazardous block in tunnel path, stopping.')
      break
    }

    // Fall prevention: check if floor beneath next position is safe
    const belowFeet = new Vec3(nextX, tunnelY - 1, nextZ)
    if (isAir(mineflayer, belowFeet) || isHazardous(mineflayer, belowFeet)) {
      // Check further below
      const deepBelow = new Vec3(nextX, tunnelY - 4, nextZ)
      if (isAir(mineflayer, deepBelow) || isHazardous(mineflayer, deepBelow)) {
        logger.log('Strip mine: dangerous drop detected, stopping.')
        break
      }
    }

    // Dig the tunnel (feet + head)
    await tryBreak(mineflayer, feetPos)
    await tryBreak(mineflayer, headPos)

    // Move forward
    const moveResult = await goToPosition(mineflayer, nextX + 0.5, tunnelY + 1, nextZ + 0.5, 1)
    if (!moveResult.ok) {
      logger.log('Strip mine: failed to advance, stopping.')
      break
    }

    result.tunnelLength = step

    // Scan 6 adjacent blocks for target ores (left wall x2, right wall x2, floor, ceiling)
    const leftDir = new Vec3(dir.z, 0, -dir.x) // perpendicular left
    const rightDir = new Vec3(-dir.z, 0, dir.x) // perpendicular right

    const scanPositions = [
      // Left wall (feet + head)
      new Vec3(nextX + leftDir.x, tunnelY, nextZ + leftDir.z),
      new Vec3(nextX + leftDir.x, tunnelY + 1, nextZ + leftDir.z),
      // Right wall (feet + head)
      new Vec3(nextX + rightDir.x, tunnelY, nextZ + rightDir.z),
      new Vec3(nextX + rightDir.x, tunnelY + 1, nextZ + rightDir.z),
      // Floor
      new Vec3(nextX, tunnelY - 1, nextZ),
      // Ceiling
      new Vec3(nextX, tunnelY + 2, nextZ),
    ]

    for (const scanPos of scanPositions) {
      if (isTargetOre(mineflayer, scanPos, targetOreNames)) {
        result.oresFound++
        const mined = await tryBreak(mineflayer, scanPos)
        if (mined) {
          await sleep(400)
          await pickupNearbyItems(mineflayer, 6)
          await sleep(400)
        }
      }
    }

    // Place torch every 8 blocks
    if (step % 8 === 0) {
      await tryPlaceTorch(mineflayer)
    }

    // Pick up any remaining drops
    if (step % 4 === 0) {
      await pickupNearbyItems(mineflayer, 6)
    }

    // Check if we collected enough
    result.collected = countTargetItems()
  }

  result.collected = countTargetItems()
  result.ok = result.collected > 0 || result.tunnelLength > 0

  logger.log(`Strip mine complete: tunnel=${result.tunnelLength}, oresFound=${result.oresFound}, collected=${result.collected}`)
  return result
}

/**
 * Map ore block names to their common drop item names.
 */
function getDropNames(oreNames: string[]): string[] {
  const drops: string[] = []
  for (const name of oreNames) {
    if (name.includes('coal')) drops.push('coal')
    if (name.includes('iron')) drops.push('raw_iron')
    if (name.includes('gold')) drops.push('raw_gold')
    if (name.includes('diamond')) drops.push('diamond')
    if (name.includes('copper')) drops.push('raw_copper')
    if (name.includes('lapis')) drops.push('lapis_lazuli')
    if (name.includes('redstone')) drops.push('redstone')
    if (name.includes('emerald')) drops.push('emerald')
  }
  return [...new Set(drops)]
}
