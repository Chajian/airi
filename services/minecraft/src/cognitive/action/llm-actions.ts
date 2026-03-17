import type { Action } from '../../libs/mineflayer'

import { Vec3 } from 'vec3'
import { z } from 'zod'

import { matchesBlockAlias } from '../../skills/actions/block-type-normalizer'
import { collectBlock } from '../../skills/actions/collect-block'
import { gatherCoal } from '../../skills/actions/gather-coal'
import { gatherRawIron } from '../../skills/actions/gather-raw-iron'
import { gatherWood } from '../../skills/actions/gather-wood'
import { harvestCrops } from '../../skills/actions/harvest-crops'
import { huntAnimals } from '../../skills/actions/hunt-animals'
import { discard, equip, putInChest, takeFromChest } from '../../skills/actions/inventory'
import { selectSurfaceEscapeCandidates } from '../../skills/actions/surface-escape-selector'
import { setupWheatFarm } from '../../skills/actions/setup-wheat-farm'
import { ORE_OPTIMAL_Y, stripMine } from '../../skills/actions/strip-mine'
import { selectTreeBaseCandidates } from '../../skills/actions/tree-base-selector'
import { activateNearestBlock, breakBlockAt, placeBlock } from '../../skills/actions/world-interactions'
import { getNearestFreeSpace } from '../../skills/world'
import { ActionError } from '../../utils/errors'
import { describeRecipePlan } from '../../utils/recipe-planner'

import * as skills from '../../skills'

// Utils
const pad = (str: string): string => `\n${str}\n`

function toCoord(pos: { x: number, y: number, z: number }) {
  return { x: pos.x, y: pos.y, z: pos.z }
}

function cloneVec3(pos: { x: number, y: number, z: number }): Vec3 {
  return new Vec3(pos.x, pos.y, pos.z)
}

function getSelfPos(mineflayer: { bot?: { entity?: { position?: { x: number, y: number, z: number } } } }): null | Vec3 {
  const position = mineflayer?.bot?.entity?.position
  return position ? cloneVec3(position) : null
}

