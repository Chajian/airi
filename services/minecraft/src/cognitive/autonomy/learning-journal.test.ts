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

    expect(existsSync(filePath)).toBe(true)
    const lines = readFileSync(filePath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0])).toMatchObject({
      type: 'diagnosis',
      rootCause: 'base_not_ready',
    })
    expect(JSON.parse(lines[1])).toMatchObject({
      type: 'template_execution',
      patternId: 'craft.stone_pickaxe',
      outcome: 'success',
    })
  })
})
