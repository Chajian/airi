import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { ActionError } from '../../utils/errors'
import { Brain } from './brain'

function createReflexSnapshot() {
  return {
    self: {
      health: 20,
      food: 20,
      holding: null,
      location: { x: 0, y: 64, z: 0 },
    },
    environment: {
      time: 'day',
      weather: 'clear',
      nearbyPlayers: [],
      nearbyEntities: [],
      lightLevel: 15,
    },
    social: {},
    threat: {},
    attention: {},
    autonomy: {
      followPlayer: null,
      followActive: false,
    },
  }
}

function createDeps(llmText: string) {
  const logger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withError: vi.fn(),
    withFields: vi.fn(),
  } as any
  logger.withError.mockReturnValue(logger)
  logger.withFields.mockReturnValue(logger)

  return {
    eventBus: { subscribe: vi.fn() },
    llmAgent: {
      callLLM: vi.fn(async () => ({ text: llmText, reasoning: '', usage: {} })),
    },
    logger,
    taskExecutor: {
      getAvailableActions: vi.fn(() => []),
      executeActionWithResult: vi.fn(async () => 'ok'),
      on: vi.fn(),
    },
    reflexManager: {
      getContextSnapshot: vi.fn(() => createReflexSnapshot()),
      clearFollowTarget: vi.fn(),
    },
  } as any
}

function createPerceptionEvent() {
  return {
    type: 'perception',
    payload: {
      type: 'chat_message',
      description: 'Chat from Alex: "hi"',
      sourceId: 'Alex',
      confidence: 1,
      timestamp: Date.now(),
      metadata: { username: 'Alex', message: 'hi' },
    },
    source: { type: 'minecraft', id: 'Alex' },
    timestamp: Date.now(),
  } as any
}

function createAsyncControlAction(name: string = 'goToPlayer') {
  return {
    name,
    description: `${name} action`,
    execution: 'async',
    schema: z.object({
      player_name: z.string(),
      closeness: z.number(),
    }),
    perform: () => async () => 'ok',
  } as any
}

function createReadonlyAction(name: string = 'querySnapshot') {
  return {
    name,
    description: `${name} action`,
    execution: 'sync',
    readonly: true,
    schema: z.object({}),
    perform: () => () => 'ok',
  } as any
}

function createGiveUpAction() {
  return {
    name: 'giveUp',
    description: 'Give up action',
    execution: 'sync',
    schema: z.object({
      reason: z.string(),
    }),
    perform: () => () => 'gave up',
  } as any
}

function createChatAction() {
  return {
    name: 'chat',
    description: 'Chat action',
    execution: 'sync',
    schema: z.object({
      message: z.string(),
      feedback: z.boolean().optional(),
    }),
    perform: () => () => 'chat sent',
  } as any
}