export const actionsList: Action[] = [
  {
    name: 'chat',
    description: 'Send a chat message to players in the game. Use this to communicate, respond to questions, or announce what you are doing.',
    execution: 'sync',
    schema: z.object({
      message: z.string().describe('The message to send in chat.'),
      feedback: z.boolean().default(false).describe('Whether to emit FEEDBACK for this chat action. Keep false for normal conversation to avoid feedback loops.'),
    }),
    perform: mineflayer => (message: string): string => {
      mineflayer.bot.chat(message)
      return `Sent message: "${message}"`
    },
  },
  {
    name: 'giveUp',
    description: 'Admit you are currently stuck and halt all autonomous processing until a player speaks to you again.',
    execution: 'sync',
    schema: z.object({
      reason: z.string().min(1).describe('Short explanation of why you are stuck.'),
    }),
    perform: () => (reason: string): string => `Gave up: ${reason}. Halted until player input.`,
  },
  {
    name: 'skip',
    description: 'Skip this turn without performing any world action.',
    execution: 'sync',
    schema: z.object({}),
    perform: () => (): string => 'Skipped turn',
  },
  {
    name: 'stop',
    description: 'Force stop all actions', // TODO: include name of the current action in description?
    execution: 'async',
    schema: z.object({}),
    perform: mineflayer => async () => {
      mineflayer.interrupt('stop tool called')

      return 'all actions stopped'
    },
  },
  {
    name: 'goToPlayer',
    description: 'Go to the given player.',
    execution: 'async',
    schema: z.object({
      player_name: z.string().describe('The name of the player to go to.'),
      closeness: z.number().describe('How close to get to the player in blocks.').min(0),
    }),
    perform: mineflayer => async (player_name: string, closeness: number) => {
      const getPlayerPos = () => {
        const entity = mineflayer.bot.players[player_name]?.entity
        return entity ? cloneVec3(entity.position) : null
      }

      const selfStart = getSelfPos(mineflayer)
      if (!selfStart) {
        return {
          ok: false,
          reason: 'interrupted',
          target: { player_name, closeness },
          startPos: null,
          endPos: null,
          movedDistance: 0,
          distanceToTargetBefore: null,
          distanceToTargetAfter: null,
          elapsedMs: 0,
          estimatedTimeMs: 0,
          message: 'Bot position unavailable before goToPlayer; likely disconnected.',
        }
      }
      const targetStart = getPlayerPos()
      const distanceToTargetBefore = targetStart ? selfStart.distanceTo(targetStart) : null

      let result: Awaited<ReturnType<typeof skills.goToPlayer>>
      try {
        result = await skills.goToPlayer(mineflayer, player_name, closeness)
      }
      catch (error) {
        if (!getSelfPos(mineflayer)) {
          return {
            ok: false,
            reason: 'interrupted',
            target: { player_name, closeness },
            startPos: toCoord(selfStart),
            endPos: null,
            movedDistance: 0,
            distanceToTargetBefore,
            distanceToTargetAfter: null,
            elapsedMs: 0,
            estimatedTimeMs: 0,
            message: 'Bot disconnected during goToPlayer.',
          }
        }
        throw error
      }

      const selfEnd = getSelfPos(mineflayer)
      if (!selfEnd) {
        return {
          ok: false,
          reason: 'interrupted',
          target: { player_name, closeness },
          startPos: toCoord(selfStart),
          endPos: null,
          movedDistance: 0,
          distanceToTargetBefore,
          distanceToTargetAfter: null,
          elapsedMs: result.elapsedMs,
          estimatedTimeMs: result.estimatedTimeMs,
          message: 'Bot disconnected before goToPlayer completion.',
        }
      }
      const targetEnd = getPlayerPos()
      const distanceToTargetAfter = targetEnd ? selfEnd.distanceTo(targetEnd) : null

      return {
        ok: result.ok,
        reason: result.reason,
        target: { player_name, closeness },
        startPos: toCoord(selfStart),
        endPos: toCoord(selfEnd),
        movedDistance: selfStart.distanceTo(selfEnd),
        distanceToTargetBefore,
        distanceToTargetAfter,
        elapsedMs: result.elapsedMs,
        estimatedTimeMs: result.estimatedTimeMs,
        message: result.message,
      }
    },
  },
  {
    name: 'followPlayer',
    description: 'Start a short-lived assist follow handled by reflex runtime. Use only after a player explicitly asks you to follow or come with them.',
    execution: 'sync',
    readonly: true,
    schema: z.object({
      player_name: z.string().describe('name of the player to follow.'),
      follow_dist: z.number().describe('The distance to follow from.').min(0),
    }),
    perform: mineflayer => (player_name: string, follow_dist: number) => {
      const reflexManager = (mineflayer as any).reflexManager
      if (!reflexManager || typeof reflexManager.setFollowTarget !== 'function')
        throw new Error('Reflex follow manager is unavailable')

      reflexManager.setFollowTarget(player_name, follow_dist, 45_000)
      return `Short assist follow enabled for player [${player_name}] at distance ${follow_dist}`
    },
  },
  {
    name: 'clearFollowTarget',
    description: 'Disable follow mode immediately and return to independent behavior.',
    execution: 'sync',
    readonly: true,
    schema: z.object({}),
    perform: mineflayer => () => {
      const reflexManager = (mineflayer as any).reflexManager
      if (!reflexManager || typeof reflexManager.clearFollowTarget !== 'function')
        throw new Error('Reflex follow manager is unavailable')

      reflexManager.clearFollowTarget()
      return 'Auto-follow disabled'
    },
  },
  {
    name: 'goToCoordinate',
    description: 'Go to the given x, y, z location. Uses full A* pathfinding that automatically breaks/digs blocks in the way. Do NOT manually mine-then-move block by block; just call this with the destination.',
    execution: 'async',
    followControl: 'detach',
    schema: z.object({
      x: z.number().describe('The x coordinate.'),
      y: z.number().describe('The y coordinate.').min(-64).max(320),
      z: z.number().describe('The z coordinate.'),
      closeness: z.number().describe('0 If want to be exactly at the position, otherwise a positive number in blocks for leniency.').min(0),
    }),
    perform: mineflayer => async (x: number, y: number, z: number, closeness: number) => {
      const selfStart = getSelfPos(mineflayer)
      if (!selfStart) {
        return {
          ok: false,
          reason: 'interrupted',
          target: { x, y, z, closeness },
          startPos: null,
          endPos: null,
          movedDistance: 0,
          distanceToTargetBefore: null,
          distanceToTargetAfter: null,
          withinCloseness: false,
          elapsedMs: 0,
          estimatedTimeMs: 0,
          message: 'Bot position unavailable before goToCoordinate; likely disconnected.',
        }
      }
      const targetVec = new Vec3(x, y, z)
      const distanceToTargetBefore = selfStart.distanceTo(targetVec)

      let result: Awaited<ReturnType<typeof skills.goToPosition>>
      try {
        result = await skills.goToPosition(mineflayer, x, y, z, closeness)
      }
      catch (error) {
        if (!getSelfPos(mineflayer)) {
          return {
            ok: false,
            reason: 'interrupted',
            target: { x, y, z, closeness },
            startPos: toCoord(selfStart),
            endPos: null,
            movedDistance: 0,
            distanceToTargetBefore,
            distanceToTargetAfter: null,
            withinCloseness: false,
            elapsedMs: 0,
            estimatedTimeMs: 0,
            message: 'Bot disconnected during goToCoordinate.',
          }
        }
        throw error
      }

      const selfEnd = getSelfPos(mineflayer)
      if (!selfEnd) {
        return {
          ok: false,
          reason: 'interrupted',
          target: { x, y, z, closeness },
          startPos: toCoord(selfStart),
          endPos: null,
          movedDistance: 0,
          distanceToTargetBefore,
          distanceToTargetAfter: null,
          withinCloseness: false,
          elapsedMs: result.elapsedMs,
          estimatedTimeMs: result.estimatedTimeMs,
          message: 'Bot disconnected before goToCoordinate completion.',
        }
      }
      const distanceToTargetAfter = selfEnd.distanceTo(targetVec)

      return {
        ok: result.ok,
        reason: result.reason,
        target: { x, y, z, closeness },
        startPos: toCoord(selfStart),
        endPos: toCoord(selfEnd),
        movedDistance: selfStart.distanceTo(selfEnd),
        distanceToTargetBefore,
        distanceToTargetAfter,
        withinCloseness: distanceToTargetAfter <= closeness,
        elapsedMs: result.elapsedMs,
        estimatedTimeMs: result.estimatedTimeMs,
        message: result.message,
      }
    },
  },
  {
    name: 'givePlayer',
    description: 'Give the specified item to the given player.',
    execution: 'async',
    schema: z.object({
      player_name: z.string().describe('The name of the player to give the item to.'),
      item_name: z.string().describe('The name of the item to give.'),
      num: z.number().int().describe('The number of items to give.').min(1),
    }),
    perform: mineflayer => async (player_name: string, item_name: string, num: number) => {
      await skills.giveToPlayer(mineflayer, item_name, player_name, num)
      return `Gave [${item_name}]x${num} to player [${player_name}]`
    },
  },
  {
    name: 'consume',
    description: 'Eat/drink the given item.',
    execution: 'async',
    schema: z.object({
      item_name: z.string().describe('The name of the item to consume.'),
    }),
    perform: mineflayer => async (item_name: string) => {
      await skills.consume(mineflayer, item_name)
      return `Consumed [${item_name}]`
    },
  },
  {
    name: 'equip',
    description: 'Equip the given item.',
    execution: 'async',
    schema: z.object({
      item_name: z.string().describe('The name of the item to equip.'),
    }),
    perform: mineflayer => async (item_name: string) => {
      await equip(mineflayer, item_name)
      return `Equipped [${item_name}]`
    },
  },
  {
    name: 'putInChest',
    description: 'Put the given item in the nearest chest.',
    execution: 'async',
    schema: z.object({
      item_name: z.string().describe('The name of the item to put in the chest.'),
      num: z.number().int().describe('The number of items to put in the chest.').min(1),
    }),
    perform: mineflayer => async (item_name: string, num: number) => {
      await putInChest(mineflayer, item_name, num)
      return `Put [${item_name}]x${num} in chest`
    },
  },
  {
    name: 'takeFromChest',
    description: 'Take the given items from the nearest chest.',
    execution: 'async',
    schema: z.object({
      item_name: z.string().describe('The name of the item to take.'),
      num: z.number().int().describe('The number of items to take.').min(1),
    }),
    perform: mineflayer => async (item_name: string, num: number) => {
      await takeFromChest(mineflayer, item_name, num)
      return `Took [${item_name}]x${num} from chest`
    },
  },
  {
    name: 'discard',
    description: 'Discard the given item from the inventory.',
    execution: 'async',
    schema: z.object({
      item_name: z.string().describe('The name of the item to discard.'),
      num: z.number().int().describe('The number of items to discard.').min(1),
    }),
    perform: mineflayer => async (item_name: string, num: number) => {
      await discard(mineflayer, item_name, num)
      return `Discarded [${item_name}]x${num}`
    },
  },
  {
    name: 'scanSurfaceAccessPoints',
    description: 'Return nearby surface stand positions that are meaningfully above the bot, useful for escaping underground wood-search loops before retrying resource scans.',
    execution: 'sync',
    readonly: true,
    schema: z.object({
      max_distance: z.number().int().describe('The maximum search radius for surface access points.').min(8).max(32).default(20),
      min_gain: z.number().int().describe('Minimum vertical gain above the current Y level.').min(4).max(64).default(6),
      limit: z.number().int().describe('Maximum number of surface access candidates to return.').min(1).max(8).default(4),
    }),
    perform: mineflayer => (max_distance: number, min_gain: number, limit: number) => {
      return selectSurfaceEscapeCandidates(mineflayer, max_distance, { minGain: min_gain })
        .slice(0, limit)
        .map(candidate => ({
          standPos: toCoord(candidate.standPosition),
          surfacePos: toCoord(candidate.surfaceBlock.position),
          surfaceName: candidate.surfaceBlock.name,
          horizontalDistance: candidate.horizontalDistance,
          verticalGain: candidate.verticalGain,
        }))
    },
  },
  {
    name: 'scanTreeBases',
    description: 'Return nearby reachable tree-base candidates so deterministic patterns can choose a whole tree instead of a canopy log.',
    execution: 'sync',
    readonly: true,
    schema: z.object({
      max_distance: z.number().int().describe('The maximum search radius for tree-base candidates.').min(8).default(32),
      limit: z.number().int().describe('Maximum number of tree candidates to return.').min(1).max(8).default(4),
      avoid_x: z.number().describe('Optional X coordinate of a failed tree zone to avoid.').optional(),
      avoid_y: z.number().describe('Optional Y coordinate of a failed tree zone to avoid.').optional(),
      avoid_z: z.number().describe('Optional Z coordinate of a failed tree zone to avoid.').optional(),
      avoid_radius: z.number().int().describe('Optional horizontal radius for the failed tree zone.').min(1).default(8),
    }),
    perform: mineflayer => (
      max_distance: number,
      limit: number,
      avoid_x?: number,
      avoid_y?: number,
      avoid_z?: number,
      avoid_radius: number = 8,
    ) => {
      const avoidZone = typeof avoid_x === 'number' && typeof avoid_y === 'number' && typeof avoid_z === 'number'
        ? new Vec3(avoid_x, avoid_y, avoid_z)
        : null

      return selectTreeBaseCandidates(mineflayer, max_distance)
        .filter((candidate) => {
          if (!avoidZone)
            return true
          return Math.hypot(candidate.clusterCenter.x - avoidZone.x, candidate.clusterCenter.z - avoidZone.z) > avoid_radius
        })
        .slice(0, limit)
        .map(candidate => ({
          basePos: toCoord(candidate.baseBlock.position),
          clusterCenter: toCoord(candidate.clusterCenter),
          approachPos: candidate.approachPosition ? toCoord(candidate.approachPosition) : null,
          horizontalDistance: candidate.horizontalDistance,
          trunkHeightEstimate: candidate.trunkHeightEstimate,
          name: candidate.baseBlock.name,
        }))
    },
  },
  {
    name: 'gatherWood',
    description: 'Gather logs from the nearest tree base instead of targeting canopy blocks directly.',
    execution: 'async',
    schema: z.object({
      num: z.number().int().describe('The minimum number of logs to gather.').min(1),
      max_distance: z.number().int().describe('The maximum search radius for candidate trees.').min(8).default(32),
      target_x: z.number().describe('Optional X coordinate for the preferred tree candidate.').optional(),
      target_y: z.number().describe('Optional Y coordinate for the preferred tree candidate.').optional(),
      target_z: z.number().describe('Optional Z coordinate for the preferred tree candidate.').optional(),
      avoid_x: z.number().describe('Optional X coordinate of a failed tree zone to avoid.').optional(),
      avoid_y: z.number().describe('Optional Y coordinate of a failed tree zone to avoid.').optional(),
      avoid_z: z.number().describe('Optional Z coordinate of a failed tree zone to avoid.').optional(),
      avoid_radius: z.number().int().describe('Optional horizontal radius for the failed tree zone.').min(1).default(8),
    }),
    perform: mineflayer => async (
      num: number,
      max_distance: number,
      target_x?: number,
      target_y?: number,
      target_z?: number,
      avoid_x?: number,
      avoid_y?: number,
      avoid_z?: number,
      avoid_radius: number = 8,
    ) => {
      const preferredTarget = typeof target_x === 'number' && typeof target_y === 'number' && typeof target_z === 'number'
        ? { x: target_x, y: target_y, z: target_z }
        : null
      const failedTreeZones = typeof avoid_x === 'number' && typeof avoid_y === 'number' && typeof avoid_z === 'number'
        ? [{ x: avoid_x, y: avoid_y, z: avoid_z }]
        : []
      const result = await gatherWood(mineflayer, num, max_distance, {
        preferredTarget,
        failedTreeZones,
        failedTreeZoneRadius: avoid_radius,
      })
      if (!result.ok)
        throw new ActionError('RESOURCE_MISSING', 'Could not gather wood from any reachable nearby tree', { requested: num, maxDistance: max_distance, preferredTarget, failedTreeZones, avoidRadius: avoid_radius })
      return `Gathered wood x${result.collected} (requested ${num})`
    },
  },
  {
    name: 'gatherCoal',
    description: 'Gather nearby coal by approaching reachable ore faces and mining the local cluster instead of pathing directly into ore blocks.',
    execution: 'async',
    schema: z.object({
      num: z.number().int().describe('The minimum number of coal items to gather.').min(1),
      max_distance: z.number().int().describe('The maximum search radius for visible coal candidates.').min(8).default(32),
    }),
    perform: mineflayer => async (num: number, max_distance: number) => {
      const result = await gatherCoal(mineflayer, num, max_distance)
      if (!result.ok) {
        throw new ActionError('RESOURCE_MISSING', 'Could not gather coal from any reachable nearby ore cluster', {
          requested: num,
          maxDistance: max_distance,
        })
      }
      return `Gathered coal x${result.collected} (requested ${num})`
    },
  },
  {
    name: 'gatherRawIron',
    description: 'Gather nearby raw iron by approaching reachable ore faces and mining the local vein instead of pathing directly into ore blocks.',
    execution: 'async',
    schema: z.object({
      num: z.number().int().describe('The minimum number of raw iron items to gather.').min(1),
      max_distance: z.number().int().describe('The maximum search radius for visible ore candidates.').min(8).default(32),
    }),
    perform: mineflayer => async (num: number, max_distance: number) => {
      const result = await gatherRawIron(mineflayer, num, max_distance)
      if (!result.ok) {
        throw new ActionError('RESOURCE_MISSING', 'Could not gather raw iron from any reachable nearby ore cluster', {
          requested: num,
          maxDistance: max_distance,
        })
      }
      return `Gathered raw iron x${result.collected} (requested ${num})`
    },
  },
  {
    name: 'huntAnimals',
    description: 'Batch-hunt nearby passive animals (cow, pig, sheep, chicken, rabbit) to collect food drops. Much more efficient than attacking one at a time.',
    execution: 'async',
    schema: z.object({
      num: z.number().int().describe('The target number of food items to collect.').min(1),
      max_distance: z.number().int().describe('The maximum search radius for animals.').min(8).default(32),
    }),
    perform: mineflayer => async (num: number, max_distance: number) => {
      const result = await huntAnimals(mineflayer, num, max_distance)
      if (!result.ok) {
        throw new ActionError('RESOURCE_MISSING', 'Could not hunt any animals nearby', {
          requested: num,
          maxDistance: max_distance,
        })
      }
      return `Hunted ${result.animalsKilled} animals, collected ${result.collected} food (requested ${num})`
    },
  },
  {
    name: 'harvestCrops',
    description: 'Harvest mature crops (wheat, carrots, potatoes, beetroots) nearby and automatically replant with available seeds.',
    execution: 'async',
    schema: z.object({
      max_distance: z.number().int().describe('The maximum search radius for mature crops.').min(8).default(32),
    }),
    perform: mineflayer => async (max_distance: number) => {
      const result = await harvestCrops(mineflayer, max_distance)
      if (!result.ok) {
        throw new ActionError('RESOURCE_MISSING', 'No mature crops found nearby to harvest', {
          maxDistance: max_distance,
        })
      }
      return `Harvested ${result.collected} crops, replanted ${result.replanted}`
    },
  },
  {
    name: 'setupWheatFarm',
    description: 'Build a 5x5 wheat farm at the given coordinates. Requires a hoe and wheat seeds in inventory. Optionally places water at center if a water bucket is available.',
    execution: 'async',
    schema: z.object({
      x: z.number().describe('The center x coordinate for the farm.'),
      y: z.number().describe('The ground y coordinate for the farm.'),
      z: z.number().describe('The center z coordinate for the farm.'),
    }),
    perform: mineflayer => async (x: number, y: number, _z: number) => {
      const result = await setupWheatFarm(mineflayer, x, y, _z)
      if (!result.ok) {
        throw new ActionError('RESOURCE_MISSING', 'Could not set up wheat farm (need hoe + wheat_seeds)', {
          position: { x, y, z: _z },
        })
      }
      return `Set up wheat farm: ${result.tilesPlanted} tiles planted, water: ${result.waterPlaced}`
    },
  },
  {
    name: 'stripMine',
    description: 'Dig a 1x2 tunnel at a target Y level to expose and mine ore veins. Use when no visible ore is nearby.',
    execution: 'async',
    schema: z.object({
      target_ore: z.enum(['coal', 'iron', 'gold', 'diamond', 'copper']).describe('The type of ore to mine for.'),
      target_y: z.number().int().optional().describe('Optional Y level to mine at. Defaults to the optimal Y for the target ore.'),
      max_tunnel_length: z.number().int().min(8).max(64).default(32).describe('Maximum tunnel length in blocks.'),
      direction: z.enum(['north', 'south', 'east', 'west']).optional().describe('Optional tunnel direction.'),
    }),
    perform: mineflayer => async (target_ore: string, target_y?: number, max_tunnel_length: number = 32, direction?: 'north' | 'south' | 'east' | 'west') => {
      const config = ORE_OPTIMAL_Y[target_ore]
      if (!config) {
        throw new ActionError('RESOURCE_MISSING', `Unknown ore type: ${target_ore}`)
      }
      const result = await stripMine(mineflayer, {
        targetOreNames: config.names,
        targetY: target_y ?? config.best,
        maxTunnelLength: max_tunnel_length,
        direction,
      })
      if (!result.ok) {
        throw new ActionError('RESOURCE_MISSING', `Strip mining found no ${target_ore}`)
      }
      return `Strip mined ${result.tunnelLength} blocks, found ${result.oresFound} veins, collected ${result.collected} ${target_ore}`
    },
  },
  {
    name: 'collectBlocks',
    description: 'Automatically collect the nearest blocks of a given type.',
    execution: 'async',
    schema: z.object({
      type: z.string().describe('The block type to collect.'),
      num: z.number().int().describe('The number of blocks to collect.').min(1),
    }),
    perform: mineflayer => async (type: string, num: number) => {
      const collected = await collectBlock(mineflayer, type, num)
      if (collected <= 0) {
        throw new ActionError('RESOURCE_MISSING', `Failed to collect any ${type}`, { type, requested: num, collected })
      }
      return `Collected [${type}] x${collected}`
    },
  },
  {
    name: 'mineBlockAt',
    description: 'Mine (break) a block at a specific position. Do NOT use this for regular resource collection. Use collectBlocks instead.',
    execution: 'async',
    schema: z.object({
      x: z.number().describe('The x coordinate.'),
      y: z.number().describe('The y coordinate.'),
      z: z.number().describe('The z coordinate.'),
      expected_block_type: z.string().optional().describe('Optional: expected block type at the position (e.g. oak_log). If provided and mismatched, the action fails.'),
    }),
    perform: mineflayer => async (x: number, y: number, z: number, expected_block_type?: string) => {
      const pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
      if (expected_block_type) {
        const block = mineflayer.bot.blockAt(pos)
        if (!block) {
          throw new ActionError('TARGET_NOT_FOUND', `No block found at ${pos}`, { position: pos })
        }

        if (!matchesBlockAlias(expected_block_type, block.name)) {
          throw new ActionError('UNKNOWN', `Block type mismatch at ${pos}: expected ${expected_block_type}, got ${block.name}`, {
            position: pos,
            expected: expected_block_type,
            actual: block.name,
          })
        }
      }

      await breakBlockAt(mineflayer, pos.x, pos.y, pos.z)
      return `Mined block at (${pos.x}, ${pos.y}, ${pos.z})`
    },
  },
  {
    name: 'craftRecipe',
    description: 'Craft an item. Automatically finds or places a crafting table if needed, and handles intermediate materials for basic items (planks, sticks). Use recipePlan first to check required materials for complex items.',
    execution: 'async',
    schema: z.object({
      recipe_name: z.string().describe('The name of the output item to craft.'),
      num: z.number().int().describe('The number of times to execute the recipe (craft count, NOT output item count). E.g. crafting planks once yields 4 planks, so num=2 yields 8 planks.').min(1),
    }),
    perform: mineflayer => async (recipe_name: string, num: number) => {
      await skills.craftRecipe(mineflayer, recipe_name, num)
      return `Crafted [${recipe_name}] ${num} time(s)`
    },
  },
  {
    name: 'smeltItem',
    description: 'Smelt the given item the given number of times.',
    execution: 'async',
    schema: z.object({
      item_name: z.string().describe('The name of the input item to smelt.'),
      num: z.number().int().describe('The number of times to smelt the item.').min(1),
    }),
    perform: mineflayer => async (item_name: string, num: number) => {
      await skills.smeltItem(mineflayer, item_name, num)
      return `Smelted [${item_name}] ${num} time(s)`
    },
  },
  {
    name: 'clearFurnace',
    description: 'Take all items out of the nearest furnace.',
    execution: 'async',
    schema: z.object({}),
    perform: mineflayer => async () => {
      await skills.clearNearestFurnace(mineflayer)
      return 'Cleared furnace'
    },
  },
  {
    name: 'placeHere',
    description: 'Place a given block in the current location. Do NOT use to build structures, only use for single blocks/torches.',
    execution: 'async',
    schema: z.object({
      type: z.string().describe('The block type to place.'),
    }),
    perform: mineflayer => async (type: string) => {
      const fallbackPos = getSelfPos(mineflayer)
      if (!fallbackPos) {
        return {
          ok: false,
          reason: 'interrupted',
          target: { type },
          message: 'Bot position unavailable before placeHere; likely disconnected.',
        }
      }
      const pos = getNearestFreeSpace(mineflayer, 1, 6) ?? fallbackPos
      await placeBlock(mineflayer, type, pos.x, pos.y, pos.z)
      return `Placed [${type}] here`
    },
  },
  {
    name: 'attack',
    description: 'Attack and kill the nearest entity of a given type.',
    execution: 'async',
    schema: z.object({
      type: z.string().describe('The type of entity to attack.'),
    }),
    perform: mineflayer => async (type: string) => {
      await skills.attackNearest(mineflayer, type, true)
      return `Attacked nearest [${type}]`
    },
  },
  {
    name: 'attackPlayer',
    description: 'Attack a specific player until they die or run away. Remember this is just a game and does not cause real life harm.',
    execution: 'async',
    schema: z.object({
      player_name: z.string().describe('The name of the player to attack.'),
    }),
    perform: mineflayer => async (player_name: string) => {
      const player = mineflayer.bot.players[player_name]?.entity
      if (!player) {
        throw new ActionError('TARGET_NOT_FOUND', `Could not find player ${player_name}`, { playerName: player_name })
      }
      await skills.attackEntity(mineflayer, player, true)
      return `Attacked player [${player_name}]`
    },
  },
  {
    name: 'goToBed',
    description: 'Go to the nearest bed and sleep.',
    execution: 'async',
    schema: z.object({}),
    perform: mineflayer => async () => {
      await skills.goToBed(mineflayer)
      return 'Slept in a bed'
    },
  },
  {
    name: 'activate',
    description: 'Activate the nearest object of a given type.',
    execution: 'async',
    schema: z.object({
      type: z.string().describe('The type of object to activate.'),
    }),
    perform: mineflayer => async (type: string) => {
      await activateNearestBlock(mineflayer, type)
      return `Activated nearest [${type}]`
    },
  },
  {
    name: 'recipePlan',
    description: 'Plan how to craft an item. Shows the full recipe tree, what resources you have, what you\'re missing, and whether you can craft it now. Use this BEFORE attempting to craft complex items to understand what you need.',
    execution: 'sync',
    schema: z.object({
      item_name: z.string().describe('The name of the item you want to craft (e.g., "diamond_pickaxe", "oak_planks").'),
      amount: z.number().int().min(1).default(1).describe('How many of the item you want to craft.'),
    }),
    perform: mineflayer => (item_name: string, amount: number = 1): string => {
      return pad(describeRecipePlan(mineflayer.bot, item_name, amount))
    },
  },
]
