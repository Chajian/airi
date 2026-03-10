import type { Mineflayer } from '../../libs/mineflayer/core'

export interface BaseState {
  anchor: null | { x: number, y: number, z: number }
  bedPos: null | { x: number, y: number, z: number }
  chestPos: null | { x: number, y: number, z: number }
  furnacePos: null | { x: number, y: number, z: number }
  lastSafePos: null | { x: number, y: number, z: number }
  isReady: boolean
  hasBed: boolean
  hasChest: boolean
  hasFurnace: boolean
  isNearBase: boolean
  distanceToBase: null | number
  reason: string
  updatedAt: number
}

function toPos(position: { x: number, y: number, z: number } | undefined | null): null | { x: number, y: number, z: number } {
  if (!position)
    return null

  return {
    x: Math.floor(position.x),
    y: Math.floor(position.y),
    z: Math.floor(position.z),
  }
}

function distance(a: { x: number, y: number, z: number }, b: { x: number, y: number, z: number }): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  const dz = a.z - b.z
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function findNearbyBlockPos(runtimeBot: Mineflayer['bot'] | undefined, matcher: (name: string) => boolean, maxDistance: number): null | { x: number, y: number, z: number } {
  if (!runtimeBot?.findBlocks || !runtimeBot.blockAt || !runtimeBot.entity?.position)
    return null

  let positions: any[]
  try {
    positions = runtimeBot.findBlocks({
      matching: (block: { name: string }) => matcher(block.name),
      maxDistance,
      count: 1,
    })
  }
  catch {
    return null
  }
  if (!Array.isArray(positions) || positions.length === 0)
    return null

  const block = runtimeBot.blockAt(positions[0])
  return block?.position ? toPos(block.position) : toPos(positions[0])
}

export class BaseManager {
  private state: BaseState = {
    anchor: null,
    bedPos: null,
    chestPos: null,
    furnacePos: null,
    lastSafePos: null,
    isReady: false,
    hasBed: false,
    hasChest: false,
    hasFurnace: false,
    isNearBase: false,
    distanceToBase: null,
    reason: 'Base not established.',
    updatedAt: Date.now(),
  }

  public refresh(bot: Mineflayer, safety: { status: 'safe' | 'recovering' | 'critical' }): BaseState {
    const now = Date.now()
    const runtimeBot = bot?.bot
    const runtimeUnavailable = !runtimeBot?.entity?.position
    const selfPos = toPos(runtimeBot?.entity?.position)
    const bedPos = findNearbyBlockPos(runtimeBot, name => name.includes('bed'), 24) ?? this.state.bedPos
    const chestPos = findNearbyBlockPos(runtimeBot, name => name === 'chest' || name === 'trapped_chest' || name === 'barrel', 24) ?? this.state.chestPos
    const furnacePos = findNearbyBlockPos(runtimeBot, name => name === 'furnace' || name === 'blast_furnace' || name === 'smoker', 24) ?? this.state.furnacePos

    const anchor = bedPos
      ?? this.state.anchor
      ?? (safety.status === 'safe' ? selfPos : null)
      ?? this.state.lastSafePos
    const lastSafePos = safety.status === 'safe' && selfPos ? selfPos : this.state.lastSafePos
    const distanceToBase = anchor && selfPos ? Math.round(distance(anchor, selfPos) * 10) / 10 : null
    const hasBed = bedPos !== null
    const hasChest = chestPos !== null
    const hasFurnace = furnacePos !== null
    const isReady = anchor !== null && hasBed && (hasChest || hasFurnace)
    const isNearBase = typeof distanceToBase === 'number' ? distanceToBase <= 8 : false

    let reason = 'Base not established.'
    if (runtimeUnavailable)
      reason = 'Bot runtime position unavailable; preserving last known base state.'
    else if (isReady)
      reason = `Base ready at ${anchor?.x},${anchor?.y},${anchor?.z}.`
    else if (anchor)
      reason = `Base anchor known at ${anchor.x},${anchor.y},${anchor.z}, but infrastructure is incomplete.`
    else if (lastSafePos)
      reason = `Last safe position remembered at ${lastSafePos.x},${lastSafePos.y},${lastSafePos.z}.`

    this.state = {
      anchor,
      bedPos,
      chestPos,
      furnacePos,
      lastSafePos,
      isReady,
      hasBed,
      hasChest,
      hasFurnace,
      isNearBase,
      distanceToBase,
      reason,
      updatedAt: now,
    }

    return this.getState()
  }

  public getState(): BaseState {
    return JSON.parse(JSON.stringify(this.state)) as BaseState
  }
}
