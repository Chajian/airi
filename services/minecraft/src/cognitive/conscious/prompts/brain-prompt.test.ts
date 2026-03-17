import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { generateBrainSystemPrompt } from './brain-prompt'

describe('generateBrainSystemPrompt', () => {
  it('includes chat feedback loop guard guidance', () => {
    const prompt = generateBrainSystemPrompt([
      {
        name: 'chat',
        description: 'Send a chat message',
        execution: 'sync',
        schema: z.object({ message: z.string(), feedback: z.boolean().optional() }),
        perform: () => () => '',
      },
    ] as any)

    expect(prompt).toContain('Feedback Loop Guard')
    expect(prompt).toContain('chat->feedback->chat')
    expect(prompt).toContain('Query DSL')
    expect(prompt).toContain('Heuristic composition examples')
    expect(prompt).toContain('llmLog')
    expect(prompt).toContain('actionQueue')
    expect(prompt).toContain('1 executing + 4 pending')
    expect(prompt).toContain('Silent-eval pattern')
    expect(prompt).toContain('Value-first rule')
    expect(prompt).toContain('forget_conversation()')
    expect(prompt).toContain('setNoActionBudget(n)')
    expect(prompt).toContain('getNoActionBudget()')
    expect(prompt).toContain('noActionBudget')
    expect(prompt).toContain('errorBurstGuard')
    expect(prompt).toContain('mission')
    expect(prompt).toContain('base')
    expect(prompt).toContain('survival')
    expect(prompt).toContain('survival.recoveryPhase')
    expect(prompt).toContain('watchdog')
    expect(prompt).toContain('safety')
    expect(prompt).toContain('optimizer')
    expect(prompt).toContain('strategy')
    expect(prompt).toContain('mission.nextStep')
    expect(prompt).toContain('mission.templatePatternId')
    expect(prompt).toContain('mission.foodStrategyHint')
    expect(prompt).toContain('mission.suggestedActions')
    expect(prompt).toContain('mission.blockers.length > 0')
    expect(prompt).toContain('mission.recoveryHint')
    expect(prompt).toContain('optimizer.nextTask')
    expect(prompt).toContain('optimizer.strategies')
    expect(prompt).toContain('optimizer.templates')
    expect(prompt).toContain('unsafe_hunt_under_low_health')
    expect(prompt).toContain('food_search_dead_end')
    expect(prompt).toContain('farm_setup_low_roi')
    expect(prompt).toContain('strategy.selectedExperiment')
    expect(prompt).toContain('strategy.active.mission.foodBufferTarget')
    expect(prompt).toContain('survival.mode !== "stable"')
    expect(prompt).toContain('survival.recoveryPhase !== "none"')
    expect(prompt).toContain('base.isReady')
    expect(prompt).toContain('Deterministic recovery templates may override the normal mission template')
    expect(prompt).toContain('safety.status !== "safe"')
    expect(prompt).toContain('safety.deathLoopSuspected')
    expect(prompt).toContain('patterns.get(id)')
    expect(prompt).toContain('patterns.find(query)')
    expect(prompt).toContain('Never return function references as values')
    expect(prompt).toContain('query.inventory().summary()')
    expect(prompt).toContain('Default no-action follow-up budget is 3 and max is 8')
    expect(prompt).toContain('do not stay in repeated evaluation-only turns')
    expect(prompt).toContain('Error Burst Guard')
    expect(prompt).toContain('watchdog.status === "stuck"')
    expect(prompt).toContain('Default to independent movement')
    expect(prompt).toContain('Nearby players are context, not owners')
  })
})