describe('brain no-action follow-up', () => {
  it('forgets conversation only', () => {
    const brain: any = new Brain(createDeps('await skip()'))
    brain.conversationHistory = [{ role: 'user', content: 'old' }]
    brain.lastLlmInputSnapshot = {
      systemPrompt: 'sys',
      userMessage: 'msg',
      messages: [],
      conversationHistory: [],
      updatedAt: Date.now(),
      attempt: 1,
    }
    brain.llmLogEntries = [{ id: 1, turnId: 1, kind: 'turn_input', timestamp: Date.now(), eventType: 'x', sourceType: 'x', sourceId: 'x', tags: [], text: 'x' }]

    const result = brain.forgetConversation()

    expect(result.ok).toBe(true)
    expect(result.cleared).toEqual(['conversationHistory', 'lastLlmInputSnapshot', 'contextHistory'])
    expect(brain.conversationHistory).toEqual([])
    expect(brain.lastLlmInputSnapshot).toBeNull()
    expect(brain.llmLogEntries).toHaveLength(1)
  })

  it('returns trailing expression values in debug repl scripts', async () => {
    const brain: any = new Brain(createDeps('await skip()'))

    const result = await brain.executeDebugRepl(`
const inv = [{ name: 'oak_sapling', count: 1 }]
inv;
`)

    expect(result.error).toBeUndefined()
    expect(result.returnValue).toContain('oak_sapling')
  })

  it('returns trailing expression values from single-line statements', async () => {
    const brain: any = new Brain(createDeps('await skip()'))

    const result = await brain.executeDebugRepl('const nearestLog = [{ name: "oak_log" }]; nearestLog')

    expect(result.error).toBeUndefined()
    expect(result.returnValue).toContain('oak_log')
  })

  it('queues budgeted synthetic follow-up on no-action result', async () => {
    const brain: any = new Brain(createDeps('1 + 1'))
    const enqueueSpy = vi.fn(async () => undefined)
    brain.enqueueEvent = enqueueSpy

    await brain.processEvent({} as any, createPerceptionEvent())

    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    const queuedEvent = (enqueueSpy.mock.calls[0] as any[])?.[1]
    expect(queuedEvent).toMatchObject({
      type: 'system_alert',
      source: { type: 'system', id: 'brain:no_action_followup' },
      payload: {
        reason: 'no_actions',
        returnValue: '2',
        noActionBudget: { remaining: 2, default: 3, max: 8 },
      },
    })
  })

  it('captures trailing expression return for llm multi-line scripts', async () => {
    const brain: any = new Brain(createDeps(`
const inv = [{ name: 'oak_sapling', count: 1 }]
inv;
`))
    const enqueueSpy = vi.fn(async () => undefined)
    brain.enqueueEvent = enqueueSpy

    await brain.processEvent({} as any, createPerceptionEvent())

    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    const queuedEvent = (enqueueSpy.mock.calls[0] as any[])?.[1]
    expect(queuedEvent?.payload?.returnValue).toContain('oak_sapling')
  })

  it('allows chained follow-up from follow-up event source while budget remains', async () => {
    const brain: any = new Brain(createDeps('1 + 1'))
    const enqueueSpy = vi.fn(async () => undefined)
    brain.enqueueEvent = enqueueSpy

    await brain.processEvent({} as any, {
      type: 'system_alert',
      payload: { reason: 'seed' },
      source: { type: 'system', id: 'brain:no_action_followup' },
      timestamp: Date.now(),
    })

    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    const queuedEvent = (enqueueSpy.mock.calls[0] as any[])?.[1]
    expect(queuedEvent?.source?.id).toBe('brain:no_action_followup')
  })

  it('blocks no-action follow-up when budget is exhausted and emits budget alert', async () => {
    const brain: any = new Brain(createDeps('1 + 1'))
    brain.setNoActionFollowupBudget(0)
    const enqueueSpy = vi.fn(async () => undefined)
    brain.enqueueEvent = enqueueSpy
    const bot = { bot: { chat: vi.fn() } }

    await brain.processEvent(bot as any, {
      type: 'system_alert',
      payload: { source: 'budget-test' },
      source: { type: 'system', id: 'budget-test' },
      timestamp: Date.now(),
    })

    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    const queuedEvent = (enqueueSpy.mock.calls[0] as any[])?.[1]
    expect(queuedEvent).toMatchObject({
      type: 'system_alert',
      source: { type: 'system', id: 'brain:no_action_budget' },
      payload: { reason: 'no_action_budget_exhausted' },
    })
    expect(bot.bot.chat).toHaveBeenCalledTimes(1)
  })

  it('resets no-action budget when player chat arrives', async () => {
    const brain: any = new Brain(createDeps('await skip()'))
    brain.setNoActionFollowupBudget(0)

    await brain.processEvent({} as any, createPerceptionEvent())

    expect(brain.getNoActionBudgetState()).toEqual({
      remaining: 3,
      default: 3,
      max: 8,
    })
  })

  it('does not queue follow-up when script uses skip()', async () => {
    const brain: any = new Brain(createDeps('await skip()'))
    const enqueueSpy = vi.fn(async () => undefined)
    brain.enqueueEvent = enqueueSpy

    await brain.processEvent({} as any, createPerceptionEvent())

    expect(enqueueSpy).not.toHaveBeenCalled()
  })

  it('suppresses llm turns while paused', async () => {
    const deps: any = createDeps('await chat("hi")')
    const brain: any = new Brain(deps)
    const enqueueSpy = vi.fn(async () => undefined)
    brain.enqueueEvent = enqueueSpy
    brain.setPaused(true)

    await brain.processEvent({} as any, createPerceptionEvent())

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    expect(enqueueSpy).not.toHaveBeenCalled()
  })

  it('auto-recovers from giveUp on autonomy tick after timeout', async () => {
    const deps: any = createDeps('await skip()')
    const brain: any = new Brain(deps)
    brain.givenUp = true
    brain.giveUpReason = 'stuck'
    brain.givenUpAt = Date.now() - 61000
    brain.missionManager.refresh = vi.fn(() => ({
      mission: {
        stage: 'explore_progression',
        objective: 'Explore.',
        reason: 'baseline ready',
        nextStepId: 'explore_progression',
        templatePatternId: null,
        nextStep: 'Explore safely.',
        blockers: [],
        suggestedActions: [{ tool: 'skip', reason: 'Observe first.' }],
        recoveryHint: 'Observe first.',
        inventory: {
          logs: 3,
          planks: 4,
          sticks: 2,
          craftingTables: 1,
          cobblestone: 8,
          furnaces: 1,
          rawIron: 0,
          ironIngots: 0,
          coal: 0,
          foodItems: 2,
          hasWoodenPickaxe: true,
          hasStonePickaxe: true,
          hasIronPickaxe: false,
        },
        lastProgressAt: Date.now(),
        lastProgressReason: 'startup',
        lastFailureReason: null,
        updatedAt: Date.now(),
      },
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: {
        status: 'safe',
        health: 20,
        food: 20,
        recentDamageTaken: null,
        recentDamageAgeMs: null,
        recentDeaths: 0,
        lastDeathAgeMs: null,
        deathLoopSuspected: false,
        reason: 'No immediate danger detected.',
        suggestedActions: [],
        shouldInterrupt: false,
        shouldPauseAutonomy: false,
        updatedAt: Date.now(),
      },
      optimizer: {
        telemetry: { reward: { total: 0 }, recent: { autonomyTicks: 0, actionFailures: 0, deaths: 0 } },
        failures: [],
        strategies: [],
        nextTask: null,
        templates: [],
        summary: 'none',
      },
      strategy: {
        baseline: null,
        active: {
          id: 'baseline:v1',
          version: 1,
          label: 'Baseline Survival Bootstrap',
          derivedFrom: null,
          createdAt: Date.now(),
          survival: {
            criticalHealthThreshold: 4,
            lowHealthThreshold: 8,
            recentDamageWindowMs: 15000,
            respawnRecoveryWindowMs: 20000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
          mission: {
            foodBufferTarget: 6,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          navigation: {
            watchdogStuckMsOverride: null,
            localScanRadius: 24,
            localSearchWaypoints: 4,
          },
        },
        candidates: [],
        selectedExperiment: null,
        lastPromotion: null,
        updatedAt: Date.now(),
      },
    }))
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: 0, y: 64, z: 0 },
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: 0, y: 64, z: 0 },
      isReady: true,
      hasBed: true,
      hasChest: true,
      hasFurnace: true,
      isNearBase: true,
      distanceToBase: 0,
      reason: 'ready',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'stable',
      priority: 'low',
      timePhase: 'day',
      nearbyHostiles: 0,
      shouldPauseMission: false,
      shouldReturnBase: false,
      shouldPauseAutonomy: false,
      reason: 'stable',
      suggestedTemplates: [],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())
    brain.missionManager.getMission = vi.fn(() => null)
    brain.missionManager.getSafety = vi.fn(() => ({
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'No immediate danger detected.',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }))

    await brain.processEvent({} as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(brain.givenUp).toBe(false)
    expect(brain.givenUpReason).toBeUndefined()
    expect(deps.llmAgent.callLLM).toHaveBeenCalledTimes(1)
  })

  it('keeps suppressing autonomy tick during giveUp before recovery timeout', async () => {
    const deps: any = createDeps('await skip()')
    const brain: any = new Brain(deps)
    brain.givenUp = true
    brain.giveUpReason = 'stuck'
    brain.givenUpAt = Date.now() - 1000

    await brain.processEvent({} as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(brain.givenUp).toBe(true)
    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
  })

  it('suppresses autonomy tick while a control action is still executing', async () => {
    const deps: any = createDeps('await skip()')
    const brain: any = new Brain(deps)
    brain.activeControlAction = {
      id: 1,
      action: { tool: 'goToCoordinate', params: { x: 1, y: 64, z: 1, closeness: 2 } },
      sourceTurnId: 1,
      state: 'executing',
      enqueuedAt: Date.now() - 2000,
      startedAt: Date.now() - 1500,
    }

    await brain.processEvent({} as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    const suppressed = brain.getLlmLogs().find((entry: any) =>
      entry.sourceId === 'autonomy:tick'
      && entry.text.includes('control_action_executing'),
    )
    expect(suppressed).toBeTruthy()
  })

  it('clears lingering follow mode on autonomy tick before planning', async () => {
    const deps: any = createDeps('await skip()')
    const brain: any = new Brain(deps)

    await brain.processEvent({} as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.reflexManager.clearFollowTarget).toHaveBeenCalledTimes(1)
  })

  it('blocks followPlayer during non-explicit player chat to preserve independence', async () => {
    const deps: any = createDeps('await followPlayer({ player_name: "Alex", follow_dist: 2 })')
    deps.taskExecutor.getAvailableActions = vi.fn(() => [{
      name: 'followPlayer',
      description: 'followPlayer action',
      execution: 'sync',
      readonly: true,
      schema: z.object({
        player_name: z.string(),
        follow_dist: z.number(),
      }),
      perform: () => () => 'ok',
    }])
    deps.taskExecutor.executeActionWithResult = vi.fn(async () => 'ok')

    const brain: any = new Brain(deps)
    await brain.processEvent({} as any, createPerceptionEvent())

    expect(deps.taskExecutor.executeActionWithResult).not.toHaveBeenCalled()
  })

  it('allows followPlayer only after an explicit follow request from a player', async () => {
    const deps: any = createDeps('await followPlayer({ player_name: "Alex", follow_dist: 2 })')
    deps.taskExecutor.getAvailableActions = vi.fn(() => [{
      name: 'followPlayer',
      description: 'followPlayer action',
      execution: 'sync',
      readonly: true,
      schema: z.object({
        player_name: z.string(),
        follow_dist: z.number(),
      }),
      perform: () => () => 'ok',
    }])
    deps.taskExecutor.executeActionWithResult = vi.fn(async () => 'ok')

    const brain: any = new Brain(deps)
    await brain.processEvent({} as any, {
      type: 'perception',
      payload: {
        type: 'chat_message',
        description: 'Chat from Alex: "follow me"',
        sourceId: 'Alex',
        confidence: 1,
        timestamp: Date.now(),
        metadata: { username: 'Alex', message: 'follow me' },
      },
      source: { type: 'minecraft', id: 'Alex' },
      timestamp: Date.now(),
    })

    expect(deps.taskExecutor.executeActionWithResult).toHaveBeenCalledWith({
      tool: 'followPlayer',
      params: { player_name: 'Alex', follow_dist: 2 },
    })
  })

  it('suppresses autonomy tick when bot is disconnected', async () => {
    const deps: any = createDeps('await skip()')
    const brain: any = new Brain(deps)

    await brain.processEvent({ ready: true, bot: {} } as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    const suppressed = brain.getLlmLogs().find((entry: any) =>
      entry.sourceId === 'autonomy:tick'
      && entry.text.includes('disconnected'),
    )
    expect(suppressed).toBeTruthy()
  })

  it('refreshes reflex context before debug perception injection', async () => {
    const deps: any = createDeps('await skip()')
    deps.reflexManager.refreshFromBotState = vi.fn()
    const brain: any = new Brain(deps)
    brain.runtimeMineflayer = {} as any
    brain.enqueueEvent = vi.fn(async () => undefined)

    await brain.injectDebugEvent(createPerceptionEvent())

    expect(deps.reflexManager.refreshFromBotState).toHaveBeenCalledTimes(1)
    expect(brain.enqueueEvent).toHaveBeenCalledTimes(1)
  })

  it('activates error-burst guard and enqueues guard alert after repeated errors', async () => {
    const brain: any = new Brain(createDeps('const broken = ;'))
    const enqueueSpy = vi.fn(async () => undefined)
    brain.enqueueEvent = enqueueSpy

    await brain.processEvent({} as any, createPerceptionEvent())
    await brain.processEvent({} as any, createPerceptionEvent())
    await brain.processEvent({} as any, createPerceptionEvent())

    const guardEvent = enqueueSpy.mock.calls
      .map((call: any[]) => call[1])
      .find((event: any) => event?.source?.id === 'brain:error_burst_guard')

    expect(guardEvent).toMatchObject({
      type: 'system_alert',
      source: { type: 'system', id: 'brain:error_burst_guard' },
      payload: {
        reason: 'error_burst_guard',
        threshold: 3,
        windowTurns: 5,
      },
    })
    expect(brain.errorBurstGuardState?.errorTurnCount).toBeGreaterThanOrEqual(3)
  })

  it('suppresses error-burst guard for recoverable collect_logs navigation failures', () => {
    const brain: any = new Brain(createDeps('await skip()'))
    brain.missionManager.getMission = vi.fn(() => ({
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
    }))

    for (const turnId of [1, 2, 3]) {
      brain.llmLogEntries.push({
        id: turnId * 10,
        turnId,
        kind: 'turn_input',
        eventType: 'feedback',
        sourceType: 'system',
        sourceId: 'executor',
        tags: [],
        text: 'turn input',
        timestamp: Date.now(),
      })
      brain.llmLogEntries.push({
        id: turnId * 10 + 1,
        turnId,
        kind: 'feedback',
        eventType: 'feedback',
        sourceType: 'system',
        sourceId: 'executor',
        tags: ['feedback', 'error', 'goToCoordinate'],
        text: turnId === 3
          ? 'Action failed: goToCoordinate: Bot stagnated for 15s without meaningful movement [reason=stagnation]'
          : 'Action failed: goToCoordinate: Pathfinding computation timed out (A* could not find a path in time) [reason=noPath]',
        timestamp: Date.now(),
      })
    }

    brain.maybeActivateErrorBurstGuard({} as any, createFeedbackEvent(), 4)

    expect(brain.errorBurstGuardState).toBeNull()
    expect(brain.llmLogEntries.some((entry: any) => entry.tags?.includes('recoverable_log_search'))).toBe(true)
  })

  it('suppresses error-burst guard for recoverable collect_logs gatherWood failures', () => {
    const brain: any = new Brain(createDeps('await skip()'))
    brain.missionManager.getMission = vi.fn(() => ({
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
    }))

    for (const turnId of [1, 2, 3]) {
      brain.llmLogEntries.push({
        id: turnId * 10,
        turnId,
        kind: 'turn_input',
        eventType: 'feedback',
        sourceType: 'system',
        sourceId: 'executor',
        tags: [],
        text: 'turn input',
        timestamp: Date.now(),
      })
      brain.llmLogEntries.push({
        id: turnId * 10 + 1,
        turnId,
        kind: 'feedback',
        eventType: 'feedback',
        sourceType: 'system',
        sourceId: 'executor',
        tags: ['feedback', 'error', 'gatherWood'],
        text: 'Action failed: gatherWood: Could not gather wood from any reachable nearby tree',
        timestamp: Date.now(),
      })
    }

    brain.maybeActivateErrorBurstGuard({} as any, createFeedbackEvent(), 4)

    expect(brain.errorBurstGuardState).toBeNull()
    expect(brain.llmLogEntries.some((entry: any) => entry.tags?.includes('recoverable_log_search'))).toBe(true)
  })

  it('suppresses error-burst guard for recoverable early bootstrap crafting failures', () => {
    const brain: any = new Brain(createDeps('await skip()'))
    brain.missionManager.getMission = vi.fn(() => ({
      stage: 'gather_wood',
      nextStepId: 'craft_planks',
      templatePatternId: 'craft.planks_from_logs',
    }))

    for (const turnId of [1, 2, 3]) {
      brain.llmLogEntries.push({
        id: turnId * 10,
        turnId,
        kind: 'turn_input',
        eventType: 'feedback',
        sourceType: 'system',
        sourceId: 'executor',
        tags: [],
        text: 'turn input',
        timestamp: Date.now(),
      })
      brain.llmLogEntries.push({
        id: turnId * 10 + 1,
        turnId,
        kind: 'feedback',
        eventType: 'feedback',
        sourceType: 'system',
        sourceId: 'executor',
        tags: ['feedback', 'error', 'collectBlocks'],
        text: 'Action failed: collectBlocks: Could not craft any pickaxe while trying to collect stone',
        timestamp: Date.now(),
      })
    }

    brain.maybeActivateErrorBurstGuard({} as any, createFeedbackEvent(), 4)

    expect(brain.errorBurstGuardState).toBeNull()
    expect(brain.llmLogEntries.some((entry: any) => entry.tags?.includes('recoverable_bootstrap_crafting'))).toBe(true)
  })

  it('includes mandatory give-up and chat instructions when error-burst guard is active', () => {
    const brain: any = new Brain(createDeps('await skip()'))
    brain.errorBurstGuardState = {
      threshold: 3,
      windowTurns: 5,
      errorTurnCount: 3,
      recentTurnIds: [7, 6, 5, 4, 3],
      recentErrorSummary: ['turn=7 repl_error: parse failed'],
      triggeredAtTurnId: 8,
    }

    const message = brain.buildUserMessage(
      createPerceptionEvent(),
      '[PERCEPTION] Self: healthy\nEnvironment: clear',
    )

    expect(message).toContain('[ERROR_BURST_GUARD] active')
    expect(message).toContain('await giveUp({ reason: "..."')
    expect(message).toContain('await chat({ message: "..."')
  })

  it('renders feedback success messages even when result is undefined', () => {
    const brain: any = new Brain(createDeps('await skip()'))

    const message = brain.buildUserMessage({
      type: 'feedback',
      payload: {
        status: 'success',
        action: { tool: 'goToCoordinate', params: {} },
        result: undefined,
      },
      source: { type: 'system', id: 'executor' },
      timestamp: Date.now(),
    }, '[PERCEPTION] Self: healthy\nEnvironment: clear')

    expect(message).toContain('[FEEDBACK] goToCoordinate: Success.')
  })

  it('includes structured mission guidance in the user message', () => {
    const brain: any = new Brain(createDeps('await skip()'))
    brain.missionManager.getMission = vi.fn(() => ({
      stage: 'smelt_iron',
      objective: 'Convert raw iron into usable ingots.',
      reason: 'raw_iron=3, iron_ingot=0, coal=2, furnace=1',
      nextStepId: 'smelt_raw_iron',
      templatePatternId: 'resource.collect_cobblestone_local_scan',
      nextStep: 'Smelt raw iron into at least 3 iron ingots.',
      blockers: ['Furnace is currently occupied.'],
      suggestedActions: [
        { tool: 'clearFurnace', reason: 'Recover from a blocked furnace first.' },
        { tool: 'smeltItem', reason: 'Smelt the iron once the furnace is free.' },
      ],
      recoveryHint: 'Clear the furnace before retrying smeltItem.',
      inventory: {
        logs: 2,
        planks: 8,
        sticks: 4,
        craftingTables: 1,
        cobblestone: 12,
        furnaces: 1,
        rawIron: 3,
        ironIngots: 0,
        coal: 2,
        foodItems: 5,
        hasWoodenPickaxe: true,
        hasStonePickaxe: true,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now() - 5000,
      lastProgressReason: 'action:collectBlocks',
      lastFailureReason: 'smeltItem: furnace busy',
      updatedAt: Date.now(),
    }))
    brain.missionManager.getWatchdog = vi.fn(() => ({
      status: 'idle',
      idleForMs: 5000,
      queueStalled: false,
      executingTool: null,
      executingForMs: null,
      stuckCount: 0,
      reason: 'Progress is slow.',
      shouldInterrupt: false,
      updatedAt: Date.now(),
    }))
    brain.missionManager.getStrategy = vi.fn(() => ({
      baseline: {
        id: 'baseline:v1',
        version: 1,
        label: 'Baseline Survival Bootstrap',
        derivedFrom: null,
        createdAt: Date.now(),
        survival: {
          criticalHealthThreshold: 4,
          lowHealthThreshold: 8,
          recentDamageWindowMs: 15000,
          respawnRecoveryWindowMs: 20000,
          deathLoopWindowMs: 90000,
          deathLoopThreshold: 2,
        },
        mission: {
          foodBufferTarget: 6,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        navigation: {
          watchdogStuckMsOverride: null,
          localScanRadius: 24,
          localSearchWaypoints: 4,
        },
      },
      active: {
        id: 'food_insecurity:candidate:v2',
        version: 2,
        label: 'food_insecurity adaptive profile',
        derivedFrom: 'baseline:v1',
        createdAt: Date.now(),
        survival: {
          criticalHealthThreshold: 4,
          lowHealthThreshold: 9,
          recentDamageWindowMs: 15000,
          respawnRecoveryWindowMs: 20000,
          deathLoopWindowMs: 90000,
          deathLoopThreshold: 2,
        },
        mission: {
          foodBufferTarget: 10,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        navigation: {
          watchdogStuckMsOverride: null,
          localScanRadius: 24,
          localSearchWaypoints: 4,
        },
      },
      candidates: [{
        id: 'food_insecurity:v2',
        label: 'food_insecurity recovery',
        basedOn: 'food_insecurity',
        focusArea: 'resource',
        rationale: 'foodItems=0',
        diff: ['foodBufferTarget: 6 -> 10'],
        score: 12,
        scoreDelta: 4,
        accepted: true,
      }],
      selectedExperiment: {
        id: 'food_insecurity:v2',
        label: 'food_insecurity recovery',
        basedOn: 'food_insecurity',
        focusArea: 'resource',
        rationale: 'foodItems=0',
        diff: ['foodBufferTarget: 6 -> 10'],
        score: 12,
        scoreDelta: 4,
        accepted: true,
      },
      lastPromotion: null,
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => ({
      anchor: { x: 0, y: 64, z: 0 },
      bedPos: { x: 0, y: 64, z: 0 },
      chestPos: { x: 1, y: 64, z: 0 },
      furnacePos: { x: -1, y: 64, z: 0 },
      lastSafePos: { x: 0, y: 64, z: 0 },
      isReady: true,
      hasBed: true,
      hasChest: true,
      hasFurnace: true,
      isNearBase: true,
      distanceToBase: 0,
      reason: 'Base ready.',
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => ({
      mode: 'stable',
      priority: 'low',
      timePhase: 'day',
      nearbyHostiles: 0,
      shouldPauseMission: false,
      shouldReturnBase: false,
      shouldPauseAutonomy: false,
      reason: 'No immediate survival pressure.',
      suggestedTemplates: [],
      updatedAt: Date.now(),
    }))

    const message = brain.buildUserMessage(
      createPerceptionEvent(),
      '[PERCEPTION] Self: healthy\nEnvironment: clear',
    )

    expect(message).toContain('[MISSION] stage=smelt_iron')
    expect(message).toContain('nextStep=smelt_raw_iron')
    expect(message).toContain('templatePatternId=resource.collect_cobblestone_local_scan')
    expect(message).toContain('[MISSION] blockers=Furnace is currently occupied.')
    expect(message).toContain('suggestedActions=clearFurnace:Recover from a blocked furnace first.')
    expect(message).toContain('[MISSION] recoveryHint=Clear the furnace before retrying smeltItem.')
    expect(message).toContain('[BASE] ready=true')
    expect(message).toContain('[SURVIVAL] mode=stable')
    expect(message).toContain('[OPTIMIZER] reward=')
    expect(message).toContain('[STRATEGY] active=food_insecurity:candidate:v2')
    expect(message).toContain('foodBuffer=10')
  })

  it('suppresses autonomy tick when safety pause has no deterministic recovery template', async () => {
    const deps: any = createDeps('await skip()')
    const brain: any = new Brain(deps)
    brain.missionManager.refresh = vi.fn(() => ({
      mission: {
        stage: 'survive',
        objective: 'Recover.',
        reason: 'health=3',
        nextStepId: 'eat_food',
        templatePatternId: null,
        nextStep: 'Eat immediately.',
        blockers: [],
        suggestedActions: [{ tool: 'consume', reason: 'Recover health.' }],
        recoveryHint: 'Stop taking damage first.',
        inventory: {
          logs: 0,
          planks: 0,
          sticks: 0,
          craftingTables: 0,
          cobblestone: 0,
          furnaces: 0,
          rawIron: 0,
          ironIngots: 0,
          coal: 0,
          foodItems: 1,
          hasWoodenPickaxe: false,
          hasStonePickaxe: false,
          hasIronPickaxe: false,
        },
        lastProgressAt: Date.now(),
        lastProgressReason: 'startup',
        lastFailureReason: null,
        updatedAt: Date.now(),
      },
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: {
        status: 'recovering',
        health: 20,
        food: 20,
        recentDamageTaken: null,
        recentDamageAgeMs: null,
        recentDeaths: 0,
        lastDeathAgeMs: 5000,
        deathLoopSuspected: false,
        reason: 'Recently respawned.',
        suggestedActions: [{ tool: 'skip', reason: 'Pause autonomy.' }],
        shouldInterrupt: false,
        shouldPauseAutonomy: true,
        updatedAt: Date.now(),
      },
      optimizer: {
        telemetry: { reward: { total: 0 }, recent: { autonomyTicks: 0, actionFailures: 0, deaths: 0 } },
        failures: [],
        strategies: [],
        nextTask: null,
        templates: [],
        summary: 'none',
      },
      strategy: {
        active: {
          id: 'baseline:v1',
          version: 1,
          label: 'Baseline Survival Bootstrap',
          derivedFrom: null,
          createdAt: Date.now(),
          survival: {
            criticalHealthThreshold: 4,
            lowHealthThreshold: 8,
            recentDamageWindowMs: 15000,
            respawnRecoveryWindowMs: 20000,
            deathLoopWindowMs: 90000,
            deathLoopThreshold: 2,
          },
          mission: {
            foodBufferTarget: 6,
            plankTarget: 4,
            stickTarget: 2,
            cobblestoneForStonePickaxe: 3,
            cobblestoneForFurnace: 8,
            ironIngotTarget: 3,
          },
          navigation: {
            watchdogStuckMsOverride: null,
            localScanRadius: 24,
            localSearchWaypoints: 4,
          },
        },
        candidates: [],
        selectedExperiment: null,
        lastPromotion: null,
        baseline: null,
        updatedAt: Date.now(),
      },
    }))
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: 0, y: 64, z: 0 },
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: 0, y: 64, z: 0 },
      isReady: true,
      hasBed: false,
      hasChest: false,
      hasFurnace: false,
      isNearBase: true,
      distanceToBase: 0,
      reason: 'ready',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'stable',
      priority: 'low',
      timePhase: 'day',
      nearbyHostiles: 0,
      shouldPauseMission: false,
      shouldReturnBase: false,
      shouldPauseAutonomy: false,
      reason: 'stable',
      suggestedTemplates: [],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())

    await brain.processEvent({ interrupt: vi.fn() } as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
  })

  it('uses deterministic recovery template instead of suppressing autonomy tick during death-loop pressure', async () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    const missionState = {
      stage: 'survive',
      objective: 'Recover.',
      reason: 'death loop suspected',
      nextStepId: 'collect_food',
      templatePatternId: 'resource.collect_food_local_scan',
      nextStep: 'Recover before normal progression.',
      blockers: [],
      suggestedActions: [{ tool: 'skip', reason: 'Pause.' }],
      recoveryHint: 'Recover first.',
      inventory: {
        logs: 0,
        planks: 0,
        sticks: 0,
        craftingTables: 0,
        cobblestone: 0,
        furnaces: 0,
        rawIron: 0,
        ironIngots: 0,
        coal: 0,
        foodItems: 0,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now(),
      lastProgressReason: 'startup',
      lastFailureReason: null,
      updatedAt: Date.now(),
    }
    const safetyState = {
      status: 'critical',
      health: 6,
      food: 12,
      recentDamageTaken: 4,
      recentDamageAgeMs: 800,
      recentDeaths: 2,
      lastDeathAgeMs: 3000,
      deathLoopSuspected: true,
      reason: 'Repeated deaths detected.',
      suggestedActions: [{ tool: 'skip', reason: 'Pause autonomy.' }],
      shouldInterrupt: false,
      shouldPauseAutonomy: true,
      updatedAt: Date.now(),
    }
    const strategyState = {
      baseline: null,
      active: {
        id: 'death_loop:candidate:v2',
        version: 2,
        label: 'death_loop adaptive profile',
        derivedFrom: 'baseline:v1',
        createdAt: Date.now(),
        survival: {
          criticalHealthThreshold: 6,
          lowHealthThreshold: 12,
          recentDamageWindowMs: 25000,
          respawnRecoveryWindowMs: 35000,
          deathLoopWindowMs: 90000,
          deathLoopThreshold: 2,
        },
        mission: {
          foodBufferTarget: 10,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        navigation: {
          watchdogStuckMsOverride: 90000,
          localScanRadius: 24,
          localSearchWaypoints: 3,
        },
      },
      candidates: [],
      selectedExperiment: {
        id: 'death_loop:v2',
        label: 'death_loop recovery',
        basedOn: 'death_loop',
        focusArea: 'survival',
        rationale: 'Repeated deaths detected.',
        diff: ['foodBufferTarget: 6 -> 10'],
        score: 10,
        scoreDelta: 4,
        accepted: true,
      },
      lastPromotion: null,
      updatedAt: Date.now(),
    }
    brain.missionManager.refresh = vi.fn(() => ({
      mission: missionState,
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: safetyState,
      optimizer: {
        telemetry: { reward: { total: -20 }, recent: { autonomyTicks: 2, actionFailures: 0, deaths: 2 } },
        failures: [{ id: 'death_loop' }],
        strategies: [],
        nextTask: null,
        templates: [],
        summary: 'death loop',
      },
      strategy: strategyState,
    }))
    brain.missionManager.getMission = vi.fn(() => missionState)
    brain.missionManager.getSafety = vi.fn(() => safetyState)
    brain.missionManager.getOptimizer = vi.fn(() => ({
      telemetry: { reward: { total: -20 }, recent: { autonomyTicks: 2, actionFailures: 0, deaths: 2 } },
      failures: [{ id: 'death_loop', priority: 'critical', occurrences: 2 }],
      strategies: [],
      nextTask: null,
      templates: [],
      summary: 'death loop',
    }))
    brain.missionManager.getStrategy = vi.fn(() => strategyState)
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: 10, y: 64, z: 10 },
      bedPos: { x: 10, y: 64, z: 10 },
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: 10, y: 64, z: 10 },
      isReady: false,
      hasBed: true,
      hasChest: false,
      hasFurnace: false,
      isNearBase: false,
      distanceToBase: 12,
      reason: 'anchor known',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'death_loop_recovery',
      priority: 'critical',
      timePhase: 'day',
      nearbyHostiles: 2,
      shouldPauseMission: true,
      shouldReturnBase: true,
      shouldPauseAutonomy: false,
      reason: 'Repeated deaths detected.',
      suggestedTemplates: ['survival.death_loop_stabilize', 'survival.cover_heal_recover'],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())
    brain.patternRuntime.get = vi.fn((id: string) => id === 'survival.death_loop_stabilize'
      ? {
          id: 'survival.death_loop_stabilize',
          title: 'Death loop stabilize',
          intent: 'Test template',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : null)

    await brain.processEvent({ interrupt: vi.fn() } as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('survival.death_loop_stabilize')
  })

  it('uses deterministic recovery template for saliency_high damage perception signals', async () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    const safeState = {
      status: 'recovering',
      health: 12,
      food: 20,
      recentDamageTaken: 8,
      recentDamageAgeMs: 10,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'Recent damage 10ms ago.',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }
    const missionState = {
      stage: 'gather_wood',
      objective: 'Collect nearby logs and convert some into planks.',
      reason: 'No wood reserves or pickaxe available.',
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
      nextStep: 'Collect at least 3 nearby logs so crafting can start.',
      blockers: [],
      suggestedActions: [{ tool: 'collectBlocks', reason: 'Primary early-game resource collection for wood.' }],
      recoveryHint: 'Stay near the spawn area.',
      inventory: {
        logs: 0,
        planks: 0,
        sticks: 0,
        craftingTables: 0,
        cobblestone: 0,
        furnaces: 0,
        rawIron: 0,
        ironIngots: 0,
        coal: 0,
        foodItems: 0,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now(),
      lastProgressReason: 'startup',
      lastFailureReason: null,
      updatedAt: Date.now(),
    }
    brain.missionManager.refresh = vi.fn(() => ({
      mission: missionState,
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: safeState,
    }))
    brain.missionManager.getMission = vi.fn(() => missionState)
    brain.missionManager.getSafety = vi.fn(() => safeState)
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: -3, y: 75, z: 3 },
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: -3, y: 75, z: 3 },
      isReady: false,
      hasBed: false,
      hasChest: false,
      hasFurnace: false,
      isNearBase: false,
      distanceToBase: 10,
      reason: 'Base infrastructure incomplete.',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'injured',
      priority: 'high',
      timePhase: 'day',
      nearbyHostiles: 0,
      shouldPauseMission: true,
      shouldReturnBase: true,
      shouldPauseAutonomy: false,
      reason: 'Recent damage 10ms ago.',
      suggestedTemplates: ['survival.return_to_safe_base', 'survival.cover_heal_recover'],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())
    brain.patternRuntime.get = vi.fn((id: string) => id === 'survival.return_to_safe_base'
      ? {
          id: 'survival.return_to_safe_base',
          title: 'Return to base',
          intent: 'Test template',
          whenToUse: [],
          steps: [],
          code: 'await goToCoordinate({ x: base.anchor.x, y: base.anchor.y, z: base.anchor.z, closeness: 3 })',
          tags: [],
        }
      : null)

    await brain.processEvent({
      interrupt: vi.fn(),
      bot: {
        inventory: {
          items: () => [],
        },
      },
    } as any, {
      type: 'perception',
      payload: {
        type: 'saliency_high',
        description: 'Taken damage (amount=8, cause=player).',
      },
      source: { type: 'system', id: 'reflex' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('survival.return_to_safe_base')
  })

  it('uses deterministic backoff when the log-scan mission template is repeatedly failing', async () => {
    const deps: any = createDeps('await skip()')
    const brain: any = new Brain(deps)
    const safeState = {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'No immediate danger detected.',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }
    const missionState = {
      stage: 'gather_wood',
      objective: 'Collect nearby logs.',
      reason: 'Need logs.',
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
      nextStep: 'Collect logs.',
      blockers: [],
      suggestedActions: [{ tool: 'collectBlocks', reason: 'Get logs.' }],
      recoveryHint: 'Stay local.',
      inventory: {
        logs: 0,
        planks: 0,
        sticks: 0,
        craftingTables: 0,
        cobblestone: 0,
        furnaces: 0,
        rawIron: 0,
        ironIngots: 0,
        coal: 0,
        foodItems: 2,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now(),
      lastProgressReason: 'startup',
      lastFailureReason: 'collectBlocks: No block found',
      updatedAt: Date.now(),
    }
    const optimizerState = {
      telemetry: { reward: { total: -5 }, recent: { autonomyTicks: 3, actionFailures: 2, deaths: 0 } },
      failures: [{ id: 'resource_scan_dead_end', priority: 'medium', occurrences: 2 }],
      strategies: [],
      nextTask: null,
      templates: [{
        patternId: 'resource.collect_logs_local_scan',
        runs: 2,
        successes: 0,
        failures: 2,
        neutral: 0,
        successRate: 0,
        lastOutcome: 'failure',
        lastDetail: 'collectBlocks: No block found',
        lastRunAt: Date.now(),
      }],
      summary: 'logs template is failing',
    }
    const strategyState = {
      baseline: null,
      active: {
        id: 'baseline:v1',
        version: 1,
        label: 'Baseline Survival Bootstrap',
        derivedFrom: null,
        createdAt: Date.now(),
        survival: {
          criticalHealthThreshold: 4,
          lowHealthThreshold: 8,
          recentDamageWindowMs: 15000,
          respawnRecoveryWindowMs: 20000,
          deathLoopWindowMs: 90000,
          deathLoopThreshold: 2,
        },
        mission: {
          foodBufferTarget: 6,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        navigation: {
          watchdogStuckMsOverride: null,
          localScanRadius: 24,
          localSearchWaypoints: 4,
        },
      },
      candidates: [],
      selectedExperiment: null,
      lastPromotion: null,
      updatedAt: Date.now(),
    }
    brain.missionManager.refresh = vi.fn(() => ({
      mission: missionState,
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: safeState,
      optimizer: optimizerState,
      strategy: strategyState,
    }))
    brain.missionManager.getMission = vi.fn(() => missionState)
    brain.missionManager.getSafety = vi.fn(() => safeState)
    brain.missionManager.getOptimizer = vi.fn(() => optimizerState)
    brain.missionManager.getStrategy = vi.fn(() => strategyState)
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: 0, y: 64, z: 0 },
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: 0, y: 64, z: 0 },
      isReady: true,
      hasBed: false,
      hasChest: false,
      hasFurnace: false,
      isNearBase: true,
      distanceToBase: 0,
      reason: 'ready',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'stable',
      priority: 'low',
      timePhase: 'day',
      nearbyHostiles: 0,
      shouldPauseMission: false,
      shouldReturnBase: false,
      shouldPauseAutonomy: false,
      reason: 'stable',
      suggestedTemplates: [],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())
    brain.patternRuntime.get = vi.fn((id: string) => id === 'resource.log_search_backoff'
      ? {
          id: 'resource.log_search_backoff',
          code: 'await skip()',
        }
      : null)

    await brain.processEvent({ interrupt: vi.fn() } as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('resource.log_search_backoff')
  })

  it('switches to deterministic log-search backoff immediately after a collect_logs noPath failure', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'resource.log_search_backoff'
      ? {
          id: 'resource.log_search_backoff',
          title: 'Backoff',
          intent: 'Recover from local dead end',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : id === 'resource.collect_logs_local_scan'
        ? {
            id: 'resource.collect_logs_local_scan',
            title: 'Collect logs',
            intent: 'Collect logs',
            whenToUse: [],
            steps: [],
            code: 'await goToCoordinate({ x: 0, y: 64, z: 0, closeness: 2 })',
            tags: [],
          }
        : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        nextStepId: 'collect_logs',
        templatePatternId: 'resource.collect_logs_local_scan',
        lastFailureReason: 'goToCoordinate: No path to the goal [reason=noPath]',
      },
      base: {
        anchor: { x: 0, y: 64, z: 0 },
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        isReady: false,
      },
      survival: {
        mode: 'stable',
        suggestedTemplates: [],
        shouldReturnBase: false,
      },
      safety: {
        status: 'safe',
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      optimizer: {
        failures: [],
        templates: [],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('resource.log_search_backoff')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('resource.log_search_backoff')
  })

  it('switches to deterministic log-search backoff after a collectBlocks resource miss', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'resource.log_search_backoff'
      ? {
          id: 'resource.log_search_backoff',
          title: 'Backoff',
          intent: 'Recover from local dead end',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : id === 'resource.collect_logs_local_scan'
        ? {
            id: 'resource.collect_logs_local_scan',
            title: 'Collect logs',
            intent: 'Collect logs',
            whenToUse: [],
            steps: [],
            code: 'await collectBlocks({ type: "oak_log", num: 3 })',
            tags: [],
          }
        : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        nextStepId: 'collect_logs',
        templatePatternId: 'resource.collect_logs_local_scan',
        lastFailureReason: 'collectBlocks: Failed to collect any oak_log',
      },
      base: {
        anchor: { x: 0, y: 64, z: 0 },
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        isReady: false,
      },
      survival: {
        mode: 'stable',
        suggestedTemplates: [],
        shouldReturnBase: false,
      },
      safety: {
        status: 'safe',
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      optimizer: {
        failures: [],
        templates: [],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('resource.log_search_backoff')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('resource.log_search_backoff')
  })

  it('prioritizes log-search backoff over a successful mission template when the watchdog is stuck', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'resource.log_search_backoff'
      ? {
          id: 'resource.log_search_backoff',
          title: 'Backoff',
          intent: 'Recover from stuck log search',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : id === 'resource.collect_logs_local_scan'
        ? {
            id: 'resource.collect_logs_local_scan',
            title: 'Collect logs',
            intent: 'Collect logs',
            whenToUse: [],
            steps: [],
            code: 'await collectBlocks({ type: "oak_log", num: 3 })',
            tags: [],
          }
        : id === 'survival.return_to_safe_base'
          ? {
              id: 'survival.return_to_safe_base',
              title: 'Return base',
              intent: 'Return to base',
              whenToUse: [],
              steps: [],
              code: 'await goToCoordinate({ x: base.anchor.x, y: base.anchor.y, z: base.anchor.z, closeness: 3 })',
              tags: [],
            }
          : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        nextStepId: 'collect_logs',
        templatePatternId: 'resource.collect_logs_local_scan',
        lastFailureReason: 'collectBlocks: Failed to collect any oak_log',
      },
      base: {
        anchor: { x: 0, y: 64, z: 0 },
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        isReady: false,
      },
      survival: {
        mode: 'return_to_base',
        suggestedTemplates: ['survival.return_to_safe_base'],
        shouldReturnBase: true,
      },
      safety: {
        status: 'safe',
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      watchdog: {
        status: 'stuck',
        queueStalled: true,
      },
      optimizer: {
        failures: [{ id: 'action_timeout' }],
        templates: [{
          patternId: 'resource.collect_logs_local_scan',
          runs: 6,
          successes: 5,
          failures: 1,
          neutral: 0,
          successRate: 0.83,
          lastOutcome: 'success',
        }],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('resource.log_search_backoff')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('resource.log_search_backoff')
  })

  it('returns to the mission template after log-search backoff cleared the active failure', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'resource.collect_logs_local_scan'
      ? {
          id: 'resource.collect_logs_local_scan',
          title: 'Collect logs',
          intent: 'Collect logs',
          whenToUse: [],
          steps: [],
          code: 'await goToCoordinate({ x: 0, y: 64, z: 0, closeness: 2 })',
          tags: [],
        }
      : id === 'resource.log_search_backoff'
        ? {
            id: 'resource.log_search_backoff',
            title: 'Backoff',
            intent: 'Recover from local dead end',
            whenToUse: [],
            steps: [],
            code: 'await skip()',
            tags: [],
          }
        : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        nextStepId: 'collect_logs',
        templatePatternId: 'resource.collect_logs_local_scan',
        lastFailureReason: null,
      },
      base: {
        anchor: { x: 0, y: 64, z: 0 },
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        isReady: false,
      },
      survival: {
        mode: 'stable',
        suggestedTemplates: [],
        shouldReturnBase: false,
      },
      safety: {
        status: 'safe',
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      optimizer: {
        failures: [{ id: 'resource_scan_dead_end' }],
        templates: [],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('resource.collect_logs_local_scan')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('resource.collect_logs_local_scan')
  })

  it('suppresses hunt-driven food scans when unsafe hunt pressure is active', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'survival.cover_heal_recover'
      ? {
          id: 'survival.cover_heal_recover',
          title: 'Recover',
          intent: 'Recover from danger',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : id === 'resource.collect_food_local_scan'
        ? {
            id: 'resource.collect_food_local_scan',
            title: 'Collect food',
            intent: 'Collect food',
            whenToUse: [],
            steps: [],
            code: 'await huntAnimals({ targetFood: 4 })',
            tags: [],
          }
        : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        nextStepId: 'collect_food',
        templatePatternId: 'resource.collect_food_local_scan',
        foodStrategyHint: 'hunt_local_animals',
      },
      base: {
        anchor: { x: 2, y: 64, z: -4 },
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        isReady: false,
      },
      survival: {
        mode: 'stable',
        nearbyHostiles: 2,
        suggestedTemplates: [],
        shouldReturnBase: false,
      },
      safety: {
        status: 'recovering',
        food: 8,
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: 1200,
      },
      optimizer: {
        failures: [{ id: 'unsafe_hunt_under_low_health' }],
        templates: [],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('survival.cover_heal_recover')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('survival.cover_heal_recover')
    expect(brain.patternRuntime.get).not.toHaveBeenCalledWith('resource.collect_food_local_scan')
  })

  it('keeps deterministic food scan available after a food-search dead end when the hint changed to a productive branch', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'resource.collect_food_local_scan'
      ? {
          id: 'resource.collect_food_local_scan',
          title: 'Collect food',
          intent: 'Collect food',
          whenToUse: [],
          steps: [],
          code: 'await harvestCrops({ radius: 16 })',
          tags: [],
        }
      : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        nextStepId: 'collect_food',
        templatePatternId: 'resource.collect_food_local_scan',
        foodStrategyHint: 'harvest_local_crops',
        lastFailureReason: 'goToCoordinate: No waypoint found for food search',
      },
      base: {
        anchor: { x: 0, y: 64, z: 0 },
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        isReady: false,
      },
      survival: {
        mode: 'stable',
        nearbyHostiles: 0,
        suggestedTemplates: [],
        shouldReturnBase: false,
      },
      safety: {
        status: 'safe',
        food: 7,
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      optimizer: {
        failures: [{ id: 'food_search_dead_end' }],
        templates: [],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('resource.collect_food_local_scan')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('resource.collect_food_local_scan')
  })

  it('redirects stuck food-search waypoint loops back to base instead of repeating the same scan template', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'survival.return_to_safe_base'
      ? {
          id: 'survival.return_to_safe_base',
          title: 'Return to base',
          intent: 'Bounded recovery back to the local anchor',
          whenToUse: [],
          steps: [],
          code: 'await goToCoordinate({ x: 0, y: 64, z: 0, closeness: 3 })',
          tags: [],
        }
      : id === 'resource.collect_food_local_scan'
        ? {
            id: 'resource.collect_food_local_scan',
            title: 'Collect food',
            intent: 'Collect food',
            whenToUse: [],
            steps: [],
            code: 'await goToCoordinate({ x: 10, y: 64, z: 10, closeness: 2 })',
            tags: [],
          }
        : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        nextStepId: 'secure_food_buffer',
        templatePatternId: 'resource.collect_food_local_scan',
        foodStrategyHint: 'search_local_food_waypoint',
        lastFailureReason: 'goToCoordinate: Path was stopped [reason=interrupted]',
      },
      base: {
        anchor: { x: 0, y: 64, z: 0 },
        hasBed: true,
        hasChest: true,
        hasFurnace: true,
        isReady: true,
      },
      survival: {
        mode: 'stable',
        nearbyHostiles: 0,
        suggestedTemplates: [],
        shouldReturnBase: false,
      },
      safety: {
        status: 'safe',
        food: 9,
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      watchdog: {
        status: 'stuck',
        queueStalled: true,
      },
      optimizer: {
        failures: [{ id: 'action_timeout' }],
        templates: [],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('survival.return_to_safe_base')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('survival.return_to_safe_base')
    expect(brain.patternRuntime.get).not.toHaveBeenCalledWith('resource.collect_food_local_scan')
  })

  it('suppresses farm bootstrap food scans when farm setup is the active low-roi failure', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'survival.return_to_safe_base'
      ? {
          id: 'survival.return_to_safe_base',
          title: 'Return base',
          intent: 'Return to base',
          whenToUse: [],
          steps: [],
          code: 'await goToCoordinate({ x: 0, y: 64, z: 0, closeness: 3 })',
          tags: [],
        }
      : id === 'resource.collect_food_local_scan'
        ? {
            id: 'resource.collect_food_local_scan',
            title: 'Collect food',
            intent: 'Collect food',
            whenToUse: [],
            steps: [],
            code: 'await setupWheatFarm({ x: 0, y: 64, z: 0 })',
            tags: [],
          }
        : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        nextStepId: 'secure_food_buffer',
        templatePatternId: 'resource.collect_food_local_scan',
        foodStrategyHint: 'setup_local_wheat_farm',
      },
      base: {
        anchor: { x: 0, y: 64, z: 0 },
        hasBed: true,
        hasChest: true,
        hasFurnace: true,
        isReady: true,
      },
      survival: {
        mode: 'return_to_base',
        nearbyHostiles: 0,
        suggestedTemplates: ['survival.return_to_safe_base'],
        shouldReturnBase: true,
      },
      safety: {
        status: 'safe',
        food: 10,
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      optimizer: {
        failures: [{ id: 'farm_setup_low_roi' }],
        templates: [],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('survival.return_to_safe_base')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('survival.return_to_safe_base')
    expect(brain.patternRuntime.get).not.toHaveBeenCalledWith('resource.collect_food_local_scan')
  })

  it('falls back to a secondary recovery template when the primary one is repeatedly failing', async () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    const missionState = {
      stage: 'survive',
      objective: 'Recover.',
      reason: 'death loop suspected',
      nextStepId: 'collect_food',
      templatePatternId: 'resource.collect_food_local_scan',
      nextStep: 'Recover before normal progression.',
      blockers: [],
      suggestedActions: [{ tool: 'skip', reason: 'Pause.' }],
      recoveryHint: 'Recover first.',
      inventory: {
        logs: 0,
        planks: 0,
        sticks: 0,
        craftingTables: 0,
        cobblestone: 0,
        furnaces: 0,
        rawIron: 0,
        ironIngots: 0,
        coal: 0,
        foodItems: 0,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now(),
      lastProgressReason: 'startup',
      lastFailureReason: null,
      updatedAt: Date.now(),
    }
    const safetyState = {
      status: 'critical',
      health: 6,
      food: 12,
      recentDamageTaken: 4,
      recentDamageAgeMs: 800,
      recentDeaths: 2,
      lastDeathAgeMs: 3000,
      deathLoopSuspected: true,
      reason: 'Repeated deaths detected.',
      suggestedActions: [{ tool: 'skip', reason: 'Pause autonomy.' }],
      shouldInterrupt: false,
      shouldPauseAutonomy: true,
      updatedAt: Date.now(),
    }
    const optimizerState = {
      telemetry: { reward: { total: -20 }, recent: { autonomyTicks: 2, actionFailures: 0, deaths: 2 } },
      failures: [{ id: 'death_loop', priority: 'critical', occurrences: 2 }],
      strategies: [],
      nextTask: null,
      templates: [{
        patternId: 'survival.death_loop_stabilize',
        runs: 3,
        successes: 0,
        failures: 3,
        neutral: 0,
        successRate: 0,
        lastOutcome: 'failure',
        lastDetail: 'stuck retreat',
        lastRunAt: Date.now(),
      }],
      summary: 'death loop',
    }
    const strategyState = {
      baseline: null,
      active: {
        id: 'death_loop:candidate:v2',
        version: 2,
        label: 'death_loop adaptive profile',
        derivedFrom: 'baseline:v1',
        createdAt: Date.now(),
        survival: {
          criticalHealthThreshold: 6,
          lowHealthThreshold: 12,
          recentDamageWindowMs: 25000,
          respawnRecoveryWindowMs: 35000,
          deathLoopWindowMs: 90000,
          deathLoopThreshold: 2,
        },
        mission: {
          foodBufferTarget: 10,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        navigation: {
          watchdogStuckMsOverride: 90000,
          localScanRadius: 24,
          localSearchWaypoints: 3,
        },
      },
      candidates: [],
      selectedExperiment: {
        id: 'death_loop:v2',
        label: 'death_loop recovery',
        basedOn: 'death_loop',
        focusArea: 'survival',
        rationale: 'Repeated deaths detected.',
        diff: ['foodBufferTarget: 6 -> 10'],
        score: 10,
        scoreDelta: 4,
        accepted: true,
      },
      lastPromotion: null,
      updatedAt: Date.now(),
    }
    brain.missionManager.refresh = vi.fn(() => ({
      mission: missionState,
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: safetyState,
      optimizer: optimizerState,
      strategy: strategyState,
    }))
    brain.missionManager.getMission = vi.fn(() => missionState)
    brain.missionManager.getSafety = vi.fn(() => safetyState)
    brain.missionManager.getOptimizer = vi.fn(() => optimizerState)
    brain.missionManager.getStrategy = vi.fn(() => strategyState)
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: 10, y: 64, z: 10 },
      bedPos: { x: 10, y: 64, z: 10 },
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: 8, y: 64, z: 8 },
      isReady: false,
      hasBed: true,
      hasChest: false,
      hasFurnace: false,
      isNearBase: false,
      distanceToBase: 12,
      reason: 'anchor known',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'death_loop_recovery',
      priority: 'critical',
      timePhase: 'day',
      nearbyHostiles: 1,
      shouldPauseMission: true,
      shouldReturnBase: true,
      shouldPauseAutonomy: false,
      reason: 'death loop',
      suggestedTemplates: ['survival.death_loop_stabilize', 'survival.cover_heal_recover'],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())
    brain.patternRuntime.get = vi.fn((id: string) => id === 'survival.cover_heal_recover'
      ? {
          id: 'survival.cover_heal_recover',
          title: 'Damage recovery',
          intent: 'Test fallback template',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : null)

    await brain.processEvent({ interrupt: vi.fn() } as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('survival.cover_heal_recover')
  })

  it('uses death-point recovery template during recover-items phase', async () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    const missionState = {
      stage: 'survive',
      objective: 'Recover.',
      reason: 'recover lost items',
      nextStepId: 'collect_food',
      templatePatternId: 'resource.collect_food_local_scan',
      nextStep: 'Recover items if safe.',
      blockers: [],
      suggestedActions: [{ tool: 'skip', reason: 'Pause.' }],
      recoveryHint: 'Recover first.',
      inventory: {
        logs: 0,
        planks: 0,
        sticks: 0,
        craftingTables: 0,
        cobblestone: 0,
        furnaces: 0,
        rawIron: 0,
        ironIngots: 0,
        coal: 0,
        foodItems: 4,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now(),
      lastProgressReason: 'startup',
      lastFailureReason: null,
      updatedAt: Date.now(),
    }
    const safeState = {
      status: 'safe',
      health: 20,
      food: 18,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 1,
      lastDeathAgeMs: 30000,
      deathLoopSuspected: false,
      reason: 'stable again',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }
    const optimizerState = {
      telemetry: { reward: { total: -3 }, recent: { autonomyTicks: 2, actionFailures: 0, deaths: 1 } },
      failures: [],
      strategies: [],
      nextTask: null,
      templates: [],
      summary: 'recover items',
    }
    const strategyState = {
      baseline: null,
      active: {
        id: 'baseline:v1',
        version: 1,
        label: 'Baseline Survival Bootstrap',
        derivedFrom: null,
        createdAt: Date.now(),
        survival: {
          criticalHealthThreshold: 4,
          lowHealthThreshold: 8,
          recentDamageWindowMs: 15000,
          respawnRecoveryWindowMs: 20000,
          deathLoopWindowMs: 90000,
          deathLoopThreshold: 2,
        },
        mission: {
          foodBufferTarget: 6,
          plankTarget: 4,
          stickTarget: 2,
          cobblestoneForStonePickaxe: 3,
          cobblestoneForFurnace: 8,
          ironIngotTarget: 3,
        },
        navigation: {
          watchdogStuckMsOverride: null,
          localScanRadius: 24,
          localSearchWaypoints: 4,
        },
      },
      candidates: [],
      selectedExperiment: null,
      lastPromotion: null,
      updatedAt: Date.now(),
    }
    brain.missionManager.refresh = vi.fn(() => ({
      mission: missionState,
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: safeState,
      optimizer: optimizerState,
      strategy: strategyState,
    }))
    brain.missionManager.getMission = vi.fn(() => missionState)
    brain.missionManager.getSafety = vi.fn(() => safeState)
    brain.missionManager.getOptimizer = vi.fn(() => optimizerState)
    brain.missionManager.getStrategy = vi.fn(() => strategyState)
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: 0, y: 64, z: 0 },
      bedPos: { x: 0, y: 64, z: 0 },
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: 0, y: 64, z: 0 },
      isReady: true,
      hasBed: true,
      hasChest: false,
      hasFurnace: false,
      isNearBase: true,
      distanceToBase: 0,
      reason: 'ready',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'respawn_recovery',
      recoveryPhase: 'recover_items',
      deathPoint: { x: 12, y: 64, z: -4 },
      deathPointAgeMs: 30000,
      priority: 'medium',
      timePhase: 'day',
      nearbyHostiles: 0,
      shouldPauseMission: true,
      shouldReturnBase: false,
      shouldPauseAutonomy: false,
      reason: 'recover items',
      suggestedTemplates: ['recovery.return_to_death_point_if_safe'],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())
    brain.patternRuntime.get = vi.fn((id: string) => id === 'recovery.return_to_death_point_if_safe'
      ? {
          id: 'recovery.return_to_death_point_if_safe',
          title: 'Recover items',
          intent: 'Test template',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : null)

    await brain.processEvent({ interrupt: vi.fn() } as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('recovery.return_to_death_point_if_safe')
  })

  it('uses deterministic autonomy template instead of calling llm', async () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    const safeState = {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'No immediate danger detected.',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }
    const missionState = {
      stage: 'gather_wood',
      objective: 'Collect nearby logs and convert some into planks.',
      reason: 'No wood reserves or pickaxe available.',
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
      nextStep: 'Collect at least 3 nearby logs so crafting can start.',
      blockers: [],
      suggestedActions: [{ tool: 'collectBlocks', reason: 'Primary early-game resource collection for wood.' }],
      recoveryHint: 'Stay near the spawn area.',
      inventory: {
        logs: 0,
        planks: 0,
        sticks: 0,
        craftingTables: 0,
        cobblestone: 0,
        furnaces: 0,
        rawIron: 0,
        ironIngots: 0,
        coal: 0,
        foodItems: 0,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now(),
      lastProgressReason: 'startup',
      lastFailureReason: null,
      updatedAt: Date.now(),
    }
    brain.missionManager.refresh = vi.fn(() => ({
      mission: missionState,
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: safeState,
    }))
    brain.missionManager.getMission = vi.fn(() => missionState)
    brain.missionManager.getSafety = vi.fn(() => safeState)
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: 0, y: 64, z: 0 },
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: 0, y: 64, z: 0 },
      isReady: true,
      hasBed: false,
      hasChest: false,
      hasFurnace: false,
      isNearBase: true,
      distanceToBase: 0,
      reason: 'ready',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'stable',
      priority: 'low',
      timePhase: 'day',
      nearbyHostiles: 0,
      shouldPauseMission: false,
      shouldReturnBase: false,
      shouldPauseAutonomy: false,
      reason: 'stable',
      suggestedTemplates: [],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())
    brain.patternRuntime.get = vi.fn(() => ({
      id: 'resource.collect_logs_local_scan',
      title: 'Collect logs',
      intent: 'Test template',
      whenToUse: [],
      steps: [],
      code: 'await skip()',
      tags: [],
    }))

    await brain.processEvent({ interrupt: vi.fn() } as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('resource.collect_logs_local_scan')
  })

  it('does not queue no-action follow-up for deterministic autonomy templates', async () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    const enqueueSpy = vi.fn(async () => undefined)
    brain.enqueueEvent = enqueueSpy
    const safeState = {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'No immediate danger detected.',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }
    const missionState = {
      stage: 'gather_wood',
      objective: 'Collect nearby logs and convert some into planks.',
      reason: 'No wood reserves or pickaxe available.',
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
      nextStep: 'Collect at least 3 nearby logs so crafting can start.',
      blockers: [],
      suggestedActions: [{ tool: 'collectBlocks', reason: 'Primary early-game resource collection for wood.' }],
      recoveryHint: 'Stay near the spawn area.',
      inventory: {
        logs: 0,
        planks: 0,
        sticks: 0,
        craftingTables: 0,
        cobblestone: 0,
        furnaces: 0,
        rawIron: 0,
        ironIngots: 0,
        coal: 0,
        foodItems: 0,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now(),
      lastProgressReason: 'startup',
      lastFailureReason: null,
      updatedAt: Date.now(),
    }
    brain.missionManager.refresh = vi.fn(() => ({
      mission: missionState,
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: safeState,
    }))
    brain.missionManager.getMission = vi.fn(() => missionState)
    brain.missionManager.getSafety = vi.fn(() => safeState)
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: 0, y: 64, z: 0 },
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: 0, y: 64, z: 0 },
      isReady: true,
      hasBed: false,
      hasChest: false,
      hasFurnace: false,
      isNearBase: true,
      distanceToBase: 0,
      reason: 'ready',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'stable',
      priority: 'low',
      timePhase: 'day',
      nearbyHostiles: 0,
      shouldPauseMission: false,
      shouldReturnBase: false,
      shouldPauseAutonomy: false,
      reason: 'stable',
      suggestedTemplates: [],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())
    brain.patternRuntime.get = vi.fn(() => ({
      id: 'resource.collect_logs_local_scan',
      title: 'Collect logs',
      intent: 'Test template',
      whenToUse: [],
      steps: [],
      code: '1 + 1',
      tags: [],
    }))

    await brain.processEvent({ interrupt: vi.fn() } as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    expect(enqueueSpy).not.toHaveBeenCalled()
  })

  it('keeps selecting base.basic_shelter_setup during shelter_recovery even without direct shelter materials', async () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    const safeState = {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'No immediate danger detected.',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }
    const missionState = {
      stage: 'gather_wood',
      objective: 'Collect nearby logs and convert some into planks.',
      reason: 'No wood reserves or pickaxe available.',
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
      nextStep: 'Collect at least 3 nearby logs so crafting can start.',
      blockers: [],
      suggestedActions: [{ tool: 'collectBlocks', reason: 'Primary early-game resource collection for wood.' }],
      recoveryHint: 'Stay near the spawn area.',
      inventory: {
        logs: 0,
        planks: 0,
        sticks: 0,
        craftingTables: 0,
        cobblestone: 0,
        furnaces: 0,
        rawIron: 0,
        ironIngots: 0,
        coal: 0,
        foodItems: 0,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now(),
      lastProgressReason: 'startup',
      lastFailureReason: null,
      updatedAt: Date.now(),
    }
    brain.missionManager.refresh = vi.fn(() => ({
      mission: missionState,
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: safeState,
    }))
    brain.missionManager.getMission = vi.fn(() => missionState)
    brain.missionManager.getSafety = vi.fn(() => safeState)
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: -3, y: 77, z: 6 },
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: -3, y: 77, z: 6 },
      isReady: false,
      hasBed: false,
      hasChest: false,
      hasFurnace: false,
      isNearBase: true,
      distanceToBase: 0,
      reason: 'Base infrastructure incomplete.',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'shelter_recovery',
      priority: 'medium',
      timePhase: 'day',
      nearbyHostiles: 0,
      shouldPauseMission: true,
      shouldReturnBase: false,
      shouldPauseAutonomy: false,
      reason: 'Base infrastructure is incomplete.',
      suggestedTemplates: ['base.place_bed', 'base.place_furnace', 'base.place_chest', 'base.basic_shelter_setup'],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())
    brain.patternRuntime.get = vi.fn((id: string) => id === 'resource.collect_logs_local_scan'
      ? {
          id: 'resource.collect_logs_local_scan',
          title: 'Collect logs',
          intent: 'Test template',
          whenToUse: [],
          steps: [],
          code: '1 + 1',
          tags: [],
        }
      : {
          id,
          title: 'Blocked shelter template',
          intent: 'Should not be selected',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        })

    await brain.processEvent({
      interrupt: vi.fn(),
      bot: {
        inventory: {
          items: () => [],
        },
      },
    } as any, {
      type: 'system_alert',
      payload: { reason: 'autonomy_tick', mode: 'safe', maxActionsPerCycle: 2 },
      source: { type: 'system', id: 'autonomy:tick' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('base.basic_shelter_setup')
    expect(brain.patternRuntime.get).not.toHaveBeenCalledWith('resource.collect_logs_local_scan')
  })

  it('keeps executor feedback on deterministic rails after a deterministic control action', async () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.pendingDeterministicExecutorFeedback = true
    const safeState = {
      status: 'safe',
      health: 20,
      food: 20,
      recentDamageTaken: null,
      recentDamageAgeMs: null,
      recentDeaths: 0,
      lastDeathAgeMs: null,
      deathLoopSuspected: false,
      reason: 'No immediate danger detected.',
      suggestedActions: [],
      shouldInterrupt: false,
      shouldPauseAutonomy: false,
      updatedAt: Date.now(),
    }
    const missionState = {
      stage: 'gather_wood',
      objective: 'Collect nearby logs and convert some into planks.',
      reason: 'No wood reserves or pickaxe available.',
      nextStepId: 'collect_logs',
      templatePatternId: 'resource.collect_logs_local_scan',
      nextStep: 'Collect at least 3 nearby logs so crafting can start.',
      blockers: [],
      suggestedActions: [{ tool: 'collectBlocks', reason: 'Primary early-game resource collection for wood.' }],
      recoveryHint: 'Stay near the spawn area.',
      inventory: {
        logs: 0,
        planks: 0,
        sticks: 0,
        craftingTables: 0,
        cobblestone: 0,
        furnaces: 0,
        rawIron: 0,
        ironIngots: 0,
        coal: 0,
        foodItems: 0,
        hasWoodenPickaxe: false,
        hasStonePickaxe: false,
        hasIronPickaxe: false,
      },
      lastProgressAt: Date.now(),
      lastProgressReason: 'action:goToCoordinate',
      lastFailureReason: null,
      updatedAt: Date.now(),
    }
    brain.missionManager.refresh = vi.fn(() => ({
      mission: missionState,
      watchdog: {
        status: 'healthy',
        idleForMs: 0,
        queueStalled: false,
        executingTool: null,
        executingForMs: null,
        stuckCount: 0,
        reason: 'No issues detected.',
        shouldInterrupt: false,
        updatedAt: Date.now(),
      },
      safety: safeState,
    }))
    brain.missionManager.getMission = vi.fn(() => missionState)
    brain.missionManager.getSafety = vi.fn(() => safeState)
    brain.baseManager.refresh = vi.fn(() => ({
      anchor: { x: -3, y: 75, z: 3 },
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      lastSafePos: { x: -3, y: 75, z: 3 },
      isReady: false,
      hasBed: false,
      hasChest: false,
      hasFurnace: false,
      isNearBase: true,
      distanceToBase: 0,
      reason: 'Base infrastructure incomplete.',
      updatedAt: Date.now(),
    }))
    brain.baseManager.getState = vi.fn(() => brain.baseManager.refresh())
    brain.survivalManager.refresh = vi.fn(() => ({
      mode: 'shelter_recovery',
      priority: 'medium',
      timePhase: 'day',
      nearbyHostiles: 0,
      shouldPauseMission: true,
      shouldReturnBase: false,
      shouldPauseAutonomy: false,
      reason: 'Base infrastructure is incomplete.',
      suggestedTemplates: ['base.place_bed', 'base.place_furnace', 'base.place_chest', 'base.basic_shelter_setup'],
      updatedAt: Date.now(),
    }))
    brain.survivalManager.getState = vi.fn(() => brain.survivalManager.refresh())
    brain.patternRuntime.get = vi.fn((id: string) => id === 'resource.collect_logs_local_scan'
      ? {
          id: 'resource.collect_logs_local_scan',
          title: 'Collect logs',
          intent: 'Test template',
          whenToUse: [],
          steps: [],
          code: '1 + 1',
          tags: [],
        }
      : id === 'base.basic_shelter_setup'
        ? {
            id: 'base.basic_shelter_setup',
            title: 'Shelter setup',
            intent: 'Test shelter template',
            whenToUse: [],
            steps: [],
            code: 'await skip()',
            tags: [],
          }
        : null)

    await brain.processEvent({
      interrupt: vi.fn(),
      bot: {
        inventory: {
          items: () => [],
        },
      },
    } as any, {
      type: 'feedback',
      payload: {
        status: 'success',
        action: { tool: 'goToCoordinate', params: { x: 9, y: 75, z: 3, closeness: 2 } },
        result: { ok: false, reason: 'interrupted' },
      },
      source: { type: 'system', id: 'executor' },
      timestamp: Date.now(),
    })

    expect(deps.llmAgent.callLLM).not.toHaveBeenCalled()
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('base.basic_shelter_setup')
    expect(brain.pendingDeterministicExecutorFeedback).toBe(false)
  })

  it('selects base.basic_shelter_setup over mission collection when shelter materials are available', async () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'base.basic_shelter_setup'
      ? {
          id: 'base.basic_shelter_setup',
          title: 'Shelter setup',
          intent: 'Test shelter template',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : id === 'resource.collect_logs_local_scan'
        ? {
            id: 'resource.collect_logs_local_scan',
            title: 'Collect logs',
            intent: 'Test template',
            whenToUse: [],
            steps: [],
            code: '1 + 1',
            tags: [],
          }
        : null)
    const selected = brain.getDeterministicAutonomyTemplate({
      bot: {
        bot: {
          inventory: {
            items: () => [{ name: 'cobblestone', count: 16 }],
          },
        },
      },
      mission: {
        templatePatternId: 'resource.collect_logs_local_scan',
      },
      base: {
        anchor: { x: -3, y: 77, z: 6 },
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        isReady: false,
      },
      survival: {
        mode: 'shelter_recovery',
        suggestedTemplates: ['base.place_bed', 'base.place_furnace', 'base.place_chest', 'base.basic_shelter_setup'],
        shouldReturnBase: false,
      },
      safety: {
        status: 'safe',
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      optimizer: {
        failures: [],
        templates: [],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('base.basic_shelter_setup')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('base.basic_shelter_setup')
  })

  it('hard-prioritizes base.basic_shelter_setup in shelter_recovery even when watchdog is stuck and base readiness metadata is stale', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'base.basic_shelter_setup'
      ? {
          id: 'base.basic_shelter_setup',
          title: 'Shelter setup',
          intent: 'Test shelter template',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : id === 'resource.log_search_backoff'
        ? {
            id: 'resource.log_search_backoff',
            title: 'Backoff',
            intent: 'Test backoff template',
            whenToUse: [],
            steps: [],
            code: 'await skip()',
            tags: [],
          }
        : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        nextStepId: 'collect_logs',
        templatePatternId: 'resource.collect_logs_local_scan',
        lastFailureReason: 'goToCoordinate stagnation during collect logs',
      },
      base: {
        anchor: { x: -3, y: 77, z: 6 },
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        // NOTICE: Runtime base snapshots can be briefly inconsistent right after refresh.
        // shelter_recovery mode should still prioritize deterministic base bootstrap.
        isReady: true,
      },
      survival: {
        mode: 'shelter_recovery',
        suggestedTemplates: ['base.place_bed', 'base.basic_shelter_setup'],
        shouldReturnBase: false,
      },
      safety: {
        status: 'safe',
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      watchdog: {
        status: 'stuck',
        queueStalled: true,
      },
      optimizer: {
        failures: [{ id: 'resource_scan_dead_end' }],
        templates: [{
          patternId: 'base.basic_shelter_setup',
          runs: 5,
          successes: 0,
          failures: 5,
          neutral: 0,
          successRate: 0,
          lastOutcome: 'failure',
        }],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('base.basic_shelter_setup')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('base.basic_shelter_setup')
    expect(brain.patternRuntime.get).not.toHaveBeenCalledWith('resource.log_search_backoff')
  })

  it('keeps base.basic_shelter_setup selected during shelter_recovery even when log dead-end signals are present', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'base.basic_shelter_setup'
      ? {
          id: 'base.basic_shelter_setup',
          title: 'Shelter setup',
          intent: 'Test shelter template',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : id === 'resource.log_search_backoff'
        ? {
            id: 'resource.log_search_backoff',
            title: 'Backoff',
            intent: 'Test backoff template',
            whenToUse: [],
            steps: [],
            code: 'await skip()',
            tags: [],
          }
        : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        nextStepId: 'collect_logs',
        templatePatternId: 'resource.collect_logs_local_scan',
        lastFailureReason: 'goToCoordinate timeout while collecting logs',
      },
      base: {
        anchor: { x: -3, y: 77, z: 6 },
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        isReady: false,
      },
      survival: {
        mode: 'shelter_recovery',
        suggestedTemplates: ['base.place_bed', 'base.place_furnace', 'base.place_chest', 'base.basic_shelter_setup'],
        shouldReturnBase: false,
      },
      safety: {
        status: 'safe',
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      watchdog: {
        status: 'stuck',
        queueStalled: true,
      },
      optimizer: {
        failures: [{ id: 'resource_scan_dead_end' }],
        templates: [],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('base.basic_shelter_setup')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('base.basic_shelter_setup')
    expect(brain.patternRuntime.get).not.toHaveBeenCalledWith('resource.log_search_backoff')
  })

  it('does not block base.basic_shelter_setup by template history during shelter_recovery', () => {
    const deps: any = createDeps('await chat("should not be used")')
    const brain: any = new Brain(deps)
    brain.patternRuntime.get = vi.fn((id: string) => id === 'base.basic_shelter_setup'
      ? {
          id: 'base.basic_shelter_setup',
          title: 'Shelter setup',
          intent: 'Test shelter template',
          whenToUse: [],
          steps: [],
          code: 'await skip()',
          tags: [],
        }
      : id === 'resource.collect_logs_local_scan'
        ? {
            id: 'resource.collect_logs_local_scan',
            title: 'Collect logs',
            intent: 'Test mission template',
            whenToUse: [],
            steps: [],
            code: 'await skip()',
            tags: [],
          }
        : null)

    const selected = brain.getDeterministicAutonomyTemplate({
      mission: {
        templatePatternId: 'resource.collect_logs_local_scan',
      },
      base: {
        anchor: { x: -3, y: 77, z: 6 },
        hasBed: false,
        hasChest: false,
        hasFurnace: false,
        isReady: false,
      },
      survival: {
        mode: 'shelter_recovery',
        suggestedTemplates: ['base.place_bed', 'base.place_furnace', 'base.place_chest', 'base.basic_shelter_setup'],
        shouldReturnBase: false,
      },
      safety: {
        status: 'safe',
        shouldPauseAutonomy: false,
        deathLoopSuspected: false,
        recentDamageAgeMs: null,
      },
      optimizer: {
        failures: [],
        templates: [{
          patternId: 'base.basic_shelter_setup',
          runs: 4,
          successes: 0,
          failures: 4,
          neutral: 0,
          successRate: 0,
          lastOutcome: 'failure',
        }],
      },
      strategy: {
        selectedExperiment: null,
      },
    })

    expect(selected?.patternId).toBe('base.basic_shelter_setup')
    expect(brain.patternRuntime.get).toHaveBeenCalledWith('base.basic_shelter_setup')
  })

  it('clears error-burst guard when giveUp and chat both succeed in one turn', async () => {
    const deps: any = createDeps('await giveUp({ reason: "stuck" }); await chat("I got stuck after repeated errors.")')
    deps.taskExecutor.getAvailableActions = vi.fn(() => [createGiveUpAction(), createChatAction()])
    deps.taskExecutor.executeActionWithResult = vi.fn(async (action: any) => action.tool === 'giveUp' ? 'gave up' : 'chat sent')

    const brain: any = new Brain(deps)
    brain.errorBurstGuardState = {
      threshold: 3,
      windowTurns: 5,
      errorTurnCount: 3,
      recentTurnIds: [7, 6, 5, 4, 3],
      recentErrorSummary: ['turn=7 repl_error: parse failed'],
      triggeredAtTurnId: 8,
    }

    await brain.processEvent({} as any, createPerceptionEvent())

    expect(brain.errorBurstGuardState).toBeNull()
    const clearedEntry = brain.getLlmLogs().find((entry: any) =>
      entry.sourceId === 'brain:error_burst_guard'
      && entry.tags.includes('guard_cleared'),
    )
    expect(clearedEntry).toBeTruthy()
  })
})

function createFeedbackEvent() {
  return {
    type: 'feedback',
    payload: { status: 'success', action: { tool: 'goToCoordinate', params: {} }, result: 'ok' },
    source: { type: 'system', id: 'executor' },
    timestamp: Date.now(),
  } as any
}

function createNoActionFollowupEvent() {
  return {
    type: 'system_alert',
    payload: { reason: 'no_actions', returnValue: '0', logs: [] },
    source: { type: 'system', id: 'brain:no_action_followup' },
    timestamp: Date.now(),
  } as any
}

describe('brain queue coalescing', () => {
  it('promotes player chat ahead of stale feedback events', () => {
    const brain: any = new Brain(createDeps('await skip()'))

    // Simulate a queue with feedback events followed by a player chat
    const resolved: string[] = []
    brain.queue = [
      { event: createFeedbackEvent(), resolve: () => resolved.push('fb1'), reject: vi.fn() },
      { event: createFeedbackEvent(), resolve: () => resolved.push('fb2'), reject: vi.fn() },
      { event: createPerceptionEvent(), resolve: () => resolved.push('chat'), reject: vi.fn() },
    ]

    brain.coalesceQueue()

    // Player chat (priority 0) should be first in queue
    expect(brain.queue[0].event.type).toBe('perception')
    expect((brain.queue[0].event.payload as any).type).toBe('chat_message')
  })

  it('drops no-action follow-ups when player chat is waiting', () => {
    const brain: any = new Brain(createDeps('await skip()'))

    const resolved: string[] = []
    brain.queue = [
      { event: createNoActionFollowupEvent(), resolve: () => resolved.push('followup1'), reject: vi.fn() },
      { event: createNoActionFollowupEvent(), resolve: () => resolved.push('followup2'), reject: vi.fn() },
      { event: createFeedbackEvent(), resolve: () => resolved.push('fb'), reject: vi.fn() },
      { event: createPerceptionEvent(), resolve: () => resolved.push('chat'), reject: vi.fn() },
    ]

    brain.coalesceQueue()

    // Both no-action follow-ups should be dropped and resolved
    expect(resolved).toEqual(['followup1', 'followup2'])
    // Remaining queue: chat (promoted) + feedback
    expect(brain.queue).toHaveLength(2)
    expect(brain.queue[0].event.type).toBe('perception')
    expect(brain.queue[1].event.type).toBe('feedback')
  })

  it('does not coalesce when queue has only one item', () => {
    const brain: any = new Brain(createDeps('await skip()'))

    brain.queue = [
      { event: createNoActionFollowupEvent(), resolve: vi.fn(), reject: vi.fn() },
    ]

    brain.coalesceQueue()

    expect(brain.queue).toHaveLength(1)
  })

  it('does not coalesce when no high-priority events exist', () => {
    const brain: any = new Brain(createDeps('await skip()'))

    brain.queue = [
      { event: createFeedbackEvent(), resolve: vi.fn(), reject: vi.fn() },
      { event: createNoActionFollowupEvent(), resolve: vi.fn(), reject: vi.fn() },
    ]

    brain.coalesceQueue()

    // No changes — no perception/chat events to promote
    expect(brain.queue).toHaveLength(2)
    expect(brain.queue[0].event.type).toBe('feedback')
  })

  it('preserves relative order among same-priority events', () => {
    const brain: any = new Brain(createDeps('await skip()'))

    const chat1 = { ...createPerceptionEvent(), payload: { ...createPerceptionEvent().payload, description: 'Chat from Alex: "first"' } }
    const chat2 = { ...createPerceptionEvent(), payload: { ...createPerceptionEvent().payload, description: 'Chat from Alex: "second"' } }

    brain.queue = [
      { event: createFeedbackEvent(), resolve: vi.fn(), reject: vi.fn() },
      { event: chat1, resolve: vi.fn(), reject: vi.fn() },
      { event: chat2, resolve: vi.fn(), reject: vi.fn() },
    ]

    brain.coalesceQueue()

    // Both chats should come before feedback, and maintain their relative order
    expect(brain.queue[0].event.payload.description).toContain('first')
    expect(brain.queue[1].event.payload.description).toContain('second')
    expect(brain.queue[2].event.type).toBe('feedback')
  })
})

describe('brain control action queue', () => {
  it('does not block turn completion while control action executes in worker', async () => {
    const deps: any = createDeps('await goToPlayer({ player_name: "Alex", closeness: 2 })')
    const deferred = new Promise<unknown>(() => {})
    deps.taskExecutor.getAvailableActions = vi.fn(() => [createAsyncControlAction('goToPlayer')])
    deps.taskExecutor.executeActionWithResult = vi.fn(async (action: any) => {
      if (action.tool === 'goToPlayer')
        return deferred
      return 'ok'
    })

    const brain: any = new Brain(deps)
    const outcome = await Promise.race([
      brain.processEvent({} as any, createPerceptionEvent()).then(() => 'done'),
      new Promise(resolve => setTimeout(() => resolve('timeout'), 80)),
    ])

    expect(outcome).toBe('done')
    const snapshot = brain.getDebugSnapshot()
    expect(snapshot.actionQueue.counts.total).toBe(1)
    expect(snapshot.actionQueue.executing?.tool ?? snapshot.actionQueue.pending[0]?.tool).toBe('goToPlayer')
  })

  it('treats explicit ok=false control action results as failures', async () => {
    const deps: any = createDeps('await goToCoordinate({ x: 1, y: 64, z: 1, closeness: 2 })')
    deps.taskExecutor.getAvailableActions = vi.fn(() => [{
      name: 'goToCoordinate',
      description: 'goToCoordinate action',
      execution: 'async',
      followControl: 'detach',
      schema: z.object({
        x: z.number(),
        y: z.number(),
        z: z.number(),
        closeness: z.number(),
      }),
      perform: () => async () => 'ok',
    }])
    deps.taskExecutor.executeActionWithResult = vi.fn(async () => ({
      ok: false,
      reason: 'noPath',
      message: 'No path to the goal',
    }))

    const brain: any = new Brain(deps)
    const enqueueSpy = vi.fn(async () => undefined)
    brain.enqueueEvent = enqueueSpy

    await brain.processEvent({} as any, createPerceptionEvent())
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(enqueueSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: 'feedback',
        payload: expect.objectContaining({
          status: 'failure',
          action: expect.objectContaining({
            tool: 'goToCoordinate',
          }),
          error: expect.stringContaining('No path to the goal'),
        }),
      }),
    )
  })

  it('executes readonly tools immediately without consuming control queue', async () => {
    const deps: any = createDeps('await querySnapshot()')
    deps.taskExecutor.getAvailableActions = vi.fn(() => [createReadonlyAction('querySnapshot')])
    deps.taskExecutor.executeActionWithResult = vi.fn(async () => 'snapshot-ok')

    const brain: any = new Brain(deps)
    await brain.processEvent({} as any, createPerceptionEvent())

    const snapshot = brain.getDebugSnapshot()
    expect(snapshot.actionQueue.counts.total).toBe(0)
    expect(deps.taskExecutor.executeActionWithResult).toHaveBeenCalledWith({
      tool: 'querySnapshot',
      params: {},
    })
  })

  it('cancels active control action on stop without emitting failure feedback', async () => {
    const deps: any = createDeps('await skip()')
    deps.taskExecutor.getAvailableActions = vi.fn(() => [createAsyncControlAction('goToPlayer')])
    deps.taskExecutor.executeActionWithResult = vi.fn((action: any, cancellationToken?: any) => {
      if (action.tool === 'goToPlayer') {
        return new Promise((_resolve, reject) => {
          cancellationToken?.onCancelled(() => {
            reject(new ActionError('INTERRUPTED', 'cancelled by stop'))
          })
        })
      }
      if (action.tool === 'stop')
        return Promise.resolve('all actions stopped')
      return Promise.resolve('ok')
    })

    const brain: any = new Brain(deps)
    const enqueueSpy = vi.fn(async () => undefined)
    brain.enqueueEvent = enqueueSpy

    const bot = {
      interrupt: vi.fn(),
    }

    await brain.enqueueControlAction(bot, {
      tool: 'goToPlayer',
      params: { player_name: 'Alex', closeness: 2 },
    }, 1)

    await new Promise(resolve => setTimeout(resolve, 20))

    await brain.executeStopAction(bot, 2)
    await new Promise(resolve => setTimeout(resolve, 20))

    const snapshot = brain.getDebugSnapshot()
    const cancelledEntry = snapshot.actionQueue.recent.find((entry: any) => entry.tool === 'goToPlayer')
    expect(cancelledEntry?.state).toBe('cancelled')
    expect(snapshot.actionQueue.counts.total).toBe(0)
    expect(bot.interrupt).toHaveBeenCalled()

    const goToPlayerFailure = enqueueSpy.mock.calls.find((call: any[]) => {
      const event = call[1]
      return event?.type === 'feedback'
        && event?.payload?.status === 'failure'
        && event?.payload?.action?.tool === 'goToPlayer'
    })
    expect(goToPlayerFailure).toBeUndefined()
  })

  it('executeStopAction waits for the active action to drain before resolving', async () => {
    const deps: any = createDeps('await skip()')
    deps.taskExecutor.getAvailableActions = vi.fn(() => [createAsyncControlAction('goToPlayer')])

    let rejectAction: ((err: Error) => void) | null = null
    deps.taskExecutor.executeActionWithResult = vi.fn((action: any, cancellationToken?: any) => {
      if (action.tool === 'goToPlayer') {
        return new Promise((_resolve, reject) => {
          rejectAction = reject
          cancellationToken?.onCancelled(() => {
            // Simulate a 50ms delay before the action actually rejects
            setTimeout(() => reject(new ActionError('INTERRUPTED', 'cancelled by stop')), 50)
          })
        })
      }
      if (action.tool === 'stop')
        return Promise.resolve('all actions stopped')
      return Promise.resolve('ok')
    })

    const brain: any = new Brain(deps)
    brain.enqueueEvent = vi.fn(async () => undefined)

    const bot = { interrupt: vi.fn() }

    await brain.enqueueControlAction(bot, {
      tool: 'goToPlayer',
      params: { player_name: 'Alex', closeness: 2 },
    }, 1)

    // Let the worker pick up the action
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(brain.activeControlAction).not.toBeNull()

    let stopResolved = false
    const stopPromise = brain.executeStopAction(bot, 2).then(() => { stopResolved = true })

    // The action has a 50ms delay; at 10ms stop should still be waiting
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(stopResolved).toBe(false)

    // After the action drains (~50ms), stop should resolve
    await stopPromise
    expect(stopResolved).toBe(true)
    expect(brain.activeControlAction).toBeNull()
  })

  it('cancels queued control actions when disconnected', async () => {
    const deps: any = createDeps('await skip()')
    deps.taskExecutor.getAvailableActions = vi.fn(() => [createAsyncControlAction('goToPlayer')])
    deps.taskExecutor.executeActionWithResult = vi.fn(async () => 'ok')

    const brain: any = new Brain(deps)
    const bot = {
      ready: true,
      bot: {},
    }

    await brain.enqueueControlAction(bot, {
      tool: 'goToPlayer',
      params: { player_name: 'Alex', closeness: 2 },
    }, 1)

    await new Promise(resolve => setTimeout(resolve, 20))

    const snapshot = brain.getDebugSnapshot()
    const cancelledEntry = snapshot.actionQueue.recent.find((entry: any) => entry.tool === 'goToPlayer')
    expect(cancelledEntry?.state).toBe('cancelled')
    expect(snapshot.actionQueue.counts.total).toBe(0)
    expect(deps.taskExecutor.executeActionWithResult).not.toHaveBeenCalled()
  })
})

describe('brain food discovery reporting', () => {
  it('reports low-yield crop outcomes back into food discovery memory', () => {
    const brain: any = new Brain(createDeps('await skip()'))
    const reportSpy = vi.spyOn(brain.discoveryService, 'reportFoodDiscovery').mockImplementation(() => {})

    brain.runtimeMineflayer = {
      bot: {
        entity: {
          position: { x: 3, y: 64, z: -2 },
        },
      },
    }
    brain.missionManager.getMission = vi.fn(() => ({
      inventory: {
        foodItems: 0,
        cookedFoodItems: 0,
        rawMeatItems: 0,
        wheatSeeds: 2,
        hoes: 1,
      },
    }))
    brain.missionManager.getSafety = vi.fn(() => ({
      health: 18,
      food: 7,
    }))
    brain.pendingFoodStrategyExecutions.set(7, {
      turnId: 7,
      missionStep: 'collect_food',
      strategy: 'harvest_local_crops',
      reason: 'Test crop patch candidate.',
      risk: 'low',
      context: {
        now: Date.now(),
        health: 18,
        food: 7,
        safetyStatus: 'safe',
        survivalMode: 'stable',
        nearbyHostiles: 0,
        isNight: false,
        isNearBase: true,
        distanceToBase: 0,
        missionStep: 'collect_food',
        lastFailureReason: null,
        inventory: {
          foodItems: 0,
          cookedFoodItems: 0,
          rawMeatItems: 0,
          wheatSeeds: 2,
          hoes: 1,
          coal: 0,
          furnaces: 0,
          waterBuckets: 0,
          breadCraftableCount: 0,
          hasFurnaceSupport: false,
        },
        world: {
          nearbyMatureCrops: 6,
          nearbyPassiveAnimals: 0,
        },
        searchState: {
          attempt: 1,
          sweep: 0,
          navFailureCount: 0,
        },
        strategy: {
          foodBufferTarget: 6,
          lowHealthThreshold: 8,
          localSearchWaypoints: 4,
          localScanRadius: 16,
        },
      },
      discoveryDecision: {
        domain: 'food',
        mode: 'visible_local_scan',
        selectedCandidate: {
          id: 'mature_crop_patch:1:64:1',
          domain: 'food',
          kind: 'mature_crop_patch',
          pos: { x: 1, y: 64, z: 1 },
          distance: 2,
          verticalDelta: 0,
          estimatedYield: 6,
          riskScore: 0,
          reachabilityScore: 1,
          memoryScore: 0,
          totalScore: 20,
          evidence: ['mature_crops=6'],
        },
        candidates: [],
        navigationTarget: { x: 1, y: 64, z: 1 },
        reason: 'Prefer crop patch.',
        fallback: {
          onNoCandidate: 'ring_expansion',
          onInterrupted: 'anchor_reset',
          onNoPath: 'anchor_reset',
        },
      },
      startedAt: Date.now() - 1000,
      healthBefore: 18,
      foodBefore: 7,
      inventoryBefore: {
        foodItems: 0,
        cookedFoodItems: 0,
        rawMeatItems: 0,
        wheatSeeds: 2,
        hoes: 1,
      },
    })

    brain.recordFoodStrategyResult(7, false, undefined, 'No mature crops found nearby to harvest')

    expect(reportSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: 'food',
        health: 18,
        food: 7,
      }),
      expect.objectContaining({
        domain: 'food',
      }),
      expect.objectContaining({
        ok: false,
        failureType: 'low_yield',
        yieldScore: 0,
      }),
    )
  })
})

describe('brain resource discovery reporting', () => {
  it('reports low-yield log discovery outcomes back into shared discovery memory', () => {
    const brain: any = new Brain(createDeps('await skip()'))
    const reportSpy = vi.spyOn(brain.discoveryService, 'report').mockImplementation(() => {})
    brain.runtimeMineflayer = {
      bot: {
        entity: {
          position: { x: 0, y: 64, z: 0 },
        },
      },
    }
    brain.missionManager.getSafety = vi.fn(() => ({
      health: 20,
      food: 18,
    }))
    brain.missionManager.getStrategy = vi.fn(() => ({
      active: {
        navigation: {
          localScanRadius: 24,
          localSearchWaypoints: 4,
        },
        survival: {
          lowHealthThreshold: 8,
        },
      },
    }))

    brain.reportDeterministicResourceDiscovery({
      resourceDomain: 'logs',
      discoveryDecision: {
        domain: 'logs',
        mode: 'visible_local_scan',
        selectedCandidate: {
          id: 'visible_log_block:6:64:2',
          domain: 'logs',
          kind: 'visible_log_block',
          pos: { x: 6, y: 64, z: 2 },
          distance: 6,
          verticalDelta: 0,
          estimatedYield: 2,
          riskScore: 0,
          reachabilityScore: 1,
          memoryScore: 0,
          totalScore: 8,
          evidence: ['visible_blocks=2'],
        },
        candidates: [],
        navigationTarget: { x: 6, y: 64, z: 2 },
        reason: 'Prefer visible logs.',
        fallback: {
          onNoCandidate: 'ring_expansion',
          onInterrupted: 'anchor_reset',
          onNoPath: 'anchor_reset',
        },
      },
      lastFailureReason: null,
    }, 'failure', 'gatherWood: Could not gather wood from any reachable nearby tree', [
      {
        action: { tool: 'gatherWood', params: {} },
        ok: false,
        result: { ok: false, collected: 0 },
        error: 'Could not gather wood from any reachable nearby tree',
      },
    ])

    expect(reportSpy).toHaveBeenCalledWith(
      expect.objectContaining({ domain: 'logs' }),
      expect.objectContaining({ domain: 'logs' }),
      expect.objectContaining({
        ok: false,
        failureType: 'low_yield',
        yieldScore: 0,
      }),
    )
  })

  it('reports raw-iron navigation failures as failed routes', () => {
    const brain: any = new Brain(createDeps('await skip()'))
    const reportSpy = vi.spyOn(brain.discoveryService, 'report').mockImplementation(() => {})
    brain.runtimeMineflayer = {
      bot: {
        entity: {
          position: { x: 10, y: 64, z: 10 },
        },
      },
    }
    brain.missionManager.getSafety = vi.fn(() => ({
      health: 20,
      food: 18,
    }))
    brain.missionManager.getStrategy = vi.fn(() => ({
      active: {
        navigation: {
          localScanRadius: 24,
          localSearchWaypoints: 4,
        },
        survival: {
          lowHealthThreshold: 8,
        },
      },
    }))

    brain.reportDeterministicResourceDiscovery({
      resourceDomain: 'raw_iron',
      discoveryDecision: {
        domain: 'raw_iron',
        mode: 'ring_expansion',
        selectedCandidate: null,
        candidates: [],
        navigationTarget: { x: 18, y: 64, z: 18 },
        reason: 'Expand iron search ring.',
        fallback: {
          onNoCandidate: 'ring_expansion',
          onInterrupted: 'anchor_reset',
          onNoPath: 'anchor_reset',
        },
      },
      lastFailureReason: 'goToCoordinate: Path was stopped [reason=interrupted]',
    }, 'failure', 'goToCoordinate: Path was stopped [reason=interrupted]', [])

    expect(reportSpy).toHaveBeenCalledWith(
      expect.objectContaining({ domain: 'raw_iron' }),
      expect.objectContaining({ domain: 'raw_iron' }),
      expect.objectContaining({
        ok: false,
        failureType: 'interrupted',
      }),
    )
  })

  it('reports successful ring-expansion movement as no-candidate discovery progress', () => {
    const brain: any = new Brain(createDeps('await skip()'))
    const reportSpy = vi.spyOn(brain.discoveryService, 'report').mockImplementation(() => {})
    brain.runtimeMineflayer = {
      bot: {
        entity: {
          position: { x: 16, y: 64, z: 0 },
        },
      },
    }
    brain.missionManager.getSafety = vi.fn(() => ({
      health: 20,
      food: 18,
    }))
    brain.missionManager.getStrategy = vi.fn(() => ({
      active: {
        navigation: {
          localScanRadius: 24,
          localSearchWaypoints: 4,
        },
        survival: {
          lowHealthThreshold: 8,
        },
      },
    }))

    brain.reportDeterministicResourceDiscovery({
      resourceDomain: 'logs',
      discoveryDecision: {
        domain: 'logs',
        mode: 'ring_expansion',
        selectedCandidate: null,
        candidates: [],
        navigationTarget: { x: 16, y: 64, z: 0 },
        reason: 'Expand wood search ring.',
        fallback: {
          onNoCandidate: 'ring_expansion',
          onInterrupted: 'anchor_reset',
          onNoPath: 'anchor_reset',
        },
      },
      lastFailureReason: null,
    }, 'success', 'goToCoordinate', [
      {
        action: { tool: 'goToCoordinate', params: { x: 16, y: 64, z: 0, closeness: 3 } },
        ok: true,
        result: { queued: true },
      },
    ])

    expect(reportSpy).toHaveBeenCalledWith(
      expect.objectContaining({ domain: 'logs' }),
      expect.objectContaining({ mode: 'ring_expansion' }),
      expect.objectContaining({
        ok: false,
        failureType: 'no_candidate',
      }),
    )
  })
})
