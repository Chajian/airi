import type { Block } from 'prismarine-block'

import type { Mineflayer } from '../../libs/mineflayer'

import { Vec3 } from 'vec3'

export interface SurfaceEscapeCandidate {
  surfaceBlock: Block
  standPosition: Vec3
  horizontalDistance: number
  verticalGain: number
}

function isAirBlockName(name: null | string | undefined): boolean {
  return name === 'air' || name === 'cave_air' || name === 'void_air'
}

function isUnsafeSurfaceName(name: string): boolean {
  return name === 'water'
    || name === 'lava'
    || name.includes('leaves')
    || name === 'powder_snow'
}

// NOTICE: Homeless recovery can start underground. For wood gathering we need a nearby
// surface stand position, not just “move up 10 blocks”, otherwise pathing stalls under ceilings.
function findSurfaceTopBlock(mineflayer: Mineflayer, x: number, z: number, startY: number): Block | null {
  const top = Math.min(startY + 96, 319)
  const bottom = Math.max(startY - 8, -64)

  for (let y = top; y >= bottom; y--) {
    const block = mineflayer.bot.blockAt(new Vec3(x, y, z))
    if (!block || isAirBlockName(block.name))
      continue
    return block
  }

  return null
}

// NOTICE: The target column must have enough headroom on the surface, otherwise the bot
// paths into a roofed cell and gets another stagnation loop instead of escaping underground.
function hasSurfaceClearance(mineflayer: Mineflayer, surfaceBlock: Block): boolean {
  for (let offsetY = 1; offsetY <= 3; offsetY++) {
    const block = mineflayer.bot.blockAt(surfaceBlock.position.offset(0, offsetY, 0))
    if (!block || !isAirBlockName(block.name))
      return false
  }

  return true
}

export function selectSurfaceEscapeCandidates(
  mineflayer: Mineflayer,
  maxDistance: number,
  options: { minGain?: number } = {},
): SurfaceEscapeCandidate[] {
  const botPos = mineflayer.bot.entity.position
  const minGain = Math.max(4, options.minGain ?? 6)
  const flooredY = Math.floor(botPos.y)
  const centerX = Math.floor(botPos.x)
  const centerZ = Math.floor(botPos.z)
  const seenColumns = new Set<string>()
  const candidates: SurfaceEscapeCandidate[] = []
  const MAX_EARLY_CANDIDATES = 8

  // Expanding-ring scan: check perimeter cells at each distance from 3 to maxDistance
  for (let ring = 3; ring <= maxDistance; ring++) {
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dz = -ring; dz <= ring; dz++) {
        // Only scan perimeter cells of this ring
        if (Math.abs(dx) !== ring && Math.abs(dz) !== ring)
          continue

        const horizontalDistance = Math.hypot(dx, dz)
        if (horizontalDistance < 3 || horizontalDistance > maxDistance)
          continue

        const x = centerX + dx
        const z = centerZ + dz
        const key = `${x},${z}`
        if (seenColumns.has(key))
          continue
        seenColumns.add(key)

        const surfaceBlock = findSurfaceTopBlock(mineflayer, x, z, flooredY)
        if (!surfaceBlock)
          continue
        if (surfaceBlock.boundingBox !== 'block')
          continue
        if (isUnsafeSurfaceName(surfaceBlock.name))
          continue
        if (!hasSurfaceClearance(mineflayer, surfaceBlock))
          continue

        const standPosition = surfaceBlock.position.offset(0, 1, 0)
        const verticalGain = standPosition.y - flooredY
        if (verticalGain < minGain)
          continue

        candidates.push({
          surfaceBlock,
          standPosition,
          horizontalDistance,
          verticalGain,
        })
      }
    }

    // Early termination once we have enough candidates
    if (candidates.length >= MAX_EARLY_CANDIDATES)
      break
  }

  return candidates.sort((left, right) => {
    if (left.horizontalDistance !== right.horizontalDistance)
      return left.horizontalDistance - right.horizontalDistance
    if (left.verticalGain !== right.verticalGain)
      return right.verticalGain - left.verticalGain
    return left.surfaceBlock.position.y - right.surfaceBlock.position.y
  })
}
