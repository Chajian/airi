import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { describe, expect, it } from 'vitest'

import { LearningJournal } from './learning-journal'

describe('LearningJournal', () => {
  it('appends jsonl entries without throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-learning-journal-'))
    const filePath = join(dir, 'learning-journal.jsonl')
    const journal = new LearningJournal(filePath)

    journal.record({
      type: 'diagnosis',
      at: 1,
      turnId: 2,
      trigger: 'autonomy_tick',
      severity: 'medium',
      rootCause: 'base_not_ready',
      summary: 'Base is incomplete.',
      suggestedTemplate: 'base.basic_shelter_setup',
      missionStep: 'craft_stone_pickaxe',
      missionTemplate: 'craft.stone_pickaxe',
      survivalMode: 'shelter_recovery',
      safetyStatus: 'safe',
      watchdogStatus: 'healthy',
      rewardTotal: 12,
      strategyId: 'baseline:v1',
      strategyVersion: 1,
      selectedExperimentId: null,
    })
    journal.record({
      type: 'template_execution',
      at: 2,
      turnId: 3,
      patternId: 'craft.stone_pickaxe',
      outcome: 'success',
      detail: 'craftRecipe',
      missionStep: 'craft_stone_pickaxe',
      rewardTotal: 18,
    })
    journal.record({
      type: 'food_strategy_selected',
      at: 3,
      turnId: 4,
      missionStep: 'collect_food',
      strategy: 'harvest_local_crops',
      risk: 'low',
      reason: 'Prefer nearby mature crops because they are renewable and usually safer than hunting.',
      health: 18,
      food: 6,
      nearbyHostiles: 0,
      candidates: [
        { strategy: 'harvest_local_crops', score: 82, risk: 'low' },
        { strategy: 'hunt_local_animals', score: 48, risk: 'medium' },
      ],
    })
    journal.record({
      type: 'food_strategy_result',
      at: 4,
      turnId: 4,
      missionStep: 'collect_food',
      strategy: 'harvest_local_crops',
      ok: true,
      durationMs: 14000,
      error: null,
      directFoodDelta: 3,
      cookedFoodDelta: 0,
      rawFoodDelta: 0,
      seedDelta: -1,
      tilesPlanted: 0,
      animalsKilled: 0,
      cropsHarvested: 3,
      damageTaken: 0,
      rewardDelta: 8.4,
    })

    expect(existsSync(filePath)).toBe(true)
    const lines = readFileSync(filePath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(4)
    expect(JSON.parse(lines[0])).toMatchObject({
      type: 'diagnosis',
      rootCause: 'base_not_ready',
    })
    expect(JSON.parse(lines[1])).toMatchObject({
      type: 'template_execution',
      patternId: 'craft.stone_pickaxe',
      outcome: 'success',
    })
    expect(JSON.parse(lines[2])).toMatchObject({
      type: 'food_strategy_selected',
      strategy: 'harvest_local_crops',
      risk: 'low',
    })
    expect(JSON.parse(lines[3])).toMatchObject({
      type: 'food_strategy_result',
      strategy: 'harvest_local_crops',
      ok: true,
    })
  })
})
