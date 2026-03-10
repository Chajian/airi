import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { describe, expect, it } from 'vitest'

import { generateStrategyExperiments } from './experiment-generator'
import { evaluateStrategyCandidate } from './policy-evaluator'
import { StrategyRegistry } from './strategy-registry'
import { createBaselineStrategyProfile } from './strategy-profile'

function createOptimizerState(overrides: Record<string, unknown> = {}) {
  return {
    telemetry: {
      lifetime: {
        autonomyTicks: 4,
        recoveryTicks: 1,
        actionSuccesses: 0,
        actionFailures: 0,
        giveUps: 0,
        deaths: 2,
      },
      recent: {
        windowMs: 600000,
        autonomyTicks: 4,
        recoveryTicks: 1,
        actionSuccesses: 0,
        actionFailures: 0,
        giveUps: 0,
        deaths: 2,
        stalledTicks: 0,
        progressionMoments: 0,
      },
      reward: {
        survival: -30,
        progression: 2,
        reliabilityPenalty: 0,
        stagnationPenalty: 0,
        total: -28,
      },
      updatedAt: Date.now(),
    },
    failures: [{
      id: 'death_loop',
      priority: 'critical',
      occurrences: 2,
      confidence: 0.95,
      evidence: 'Repeated deaths detected.',
    }],
    strategies: [],
    nextTask: null,
    summary: 'death loop',
    updatedAt: Date.now(),
    ...overrides,
  } as any
}

function createRegistry(now: number) {
  const tempDir = mkdtempSync(join(tmpdir(), 'airi-strategy-registry-'))
  const stateFile = join(tempDir, 'strategy-state.json')
  const registry = new StrategyRegistry(now, stateFile)
  return {
    registry,
    cleanup: () => rmSync(tempDir, { recursive: true, force: true }),
  }
}

describe('strategy registry', () => {
  it('generates and promotes a safer profile for death loops', () => {
    const now = Date.now()
    const active = createBaselineStrategyProfile(now)
    const optimizer = createOptimizerState()
    const candidates = generateStrategyExperiments(optimizer, active, now)

    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.basedOn).toBe('death_loop')
    expect(candidates[0]?.profile.survival.lowHealthThreshold).toBeGreaterThan(active.survival.lowHealthThreshold)

    const evaluation = evaluateStrategyCandidate(candidates[0]!, active, optimizer, 120000)
    const { registry, cleanup } = createRegistry(now)
    try {
      const state = registry.sync(candidates, [evaluation], now)

      expect(state.selectedExperiment?.accepted).toBe(true)
      expect(state.active.id).toBe(candidates[0]?.profile.id)
      expect(state.lastPromotion?.basedOn).toBe('death_loop')
    }
    finally {
      cleanup()
    }
  })

  it('holds a candidate when the score delta is too small', () => {
    const now = Date.now()
    const active = createBaselineStrategyProfile(now)
    const optimizer = createOptimizerState({
      telemetry: {
        lifetime: {
          autonomyTicks: 4,
          recoveryTicks: 0,
          actionSuccesses: 0,
          actionFailures: 0,
          giveUps: 0,
          deaths: 0,
        },
        recent: {
          windowMs: 600000,
          autonomyTicks: 4,
          recoveryTicks: 0,
          actionSuccesses: 0,
          actionFailures: 0,
          giveUps: 0,
          deaths: 0,
          stalledTicks: 0,
          progressionMoments: 0,
        },
        reward: {
          survival: 20,
          progression: 20,
          reliabilityPenalty: 0,
          stagnationPenalty: 0,
          total: 40,
        },
        updatedAt: now,
      },
      failures: [{
        id: 'food_insecurity',
        priority: 'medium',
        occurrences: 1,
        confidence: 0.7,
        evidence: 'foodItems=0',
      }],
    })

    const [candidate] = generateStrategyExperiments(optimizer, active, now)
    const evaluation = evaluateStrategyCandidate(candidate!, active, optimizer, 120000)
    const { registry, cleanup } = createRegistry(now)
    try {
      const state = registry.sync([candidate!], [{ ...evaluation, accepted: false, scoreDelta: 0.5 }], now)

      expect(state.selectedExperiment?.accepted).toBe(false)
      expect(state.active.id).toBe(active.id)
    }
    finally {
      cleanup()
    }
  })

  it('persists promoted active strategy across registry restarts', () => {
    const now = Date.now()
    const tempDir = mkdtempSync(join(tmpdir(), 'airi-strategy-registry-'))
    const stateFile = join(tempDir, 'strategy-state.json')

    try {
      const active = createBaselineStrategyProfile(now)
      const optimizer = createOptimizerState()
      const [candidate] = generateStrategyExperiments(optimizer, active, now)
      const evaluation = evaluateStrategyCandidate(candidate!, active, optimizer, 120000)

      const firstRegistry = new StrategyRegistry(now, stateFile)
      const firstState = firstRegistry.sync([candidate!], [evaluation], now)
      expect(firstState.active.id).toBe(candidate?.profile.id)

      const secondRegistry = new StrategyRegistry(now + 1000, stateFile)
      const secondState = secondRegistry.getState()
      expect(secondState.active.id).toBe(candidate?.profile.id)
      expect(secondState.lastPromotion?.candidateId).toBe(candidate?.id)
    }
    finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
