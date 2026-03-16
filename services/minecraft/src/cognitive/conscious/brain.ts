import type { Logg } from '@guiiai/logg'
import type { Message } from '@xsai/shared-chat'

import type { Action } from '../../libs/mineflayer/action'
import type { TaskExecutor } from '../action/task-executor'
import type { ActionInstruction } from '../action/types'
import type { FoodPolicyContext, FoodRiskLevel, FoodStrategy } from '../autonomy/food-policy'
import type { DiscoveryContext, DiscoveryDecision, DiscoveryOutcome, ResourceDomain } from '../discovery/types'
import type { EventBus, TracedEvent } from '../event-bus'
import type { PerceptionSignal } from '../perception/types/signals'
import type { ReflexManager } from '../reflex/reflex-manager'
import type { BotEvent, MineflayerWithAgents } from '../types'
import type { ActiveContextState, ArchivedContext } from './context-summary'
import type { PlannerGlobalDescriptor } from './js-planner'
import type { LLMAgent } from './llm-agent'
import type { LlmLogEntry, LlmLogEntryKind } from './llm-log'
import type { CancellationToken } from './task-state'

import { config } from '../../composables/config'
import { DebugService } from '../../debug'
import { ActionError } from '../../utils/errors'
import { BaseManager } from '../autonomy/base-manager'
import { AutonomyDiagnosisManager } from '../autonomy/diagnosis-manager'
import { computeFoodReward } from '../autonomy/food-policy'
import { FoodPolicyStore } from '../autonomy/food-policy-store'
import { FoodTrajectoryWriter } from '../autonomy/food-trajectory'
import { LearningJournal } from '../autonomy/learning-journal'
import { MissionManager } from '../autonomy/mission-manager'
import { SurvivalManager } from '../autonomy/survival-manager'
import { AUTONOMY_TICK_SOURCE_ID } from '../autonomy/types'
import { DiscoveryService } from '../discovery/discovery-service'
import {

  buildContextHistoryMessage,
  collapseOldestContexts,
  generateContextSummary,
} from './context-summary'
import { buildConsciousContextView } from './context-view'
import { createHistoryRuntime } from './history-query'
import { JavaScriptPlanner } from './js-planner'
import { createLlmLogRuntime } from './llm-log'
import {
  isLikelyAuthOrBadArgError,
  isRateLimitError,
  shouldRetryError,
  sleep,
  toErrorMessage,
} from './llmlogic'
import { PATTERN_CATALOG } from './patterns/catalog'
import { createPatternRuntime } from './patterns/runtime'
import { generateBrainSystemPrompt } from './prompts/brain-prompt'
import { createQueryRuntime } from './query-dsl'
import { normalizeReplScript } from './repl-code-normalizer'
import { createCancellationToken } from './task-state'

interface BrainDeps {
  eventBus: EventBus
  llmAgent: LLMAgent
  logger: Logg
  taskExecutor: TaskExecutor
  reflexManager: ReflexManager
}

interface QueuedEvent {
  event: BotEvent
  resolve: () => void
  reject: (err: Error) => void
}

interface ReplOutcomeSummary {
  actionCount: number
  okCount: number
  errorCount: number
  returnValue?: string
  logs: string[]
  updatedAt: number
}

interface DebugReplResult {
  source: 'manual' | 'llm'
  code: string
  logs: string[]
  actions: Array<{
    tool: string
    params: Record<string, unknown>
    ok: boolean
    result?: string
    error?: string
  }>
  returnValue?: string
  error?: string
  durationMs: number
  timestamp: number
}

interface LlmInputSnapshot {
  systemPrompt: string
  userMessage: string
  messages: Message[]
  conversationHistory: Message[]
  updatedAt: number
  attempt: number
}

interface LlmTraceEntry {
  id: number
  turnId: number
  timestamp: number
  eventType: string
  sourceType: string
  sourceId: string
  attempt: number
  model: string
  // NOTICE: Full messages array is no longer stored to prevent O(turns²) memory growth.
  // Use messageCount + estimatedTokens for diagnostics, or llmLog for detailed history.
  messageCount: number
  estimatedTokens: number
  content: string
  reasoning?: string
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
  durationMs: number
}

interface RuntimeInputEnvelope {
  id: number
  turnId: number
  timestamp: number
  event: {
    type: string
    sourceType: string
    sourceId: string
    payload: unknown
  }
  contextView: string
  userMessage: string
  systemPrompt: {
    preview: string
    length: number
  }
  llm?: {
    attempt: number
    model: string
    usage?: {
      prompt_tokens?: number
      completion_tokens?: number
      total_tokens?: number
    }
  }
}

type ActionQueueEntryState = 'pending' | 'executing' | 'succeeded' | 'failed' | 'cancelled'

interface ActionQueueEntryView {
  id: number
  tool: string
  params: Record<string, unknown>
  state: ActionQueueEntryState
  enqueuedAt: number
  sourceTurnId: number
  startedAt?: number
  finishedAt?: number
  result?: unknown
  error?: string
}

interface ActionQueueSnapshot {
  executing: ActionQueueEntryView | null
  pending: ActionQueueEntryView[]
  recent: ActionQueueEntryView[]
  capacity: {
    total: number
    executing: number
    pending: number
  }
  counts: {
    total: number
    executing: number
    pending: number
  }
  updatedAt: number
}

interface ControlActionQueueEntry {
  id: number
  action: ActionInstruction
  sourceTurnId: number
  state: ActionQueueEntryState
  enqueuedAt: number
  startedAt?: number
  finishedAt?: number
  result?: unknown
  error?: string
}

interface NoActionBudgetState {
  remaining: number
  default: number
  max: number
}

interface ErrorBurstGuardState {
  threshold: number
  windowTurns: number
  errorTurnCount: number
  recentTurnIds: number[]
  recentErrorSummary: string[]
  triggeredAtTurnId: number
}

interface PendingFoodStrategyExecution {
  turnId: number
  missionStep: string
  strategy: FoodStrategy
  reason: string
  risk: FoodRiskLevel
  context: FoodPolicyContext
  discoveryDecision?: DiscoveryDecision | null
  startedAt: number
  healthBefore: number
  foodBefore: number
  inventoryBefore: {
    foodItems: number
    cookedFoodItems: number
    rawMeatItems: number
    wheatSeeds: number
    hoes: number
  }
}

function truncateForPrompt(value: unknown, maxLength = 220): string {
  const normalized = typeof value === 'string' ? value : String(value ?? '')
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}...`
}

function stringifyForLog(value: unknown): string {
  if (typeof value === 'string')
    return value
  try {
    return JSON.stringify(value)
  }
  catch {
    return String(value)
  }
}

const NO_ACTION_FOLLOWUP_SOURCE_ID = 'brain:no_action_followup'
const NO_ACTION_BUDGET_ALERT_SOURCE_ID = 'brain:no_action_budget'

/**
 * Priority tiers for event scheduling (lower = higher priority).
 * Player chat always takes precedence over stale system feedback.
 */
const EVENT_PRIORITY_PLAYER_CHAT = 0
const EVENT_PRIORITY_PERCEPTION = 1
const EVENT_PRIORITY_FEEDBACK = 2
const EVENT_PRIORITY_NO_ACTION_FOLLOWUP = 3
const MAX_QUEUED_CONTROL_ACTIONS = 5
const MAX_PENDING_CONTROL_ACTIONS = 4
const ACTION_QUEUE_RECENT_HISTORY_LIMIT = 20
const MAX_CONVERSATION_HISTORY_MESSAGES = 200
const MAX_ACTIVE_CONTEXT_MESSAGES = 30
const MAX_CONTEXT_SUMMARIES_IN_PREFIX = 10
const NO_ACTION_FOLLOWUP_BUDGET_DEFAULT = 3
const NO_ACTION_FOLLOWUP_BUDGET_MAX = 8
const NO_ACTION_STAGNATION_REPEAT_LIMIT = 2
const ERROR_BURST_GUARD_SOURCE_ID = 'brain:error_burst_guard'
const ERROR_BURST_THRESHOLD = 3
const ERROR_BURST_WINDOW_TURNS = 5
const LLM_CALL_TIMEOUT_MS = 60_000
const LLM_DIAGNOSIS_TIMEOUT_MS = 30_000
const MAX_QUEUE_SIZE = 50
const MAX_CONTEXT_CHARS = 120_000

function getEventPriority(event: BotEvent): number {
  if (event.type === 'perception') {
    const signal = event.payload as PerceptionSignal
    if (signal.type === 'chat_message')
      return EVENT_PRIORITY_PLAYER_CHAT
    return EVENT_PRIORITY_PERCEPTION
  }
  if (event.source.type === 'system' && event.source.id === NO_ACTION_FOLLOWUP_SOURCE_ID)
    return EVENT_PRIORITY_NO_ACTION_FOLLOWUP
  if (event.source.type === 'system' && event.source.id === AUTONOMY_TICK_SOURCE_ID)
    return EVENT_PRIORITY_FEEDBACK
  if (event.type === 'feedback')
    return EVENT_PRIORITY_FEEDBACK
  return EVENT_PRIORITY_PERCEPTION
}

function getExplicitActionFailure(result: unknown): { reason?: string, message?: string } | null {
  if (!result || typeof result !== 'object')
    return null

  const candidate = result as { ok?: unknown, reason?: unknown, message?: unknown }
  if (candidate.ok !== false)
    return null

  return {
    reason: typeof candidate.reason === 'string' ? candidate.reason : undefined,
    message: typeof candidate.message === 'string' ? candidate.message : undefined,
  }
}

export class Brain {
  private debugService: DebugService
  private readonly repl = new JavaScriptPlanner()
  private paused = false

  // State
  private queue: QueuedEvent[] = []
  private isProcessing = false
  private isReplEvaluating = false
  private currentCancellationToken: CancellationToken | undefined
  private givenUp = false
  private giveUpReason: string | undefined
  private givenUpAt: number | null = null
  private lastPlayerChatAt = 0
  private lastAutonomyTurnAt = 0
  private lastContextView: string | undefined
  private lastReplOutcome: ReplOutcomeSummary | undefined
  private conversationHistory: Message[] = []
  private lastLlmInputSnapshot: LlmInputSnapshot | null = null
  private runtimeMineflayer: MineflayerWithAgents | null = null
  private readonly llmLogEntries: LlmLogEntry[] = []
  private llmLogIdCounter = 0
  private readonly llmTraceEntries: LlmTraceEntry[] = []
  private llmTraceIdCounter = 0
  private turnCounter = 0
  private currentInputEnvelope: RuntimeInputEnvelope | null = null
  private readonly llmLogRuntime = createLlmLogRuntime(() => this.llmLogEntries)
  private readonly patternRuntime = createPatternRuntime(PATTERN_CATALOG)
  private readonly foodPolicyStore = new FoodPolicyStore()
  private readonly discoveryService = new DiscoveryService()
  private readonly missionManager = new MissionManager(config.auto.watchdogStuckMs, {
    foodPolicyStore: this.foodPolicyStore,
    discoveryService: this.discoveryService,
  })

  private readonly baseManager = new BaseManager()
  private readonly survivalManager = new SurvivalManager()
  private readonly diagnosisManager = new AutonomyDiagnosisManager()
  private readonly learningJournal = new LearningJournal()
  private readonly foodTrajectoryWriter = new FoodTrajectoryWriter()
  private readonly foodEpisodeId = `food-${Date.now()}`
  private readonly pendingFoodStrategyExecutions = new Map<number, PendingFoodStrategyExecution>()

  // Context boundary state
  private archivedContexts: ArchivedContext[] = []
  private activeContextState: ActiveContextState = {
    label: null,
    startTurnId: 0,
    startedAt: Date.now(),
  }

  private activeContextStartIndex = 0
  private cachedContextHistoryMessage: string | null = null
  private readonly historyRuntime = createHistoryRuntime({
    getConversationHistory: () => this.conversationHistory,
    getArchivedContexts: () => this.archivedContexts,
    getLlmLogEntries: () => this.llmLogEntries,
    getCurrentTurnId: () => this.turnCounter,
  })

  private nextControlActionId = 0
  private pendingControlActions: ControlActionQueueEntry[] = []
  private activeControlAction: ControlActionQueueEntry | null = null
  private recentControlActions: ControlActionQueueEntry[] = []
  private readonly stopCancelledControlActionIds = new Set<number>()
  private actionQueueUpdatedAt = Date.now()
  private isActionWorkerRunning = false
  private actionSlotDrainResolver: (() => void) | null = null
  private actionSlotDrainTimeoutId: ReturnType<typeof setTimeout> | null = null
  private completedControlActionsSinceLastFeedback = 0
  private pendingDeterministicExecutorFeedback = false
  private noActionFollowupBudgetRemaining = NO_ACTION_FOLLOWUP_BUDGET_DEFAULT
  private noActionFollowupLastSignature: string | null = null
  private noActionFollowupStagnationCount = 0
  private lastControlActionErrorSignature: string | null = null
  private consecutiveIdenticalControlErrors: number = 0
  private static readonly IDENTICAL_ERROR_LIMIT = 3
  private consecutiveAuthErrors = 0
  private errorBurstGuardState: ErrorBurstGuardState | null = null
  private errorBurstGuardSuppressUntilTurnId = 0
  private unsubscribeEventBus: (() => void) | null = null
  private onActionCompleted: ((...args: any[]) => void) | null = null
  private onActionFailed: ((...args: any[]) => void) | null = null
  private onActionCancelled: ((...args: any[]) => void) | null = null
  private isAutonomyDiagnosisReflectionRunning = false

  constructor(private readonly deps: BrainDeps) {
    this.debugService = DebugService.getInstance()
  }

  public init(bot: MineflayerWithAgents): void {
    this.deps.logger.log('INFO', 'Brain: Initializing stateful core...')
    this.runtimeMineflayer = bot

    // Perception Handler
    this.unsubscribeEventBus = this.deps.eventBus.subscribe<PerceptionSignal>('conscious:signal:*', (event: TracedEvent<PerceptionSignal>) => {
      if (event.payload.type === 'saliency_high') {
        this.deps.logger.withFields({
          description: event.payload.description,
          sourceId: event.payload.sourceId,
          metadata: event.payload.metadata,
        }).log('Brain: received saliency_high perception signal')
      }
      this.enqueueEvent(bot, {
        type: 'perception',
        payload: event.payload,
        source: { type: 'minecraft', id: event.payload.sourceId ?? 'perception' },
        timestamp: Date.now(),
      }).catch(err => this.deps.logger.withError(err).error('Brain: Failed to process perception event'))
    })

    // Action telemetry logger
    this.onActionCompleted = async ({ action, result }: { action: ActionInstruction, result: unknown }) => {
      this.deps.logger.log('INFO', `Brain: Action completed: ${action.tool}`)
      this.missionManager.noteActionSuccess(action.tool)
      const foodActionTurnId = this.activeControlAction?.sourceTurnId
      if (typeof foodActionTurnId === 'number') {
        const pendingFood = this.pendingFoodStrategyExecutions.get(foodActionTurnId)
        if (pendingFood && this.matchesFoodStrategyAction(pendingFood.strategy, action))
          this.recordFoodStrategyResult(foodActionTurnId, true, result, null)
      }
      this.appendLlmLog({
        turnId: this.turnCounter,
        kind: 'feedback',
        eventType: 'feedback',
        sourceType: 'system',
        sourceId: 'executor',
        tags: ['feedback', 'success', action.tool],
        text: `Action completed: ${action.tool}`,
        metadata: {
          params: action.params,
          result: stringifyForLog(result),
        },
      })

      if (action.tool === 'chat' && action.params?.feedback !== true) {
        return
      }

      if (action.tool === 'giveUp') {
        this.givenUp = true
        this.giveUpReason = typeof action.params?.reason === 'string' ? action.params.reason : undefined
        this.givenUpAt = Date.now()
        this.missionManager.noteGiveUp(this.giveUpReason)

        try {
          const reason = this.giveUpReason ? `: ${this.giveUpReason}` : ''
          bot.bot.chat(`[debug] Gave up${reason}. Waiting for player input.`)
        }
        catch (err) {
          this.deps.logger.withError(err as Error).warn('Brain: Failed to announce giveUp to chat')
        }
      }

      if (action.tool === 'chat' && action.params?.feedback === true) {
        this.enqueueEvent(bot, {
          type: 'feedback',
          payload: { status: 'success', action, result },
          source: { type: 'system', id: 'executor' },
          timestamp: Date.now(),
        }).catch(err => this.deps.logger.withError(err).error('Brain: Failed to process chat feedback'))
      }
    }
    this.deps.taskExecutor.on('action:completed', this.onActionCompleted)

    this.onActionFailed = async ({ action, error }: { action: ActionInstruction, error: Error }) => {
      this.deps.logger.withError(error).warn(`Brain: Action failed: ${action.tool}`)
      this.missionManager.noteActionFailure(action.tool, error?.message || String(error))
      const foodActionTurnId = this.activeControlAction?.sourceTurnId
      if (typeof foodActionTurnId === 'number') {
        const pendingFood = this.pendingFoodStrategyExecutions.get(foodActionTurnId)
        if (pendingFood && this.matchesFoodStrategyAction(pendingFood.strategy, action))
          this.recordFoodStrategyResult(foodActionTurnId, false, undefined, error?.message || String(error))
      }
      this.appendLlmLog({
        turnId: this.turnCounter,
        kind: 'feedback',
        eventType: 'feedback',
        sourceType: 'system',
        sourceId: 'executor',
        tags: ['feedback', 'error', action.tool],
        text: `Action failed: ${action.tool}: ${error?.message || String(error)}`,
        metadata: {
          params: action.params,
        },
      })
    }
    this.deps.taskExecutor.on('action:failed', this.onActionFailed)

    this.onActionCancelled = async ({ action, error }: { action: ActionInstruction, error: Error }) => {
      const errorMessage = error?.message || 'cancelled'
      this.deps.logger.withError(error).warn(`Brain: Action cancelled: ${action.tool}`)
      this.missionManager.noteActionFailure(action.tool, errorMessage)
      const foodActionTurnId = this.activeControlAction?.sourceTurnId
      if (typeof foodActionTurnId === 'number') {
        const pendingFood = this.pendingFoodStrategyExecutions.get(foodActionTurnId)
        if (pendingFood && this.matchesFoodStrategyAction(pendingFood.strategy, action))
          this.recordFoodStrategyResult(foodActionTurnId, false, undefined, errorMessage)
      }
      this.appendLlmLog({
        turnId: this.turnCounter,
        kind: 'feedback',
        eventType: 'feedback',
        sourceType: 'system',
        sourceId: 'executor',
        tags: ['feedback', 'cancelled', action.tool],
        text: `Action cancelled: ${action.tool}: ${errorMessage}`,
        metadata: {
          params: action.params,
        },
      })
    }
    this.deps.taskExecutor.on('action:cancelled', this.onActionCancelled)

    this.deps.logger.log('INFO', 'Brain: Online.')
  }

  public destroy(): void {
    if (this.unsubscribeEventBus) {
      this.unsubscribeEventBus()
      this.unsubscribeEventBus = null
    }
    if (this.onActionCompleted) {
      this.deps.taskExecutor.off('action:completed', this.onActionCompleted)
      this.onActionCompleted = null
    }
    if (this.onActionFailed) {
      this.deps.taskExecutor.off('action:failed', this.onActionFailed)
      this.onActionFailed = null
    }
    if (this.onActionCancelled) {
      this.deps.taskExecutor.off('action:cancelled', this.onActionCancelled)
      this.onActionCancelled = null
    }
    this.currentCancellationToken?.cancel()
    this.clearPendingControlActions('cancelled')
    this.activeControlAction = null
    this.resolveActionSlotDrain()
    this.stopCancelledControlActionIds.clear()
    this.touchActionQueue()
    this.queue.length = 0
    this.conversationHistory.length = 0
    this.llmLogEntries.length = 0
    this.llmTraceEntries.length = 0
    this.archivedContexts.length = 0
    this.pendingControlActions.length = 0
    this.recentControlActions.length = 0
    this.pendingFoodStrategyExecutions.clear()
    this.consecutiveAuthErrors = 0
    this.runtimeMineflayer = null
  }

  public getReplState(options: { includeBuiltins?: boolean } = {}): { variables: PlannerGlobalDescriptor[], updatedAt: number, paused: boolean } {
    const snapshot = this.deps.reflexManager.getContextSnapshot()
    const replEvent: BotEvent = {
      type: 'system_alert',
      payload: { source: 'debug-repl-state' },
      source: { type: 'system', id: 'debug-repl' },
      timestamp: Date.now(),
    }
    const variables = this.repl.describeGlobals(
      this.deps.taskExecutor.getAvailableActions(),
      this.createRuntimeGlobals(replEvent, snapshot as unknown as Record<string, unknown>),
      { includeBuiltins: options.includeBuiltins },
    )

    return {
      variables,
      updatedAt: Date.now(),
      paused: this.paused,
    }
  }

  public getDebugSnapshot(): {
    isProcessing: boolean
    queueLength: number
    actionQueue: ActionQueueSnapshot
    turnCounter: number
    givenUp: boolean
    paused: boolean
    contextView: string | undefined
    conversationHistory: Message[]
    llmLogEntries: LlmLogEntry[]
  } {
    return {
      isProcessing: this.isProcessing,
      queueLength: this.queue.length,
      actionQueue: this.getActionQueueSnapshot(),
      turnCounter: this.turnCounter,
      givenUp: this.givenUp,
      paused: this.paused,
      contextView: this.lastContextView,
      conversationHistory: this.cloneMessages(this.conversationHistory),
      llmLogEntries: [...this.llmLogEntries],
    }
  }

  public getRuntimeMonitorSnapshot(botOverride?: MineflayerWithAgents | null): Record<string, unknown> {
    const mineflayer = botOverride ?? this.runtimeMineflayer
    const query = mineflayer ? createQueryRuntime(mineflayer) : null

    return JSON.parse(JSON.stringify({
      now: Date.now(),
      self: query?.self() ?? null,
      actionQueue: this.getActionQueueSnapshot(),
      mission: this.missionManager.getMission(),
      base: this.baseManager.getState(),
      survival: this.survivalManager.getState(),
      watchdog: this.missionManager.getWatchdog(),
      safety: this.missionManager.getSafety(),
      optimizer: this.missionManager.getOptimizer(),
    })) as Record<string, unknown>
  }

  public setPaused(paused: boolean): boolean {
    this.paused = paused
    return this.paused
  }

  public togglePaused(): boolean {
    return this.setPaused(!this.paused)
  }

  public isPaused(): boolean {
    return this.paused
  }

  public getLastLlmInput(): LlmInputSnapshot | null {
    if (!this.lastLlmInputSnapshot)
      return null
    return JSON.parse(JSON.stringify(this.lastLlmInputSnapshot)) as LlmInputSnapshot
  }

  public getLlmLogs(limit?: number): LlmLogEntry[] {
    const entries = [...this.llmLogEntries]
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)
      return entries
    return entries.slice(-Math.floor(limit))
  }

  public getLlmTrace(limit?: number, turnId?: number): LlmTraceEntry[] {
    let entries = [...this.llmTraceEntries]
    if (typeof turnId === 'number' && Number.isFinite(turnId)) {
      const normalizedTurnId = Math.floor(turnId)
      entries = entries.filter(entry => entry.turnId === normalizedTurnId)
    }

    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
      entries = entries.slice(-Math.floor(limit))
    }

    return JSON.parse(JSON.stringify(entries)) as LlmTraceEntry[]
  }

  public forgetConversation(): { ok: true, cleared: string[] } {
    this.conversationHistory = []
    this.lastLlmInputSnapshot = null
    this.activeContextStartIndex = 0
    this.activeContextState = { label: null, startTurnId: this.turnCounter, startedAt: Date.now() }
    this.archivedContexts = []
    this.cachedContextHistoryMessage = null
    this.emitConversationUpdate(false, true)
    return {
      ok: true,
      cleared: ['conversationHistory', 'lastLlmInputSnapshot', 'contextHistory'],
    }
  }

  /**
   * Enter a new task context boundary. Called by the LLM via REPL.
   * If there's already an active context with messages, it is auto-exited first.
   */
  public enterContext(label: string): { ok: true, label: string, turnId: number } {
    const normalizedLabel = (typeof label === 'string' && label.trim()) ? label.trim() : 'unnamed'

    // If the current active context has messages, auto-exit it first
    const activeMessageCount = this.conversationHistory.length - this.activeContextStartIndex
    if (activeMessageCount > 0) {
      this.exitCurrentContext(undefined, 'auto_exit_on_enter')
    }

    this.activeContextState = {
      label: normalizedLabel,
      startTurnId: this.turnCounter,
      startedAt: Date.now(),
    }
    this.activeContextStartIndex = this.conversationHistory.length

    this.appendLlmLog({
      turnId: this.turnCounter,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: 'brain:context',
      tags: ['context', 'enter'],
      text: `Entered context: "${normalizedLabel}"`,
    })

    return { ok: true, label: normalizedLabel, turnId: this.turnCounter }
  }

  /**
   * Exit the current task context, summarize it, and archive it.
   * Called by the LLM via REPL or internally for auto-trim.
   */
  public exitContext(summary?: string): { ok: true, summarized: string, messagesArchived: number } {
    return this.exitCurrentContext(
      typeof summary === 'string' && summary.trim() ? summary.trim() : undefined,
      'explicit',
    )
  }

  private exitCurrentContext(
    providedSummary: string | undefined,
    reason: 'explicit' | 'auto_exit_on_enter' | 'auto_trim',
  ): { ok: true, summarized: string, messagesArchived: number } {
    const activeMessages = this.conversationHistory.slice(this.activeContextStartIndex)
    const startTurnId = this.activeContextState.startTurnId
    const endTurnId = this.turnCounter
    const label = this.activeContextState.label || 'unnamed'

    // Generate summary: prefer LLM-provided, fall back to heuristic
    const summaryText = providedSummary || generateContextSummary({
      messages: activeMessages,
      label,
      llmLogEntries: this.llmLogEntries,
      startTurnId,
      endTurnId,
    })

    const archived: ArchivedContext = {
      label,
      summary: summaryText,
      startTurnId,
      endTurnId,
      messageCount: activeMessages.length,
      archivedAt: Date.now(),
    }

    this.archivedContexts.push(archived)

    // Collapse oldest contexts if prefix is too large
    if (this.archivedContexts.length > MAX_CONTEXT_SUMMARIES_IN_PREFIX) {
      const collapseCount = this.archivedContexts.length - MAX_CONTEXT_SUMMARIES_IN_PREFIX + 1
      this.archivedContexts = collapseOldestContexts(this.archivedContexts, collapseCount)
    }

    // Invalidate the cached prefix message so it's rebuilt next turn
    this.cachedContextHistoryMessage = null

    // Clear the active context messages from conversation history
    // Keep them in memory for history queries but mark the new start index
    this.activeContextStartIndex = this.conversationHistory.length

    // Reset active context state
    this.activeContextState = {
      label: null,
      startTurnId: this.turnCounter,
      startedAt: Date.now(),
    }

    this.appendLlmLog({
      turnId: this.turnCounter,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: 'brain:context',
      tags: ['context', 'exit', reason],
      text: `Exited context: "${label}" (${activeMessages.length} messages archived). Summary: ${summaryText}`,
      metadata: {
        label,
        reason,
        messagesArchived: activeMessages.length,
        summary: summaryText,
        startTurnId,
        endTurnId,
      },
    })

    return {
      ok: true,
      summarized: summaryText,
      messagesArchived: activeMessages.length,
    }
  }

  /**
   * Build the [CONTEXT_HISTORY] prefix message from archived contexts.
   * Caches the result until invalidated by exitContext().
   */
  private getContextHistoryMessage(): string | null {
    if (this.cachedContextHistoryMessage !== null)
      return this.cachedContextHistoryMessage

    const message = buildContextHistoryMessage(this.archivedContexts)
    this.cachedContextHistoryMessage = message
    return message
  }

  /**
   * Auto-trim the active context if it exceeds the safety limit.
   * Summarizes the oldest half and archives it.
   */
  private autoTrimActiveContext(): void {
    const activeMessageCount = this.conversationHistory.length - this.activeContextStartIndex
    if (activeMessageCount <= MAX_ACTIVE_CONTEXT_MESSAGES)
      return

    this.deps.logger.log('INFO', `Brain: Auto-trimming active context (${activeMessageCount} messages > ${MAX_ACTIVE_CONTEXT_MESSAGES} limit)`)

    // Split: archive the oldest half, keep the newest half as active
    const halfPoint = this.activeContextStartIndex + Math.floor(activeMessageCount / 2)
    const oldMessages = this.conversationHistory.slice(this.activeContextStartIndex, halfPoint)

    const summaryText = generateContextSummary({
      messages: oldMessages,
      label: this.activeContextState.label ? `${this.activeContextState.label} (partial)` : '(auto-trimmed)',
      llmLogEntries: this.llmLogEntries,
      startTurnId: this.activeContextState.startTurnId,
      endTurnId: this.turnCounter,
    })

    const archived: ArchivedContext = {
      label: this.activeContextState.label ? `${this.activeContextState.label} (partial)` : '(auto-trimmed)',
      summary: summaryText,
      startTurnId: this.activeContextState.startTurnId,
      endTurnId: this.turnCounter,
      messageCount: oldMessages.length,
      archivedAt: Date.now(),
    }

    this.archivedContexts.push(archived)

    if (this.archivedContexts.length > MAX_CONTEXT_SUMMARIES_IN_PREFIX) {
      const collapseCount = this.archivedContexts.length - MAX_CONTEXT_SUMMARIES_IN_PREFIX + 1
      this.archivedContexts = collapseOldestContexts(this.archivedContexts, collapseCount)
    }

    // Move the start index forward
    this.activeContextStartIndex = halfPoint
    this.cachedContextHistoryMessage = null

    this.appendLlmLog({
      turnId: this.turnCounter,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: 'brain:context',
      tags: ['context', 'auto_trim'],
      text: `Auto-trimmed active context: archived ${oldMessages.length} messages`,
      metadata: {
        archivedCount: oldMessages.length,
        remainingActive: this.conversationHistory.length - halfPoint,
        summary: summaryText,
      },
    })
  }

  public async injectDebugEvent(event: BotEvent): Promise<void> {
    if (!this.runtimeMineflayer) {
      throw new Error('Brain runtime is not initialized yet')
    }

    // Debug-injected perception events bypass the normal Reflex signal path.
    // Refresh context from live bot state first so conscious prompts don't use
    // stale/default environment placeholders.
    if (event.type === 'perception') {
      try {
        this.deps.reflexManager.refreshFromBotState()
      }
      catch (err) {
        this.deps.logger.withError(err as Error).warn('Brain: Failed to refresh reflex context for debug event')
      }
    }

    await this.enqueueEvent(this.runtimeMineflayer, event)
  }

  public async executeDebugRepl(code: string): Promise<DebugReplResult> {
    const startedAt = Date.now()
    if (this.isProcessing || this.isReplEvaluating) {
      return {
        source: 'manual',
        code,
        logs: [],
        actions: [],
        error: 'Brain is currently processing an event. Try again in a moment.',
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      }
    }

    const snapshot = this.deps.reflexManager.getContextSnapshot()
    const actionDefs = new Map(this.deps.taskExecutor.getAvailableActions().map(action => [action.name, action]))
    const normalizedReplCode = this.normalizeReplCode(code)
    const codeToEvaluate = this.repl.canEvaluateAsExpression(normalizedReplCode)
      ? `return (\n${normalizedReplCode}\n)`
      : normalizedReplCode

    this.isReplEvaluating = true
    try {
      const runResult = await this.repl.evaluate(
        codeToEvaluate,
        this.deps.taskExecutor.getAvailableActions(),
        this.createRuntimeGlobals({
          type: 'system_alert',
          payload: { source: 'debug-repl' },
          source: { type: 'system', id: 'debug-repl' },
          timestamp: Date.now(),
        }, snapshot as unknown as Record<string, unknown>),
        async (action: ActionInstruction) => {
          const actionDef = actionDefs.get(action.tool)
          if (actionDef?.followControl === 'detach')
            this.deps.reflexManager.clearFollowTarget()
          return this.deps.taskExecutor.executeActionWithResult(action)
        },
      )

      return {
        source: 'manual',
        code,
        logs: runResult.logs,
        actions: this.toDebugReplActions(runResult.actions),
        returnValue: runResult.returnValue,
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      }
    }
    catch (err) {
      return {
        source: 'manual',
        code,
        logs: [],
        actions: [],
        error: toErrorMessage(err),
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      }
    }
    finally {
      this.isReplEvaluating = false
    }
  }

  private normalizeReplCode(code: string): string {
    return normalizeReplScript(code)
  }

  private getDeterministicAutonomyTemplate(context?: {
    bot?: MineflayerWithAgents
    mission?: null | {
      templatePatternId: string | null
      nextStepId?: string | null
      lastFailureReason?: string | null
      foodStrategyHint?: FoodStrategy | null
      foodPressureLevel?: 'low' | 'medium' | 'high'
    }
    base?: {
      anchor: null | { x: number, y: number, z: number }
      hasBed: boolean
      hasChest: boolean
      hasFurnace: boolean
      isReady: boolean
    }
    survival?: {
      mode: string
      timePhase?: string
      nearbyHostiles?: number
      suggestedTemplates: string[]
      shouldReturnBase: boolean
    }
    safety: {
      status: 'safe' | 'recovering' | 'critical'
      food?: number
      shouldPauseAutonomy: boolean
      deathLoopSuspected: boolean
      recentDamageAgeMs: number | null
    }
    watchdog?: {
      status: 'healthy' | 'idle' | 'stuck'
      queueStalled?: boolean
    }
    optimizer?: {
      failures: Array<{ id: string }>
      templates: Array<{
        patternId: string
        runs: number
        successes: number
        failures: number
        neutral: number
        successRate: number
        lastOutcome: 'success' | 'failure' | 'neutral'
      }>
    }
    strategy?: {
      selectedExperiment: null | { basedOn: string, accepted: boolean }
    }
  }): null | { patternId: string, code: string, kind: 'mission' | 'safety' } {
    const bot = context?.bot
    const mission = context?.mission ?? this.missionManager.getMission()
    const base = context?.base ?? this.baseManager.getState()
    const survival = context?.survival ?? this.survivalManager.getState()
    const safety = context?.safety ?? this.missionManager.getSafety()
    const watchdog = context?.watchdog ?? this.missionManager.getWatchdog()
    const optimizer = context?.optimizer ?? this.missionManager.getOptimizer()
    const strategy = context?.strategy ?? this.missionManager.getStrategy()
    const selectedFailure = strategy.selectedExperiment?.accepted
      ? strategy.selectedExperiment.basedOn
      : optimizer.failures[0]?.id
    const immediateLogSearchDeadEnd = this.isImmediateLogSearchDeadEnd(mission)
    const hasActiveMissionFailure = Boolean(mission?.lastFailureReason)
    const shelterRecoveryAnchored = survival.mode === 'shelter_recovery' && Boolean(base.anchor)
    const shelterTemplateSuggested = shelterRecoveryAnchored
      && survival.suggestedTemplates.includes('base.basic_shelter_setup')
    const urgentFoodTemplateNeeded = mission?.nextStepId === 'collect_food'
      || mission?.nextStepId === 'eat_food'
      || mission?.nextStepId === 'secure_food_buffer'
      || (safety.food ?? 20) <= 12
    const foodStrategyHint = mission?.templatePatternId === 'resource.collect_food_local_scan'
      ? mission.foodStrategyHint ?? null
      : null
    const unsafeHuntSuppressed = selectedFailure === 'unsafe_hunt_under_low_health'
      && foodStrategyHint === 'hunt_local_animals'
      && (safety.status !== 'safe' || (safety.food ?? 20) <= 12 || (survival.nearbyHostiles ?? 0) > 0)
    const foodWatchdogStuck = mission?.templatePatternId === 'resource.collect_food_local_scan'
      && (watchdog.status === 'stuck' || watchdog.queueStalled === true)
    const deadEndSearchSuppressed = selectedFailure === 'food_search_dead_end'
      && (foodStrategyHint === 'search_local_food_waypoint' || foodStrategyHint === 'reset_food_search')
    const stuckFoodSearchSuppressed = foodWatchdogStuck
      && (foodStrategyHint === 'search_local_food_waypoint' || foodStrategyHint === 'reset_food_search')
    const farmSetupSuppressed = selectedFailure === 'farm_setup_low_roi'
      && foodStrategyHint === 'setup_local_wheat_farm'

    if (shelterTemplateSuggested && this.canUseDeterministicTemplate('base.basic_shelter_setup', bot, base, survival)) {
      const shelterPattern = this.patternRuntime.get('base.basic_shelter_setup')
      if (shelterPattern) {
        return {
          patternId: shelterPattern.id,
          code: shelterPattern.code,
          kind: 'mission',
        }
      }
    }

    const templatePerformance = new Map(optimizer.templates.map(template => [template.patternId, template]))
    const candidates: Array<{ patternId: string, kind: 'mission' | 'safety', priority: number }> = []
    const pushCandidate = (patternId: string | null | undefined, kind: 'mission' | 'safety', priority: number) => {
      if (!patternId)
        return
      const existing = candidates.find(candidate => candidate.patternId === patternId)
      if (existing) {
        existing.priority = Math.max(existing.priority, priority)
        if (kind === 'safety')
          existing.kind = 'safety'
        return
      }
      candidates.push({ patternId, kind, priority })
    }

    for (const patternId of survival.suggestedTemplates) {
      const priority = patternId.startsWith('survival.')
        ? 110
        : patternId.startsWith('base.')
          ? 85
          : 75
      pushCandidate(patternId, patternId.startsWith('survival.') ? 'safety' : 'mission', priority)
    }

    if (safety.deathLoopSuspected || selectedFailure === 'death_loop') {
      pushCandidate('survival.death_loop_stabilize', 'safety', 100)
      pushCandidate('survival.cover_heal_recover', 'safety', 90)
    }
    else if (safety.status !== 'safe' && (safety.recentDamageAgeMs !== null || selectedFailure === 'critical_damage_pressure')) {
      pushCandidate('survival.cover_heal_recover', 'safety', 100)
    }
    if (selectedFailure === 'unsafe_hunt_under_low_health') {
      pushCandidate('survival.cover_heal_recover', 'safety', 115)
      if (base.anchor)
        pushCandidate('survival.return_to_safe_base', 'safety', 104)
    }
    if (stuckFoodSearchSuppressed) {
      pushCandidate('survival.cover_heal_recover', 'safety', 118)
      if (base.anchor)
        pushCandidate('survival.return_to_safe_base', 'safety', 132)
    }

    if (
      !safety.shouldPauseAutonomy
      && mission?.templatePatternId
      && !shelterRecoveryAnchored
      && (mission.templatePatternId !== 'resource.collect_food_local_scan' || !unsafeHuntSuppressed && !deadEndSearchSuppressed && !stuckFoodSearchSuppressed && !farmSetupSuppressed)
    ) {
      pushCandidate(mission.templatePatternId, 'mission', 70)
    }

    if (selectedFailure === 'food_insecurity' && urgentFoodTemplateNeeded)
      pushCandidate('resource.collect_food_local_scan', 'mission', 65)
    if (selectedFailure === 'food_search_dead_end' && urgentFoodTemplateNeeded && !deadEndSearchSuppressed)
      pushCandidate('resource.collect_food_local_scan', 'mission', 82)
    if (selectedFailure === 'farm_setup_low_roi' && urgentFoodTemplateNeeded && !farmSetupSuppressed)
      pushCandidate('resource.collect_food_local_scan', 'mission', 72)

    const logMissionStuck = mission?.nextStepId === 'collect_logs' && (watchdog.status === 'stuck' || watchdog.queueStalled === true)
    if (!shelterRecoveryAnchored && (logMissionStuck || immediateLogSearchDeadEnd || (selectedFailure === 'resource_scan_dead_end' && hasActiveMissionFailure))) {
      pushCandidate(
        'resource.log_search_backoff',
        'mission',
        logMissionStuck ? 140 : immediateLogSearchDeadEnd ? 98 : 92,
      )
    }

    if (survival.shouldReturnBase && base.anchor) {
      pushCandidate(
        'survival.return_to_safe_base',
        'safety',
        watchdog.status === 'stuck' || watchdog.queueStalled === true ? 130 : 95,
      )
    }

    const selectedCandidate = candidates
      .map((candidate) => {
        const performance = templatePerformance.get(candidate.patternId)
        const executable = this.canUseDeterministicTemplate(candidate.patternId, bot, base, survival)
        const suppressFoodTemplate = candidate.patternId === 'resource.collect_food_local_scan'
          && (unsafeHuntSuppressed || deadEndSearchSuppressed || stuckFoodSearchSuppressed || farmSetupSuppressed)
        const rawBlocked = performance
          ? (
              (performance.runs >= 2 && performance.failures >= 2 && performance.successes === 0)
              || (performance.runs >= 3 && performance.successRate < 0.34 && performance.lastOutcome === 'failure')
            )
          : false
        const blocked = shelterRecoveryAnchored && candidate.patternId === 'base.basic_shelter_setup'
          ? false
          : rawBlocked || suppressFoodTemplate
        const score = candidate.priority
          + (performance ? performance.successes * 8 : 0)
          + (performance?.lastOutcome === 'success' ? 8 : 0)
          + (performance?.lastOutcome === 'neutral' && candidate.kind === 'safety' ? 2 : 0)
          + (selectedFailure === 'food_search_dead_end'
            && candidate.patternId === 'resource.collect_food_local_scan'
            && !deadEndSearchSuppressed
            ? 14
            : 0)
          - (performance ? performance.failures * 15 : 0)
          - (performance?.lastOutcome === 'failure' ? 20 : 0)
        return {
          ...candidate,
          executable,
          blocked,
          score,
        }
      })
      .filter(candidate => candidate.executable && !candidate.blocked)
      .sort((left, right) => (right.priority - left.priority) || (right.score - left.score))[0]

    if (!selectedCandidate)
      return null

    const pattern = this.patternRuntime.get(selectedCandidate.patternId)
    if (!pattern)
      return null

    return {
      patternId: pattern.id,
      code: pattern.code,
      kind: selectedCandidate.kind,
    }
  }

  private isImmediateLogSearchDeadEnd(mission: null | {
    templatePatternId: string | null
    nextStepId?: string | null
    lastFailureReason?: string | null
  }): boolean {
    if (!mission)
      return false

    const isLogCollectionStep = mission.nextStepId === 'collect_logs'
      || mission.templatePatternId === 'resource.collect_logs_local_scan'
    if (!isLogCollectionStep)
      return false

    const lastFailure = mission.lastFailureReason?.toLowerCase() ?? ''
    if (lastFailure.includes('failed to collect any')
      || lastFailure.includes('no block found')
      || lastFailure.includes('no more')) {
      return true
    }

    if (!lastFailure.includes('gotocoordinate'))
      return false

    return lastFailure.includes('no path')
      || lastFailure.includes('nopath')
      || lastFailure.includes('timeout')
      || lastFailure.includes('stagnation')
  }

  private canUseDeterministicTemplate(
    patternId: string,
    bot: MineflayerWithAgents | undefined,
    base: {
      anchor?: null | { x: number, y: number, z: number }
      hasBed: boolean
      hasChest: boolean
      hasFurnace: boolean
      isReady?: boolean
    },
    survival?: {
      mode?: string
      timePhase?: string
      nearbyHostiles?: number
    },
  ): boolean {
    const items = bot?.bot?.inventory?.items?.() ?? []
    const hasItem = (predicate: (name: string) => boolean) => items.some(item => predicate(item?.name ?? ''))
    const countItems = (predicate: (name: string) => boolean) =>
      items
        .filter(item => predicate(item?.name ?? ''))
        .reduce((sum, item) => sum + (item?.count ?? 0), 0)
    const logCount = countItems(name => name.endsWith('_log'))
    const plankCount = countItems(name => name.endsWith('_planks'))
    const cobblestoneCount = countItems(name => name === 'cobblestone' || name === 'cobbled_deepslate')

    switch (patternId) {
      case 'base.place_bed':
        return !base.hasBed && hasItem(name => name.includes('bed'))
      case 'base.place_furnace':
        return !base.hasFurnace && hasItem(name => name === 'furnace')
      case 'base.place_chest':
        return !base.hasChest && hasItem(name => name === 'chest')
      case 'base.basic_shelter_setup':
      {
        if (survival?.mode === 'shelter_recovery' && Boolean(base.anchor))
          return true
        const shelterPressure = survival?.timePhase === 'night' || (survival?.nearbyHostiles ?? 0) > 0
        const hasShelterBlock = cobblestoneCount > 0 || plankCount > 0 || logCount > 0
        const canCraftChest = !base.hasChest && (hasItem(name => name === 'chest') || plankCount >= 8 || logCount > 0)
        const canCraftFurnace = !base.hasFurnace && (hasItem(name => name === 'furnace') || cobblestoneCount >= 8)
        const canPlaceBed = !base.hasBed && hasItem(name => name.includes('bed'))
        return canPlaceBed || canCraftFurnace || canCraftChest || (shelterPressure && hasShelterBlock)
      }
      default:
        return true
    }
  }

  private toDebugReplActions(actions: Array<{
    action: ActionInstruction
    ok: boolean
    result?: unknown
    error?: string
  }>): DebugReplResult['actions'] {
    return actions.map(item => ({
      tool: item.action.tool,
      params: item.action.params,
      ok: item.ok,
      result: item.result === undefined ? undefined : (typeof item.result === 'string' ? item.result : JSON.stringify(item.result)),
      error: item.error,
    }))
  }

  private cloneMessages(messages: Message[]): Message[] {
    return JSON.parse(JSON.stringify(messages)) as Message[]
  }

  private cloneDebugMessages(messages: Message[]): Array<{ role: string, content: string, reasoning?: string }> {
    return messages.map((message) => {
      const content = typeof message.content === 'string'
        ? message.content
        : JSON.stringify(message.content ?? '')

      return {
        role: message.role,
        content,
        ...(typeof (message as { reasoning?: unknown }).reasoning === 'string'
          ? { reasoning: (message as { reasoning?: string }).reasoning }
          : {}),
      }
    })
  }

  /**
   * Re-emit the current conversation state with full context metadata.
   * Used by the debug dashboard's `request_conversation` handler on reconnect.
   */
  public broadcastConversationState(): void {
    this.emitConversationUpdate(this.isProcessing)
  }

  private emitConversationUpdate(isProcessing: boolean, sessionBoundary?: boolean): void {
    this.debugService.emitConversationUpdate({
      messages: this.cloneDebugMessages(this.conversationHistory),
      isProcessing,
      ...(sessionBoundary && { sessionBoundary }),
      activeContext: {
        label: this.activeContextState.label,
        startTurnId: this.activeContextState.startTurnId,
        messageCount: this.conversationHistory.length - this.activeContextStartIndex,
      },
      archivedContexts: this.archivedContexts.map(ctx => ({
        label: ctx.label,
        summary: ctx.summary,
        turns: ctx.endTurnId - ctx.startTurnId + 1,
        archivedAt: ctx.archivedAt,
      })),
      activeContextStartIndex: this.activeContextStartIndex,
      contextHistoryMessage: this.getContextHistoryMessage(),
    })
  }

  private createRuntimeGlobals(
    event: BotEvent,
    snapshot: Record<string, unknown>,
    mineflayerOverride?: MineflayerWithAgents | null,
  ) {
    const mineflayer = mineflayerOverride ?? this.runtimeMineflayer
    return {
      event,
      snapshot,
      patterns: this.patternRuntime,
      mineflayer,
      bot: mineflayer?.bot,
      llmInput: this.lastLlmInputSnapshot,
      currentInput: this.currentInputEnvelope,
      llmLog: this.llmLogRuntime,
      actionQueue: this.getActionQueueSnapshot(),
      noActionBudget: this.getNoActionBudgetState(),
      errorBurstGuard: this.errorBurstGuardState ? { ...this.errorBurstGuardState } : null,
      mission: this.missionManager.getMission(),
      base: this.baseManager.getState(),
      survival: this.survivalManager.getState(),
      watchdog: this.missionManager.getWatchdog(),
      safety: this.missionManager.getSafety(),
      optimizer: this.missionManager.getOptimizer(),
      strategy: this.missionManager.getStrategy(),
      setNoActionBudget: (value: number) => this.setNoActionFollowupBudget(value),
      getNoActionBudget: () => this.getNoActionBudgetState(),
      forgetConversation: () => this.forgetConversation(),
      enterContext: (label: string) => this.enterContext(label),
      exitContext: (summary?: string) => this.exitContext(summary),
      history: this.historyRuntime,
    }
  }

  private isPlayerChatEvent(event: BotEvent): boolean {
    if (event.type !== 'perception')
      return false
    const signal = event.payload as PerceptionSignal
    return signal.type === 'chat_message'
  }

  private getPlayerChatMessage(event: BotEvent): null | string {
    if (!this.isPlayerChatEvent(event))
      return null

    const signal = event.payload as PerceptionSignal
    const rawMessage = (signal.metadata as Record<string, unknown> | undefined)?.message
    return typeof rawMessage === 'string' ? rawMessage : null
  }

  private isExplicitFollowRequestEvent(event: BotEvent): boolean {
    const message = this.getPlayerChatMessage(event)?.toLowerCase()
    if (!message)
      return false

    return [
      /\bfollow me\b/,
      /\bcome with me\b/,
      /\bcome along\b/,
      /\bstay with me\b/,
      /\bshadow me\b/,
      /\bwalk with me\b/,
      /跟我/,
      /跟着我/,
      /跟随我/,
      /陪我/,
      /跟上/,
    ].some(pattern => pattern.test(message))
  }

  private assertFollowIndependencePolicy(action: ActionInstruction, event: BotEvent): void {
    if (action.tool !== 'followPlayer')
      return

    if (this.isExplicitFollowRequestEvent(event))
      return

    throw new Error('followPlayer is reserved for explicit player requests to follow; stay independent otherwise')
  }

  private isAutonomyTickEvent(event: BotEvent): boolean {
    return event.type === 'system_alert'
      && event.source.type === 'system'
      && event.source.id === AUTONOMY_TICK_SOURCE_ID
  }

  private isDeterministicRecoveryEvent(event: BotEvent): boolean {
    if (event.type !== 'perception')
      return false

    const signal = event.payload as PerceptionSignal
    return signal.type === 'saliency_high'
  }

  private isExecutorFeedbackEvent(event: BotEvent): boolean {
    return event.type === 'feedback'
      && event.source.type === 'system'
      && event.source.id === 'executor'
  }

  private clearGiveUpState(reason: 'player_chat' | 'autonomy_timeout'): void {
    this.givenUp = false
    this.giveUpReason = undefined
    this.givenUpAt = null
    this.appendLlmLog({
      turnId: this.turnCounter,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: 'brain:give_up',
      tags: ['scheduler', 'give_up', 'cleared', reason],
      text: `Cleared giveUp state (${reason})`,
    })
  }

  private maybeRecoverFromGiveUpViaAutonomy(event: BotEvent): boolean {
    if (!this.givenUp || !this.isAutonomyTickEvent(event))
      return false

    if (config.auto.giveUpRecoveryMs <= 0 || this.givenUpAt === null)
      return false

    const elapsedMs = Date.now() - this.givenUpAt
    if (elapsedMs < config.auto.giveUpRecoveryMs)
      return false

    this.appendLlmLog({
      turnId: this.turnCounter,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: 'brain:autonomy_recovery',
      tags: ['autonomy', 'recovery', 'give_up'],
      text: `Autonomy recovery tick after ${elapsedMs}ms`,
      metadata: {
        reason: 'autonomy_recovery_tick',
        recoveryAfterMs: elapsedMs,
        ...(typeof this.giveUpReason === 'string' ? { giveUpReason: this.giveUpReason } : {}),
      },
    })

    this.clearGiveUpState('autonomy_timeout')
    return true
  }

  private suppressAutonomyTick(reason: string, metadata?: Record<string, unknown>): boolean {
    this.deps.logger.withFields({
      reason,
      ...(metadata ? { metadata } : {}),
    }).log('Brain: autonomy tick suppressed')
    this.appendLlmLog({
      turnId: this.turnCounter,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: AUTONOMY_TICK_SOURCE_ID,
      tags: ['scheduler', 'autonomy', 'suppressed', reason],
      text: `Suppressed autonomy tick: ${reason}`,
      ...(metadata ? { metadata } : {}),
    })
    return true
  }

  private shouldSuppressAutonomyTick(event: BotEvent, bot: MineflayerWithAgents): boolean {
    if (!this.isAutonomyTickEvent(event))
      return false

    const runtimeReadyFlag = typeof (bot as { ready?: unknown }).ready === 'boolean'
    if (runtimeReadyFlag && !bot.bot?.entity?.position) {
      return this.suppressAutonomyTick('disconnected', {
        eventSource: event.source.id,
        ready: (bot as { ready?: boolean }).ready ?? null,
      })
    }

    const now = Date.now()
    const actionQueue = this.getActionQueueSnapshot()
    if (actionQueue.executing) {
      return this.suppressAutonomyTick('control_action_executing', {
        executingTool: actionQueue.executing.tool,
        startedAt: actionQueue.executing.startedAt ?? null,
        queueCounts: actionQueue.counts,
      })
    }

    if (actionQueue.counts.pending > 0) {
      return this.suppressAutonomyTick('control_action_pending', {
        queueCounts: actionQueue.counts,
      })
    }

    if (actionQueue.counts.total >= config.auto.maxActionsPerCycle) {
      return this.suppressAutonomyTick('action_queue_busy', {
        queueCounts: actionQueue.counts,
        queueLimit: config.auto.maxActionsPerCycle,
      })
    }

    if (this.queue.length > 0) {
      return this.suppressAutonomyTick('event_queue_busy', {
        pendingEvents: this.queue.length,
      })
    }

    if (config.auto.cooldownMs > 0 && this.lastPlayerChatAt > 0) {
      const sincePlayerChatMs = now - this.lastPlayerChatAt
      if (sincePlayerChatMs < config.auto.cooldownMs) {
        return this.suppressAutonomyTick('recent_player_chat', {
          sincePlayerChatMs,
          cooldownMs: config.auto.cooldownMs,
        })
      }
    }

    if (config.auto.cooldownMs > 0 && this.lastAutonomyTurnAt > 0) {
      const sinceLastAutonomyMs = now - this.lastAutonomyTurnAt
      if (sinceLastAutonomyMs < config.auto.cooldownMs) {
        return this.suppressAutonomyTick('autonomy_cooldown', {
          sinceLastAutonomyMs,
          cooldownMs: config.auto.cooldownMs,
        })
      }
    }

    this.lastAutonomyTurnAt = now
    return false
  }

  private getNoActionBudgetState(): NoActionBudgetState {
    return {
      remaining: this.noActionFollowupBudgetRemaining,
      default: NO_ACTION_FOLLOWUP_BUDGET_DEFAULT,
      max: NO_ACTION_FOLLOWUP_BUDGET_MAX,
    }
  }

  private resetNoActionFollowupBudget(reason: 'player_chat' | 'manual'): NoActionBudgetState {
    this.noActionFollowupBudgetRemaining = NO_ACTION_FOLLOWUP_BUDGET_DEFAULT
    this.noActionFollowupLastSignature = null
    this.noActionFollowupStagnationCount = 0
    this.appendLlmLog({
      turnId: this.turnCounter,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: 'brain:no_action_budget',
      tags: ['scheduler', 'no_action', 'budget_reset', reason],
      text: `No-action follow-up budget reset (${reason})`,
      metadata: {
        budget: this.getNoActionBudgetState(),
      },
    })
    return this.getNoActionBudgetState()
  }

  private setNoActionFollowupBudget(value: number): { ok: true } & NoActionBudgetState {
    const normalizedRaw = Number(value)
    const normalized = Number.isFinite(normalizedRaw)
      ? Math.floor(normalizedRaw)
      : this.noActionFollowupBudgetRemaining
    const clamped = Math.max(0, Math.min(NO_ACTION_FOLLOWUP_BUDGET_MAX, normalized))
    this.noActionFollowupBudgetRemaining = clamped
    this.noActionFollowupLastSignature = null
    this.noActionFollowupStagnationCount = 0

    this.appendLlmLog({
      turnId: this.turnCounter,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: 'brain:no_action_budget',
      tags: ['scheduler', 'no_action', 'budget_set'],
      text: `No-action follow-up budget set to ${clamped}`,
      metadata: {
        requested: value,
        budget: this.getNoActionBudgetState(),
      },
    })

    return {
      ok: true,
      ...this.getNoActionBudgetState(),
    }
  }

  private buildNoActionSignature(returnValue: string | undefined, logs: string[]): string {
    const returnPart = truncateForPrompt(returnValue ?? 'undefined', 320)
    const logsPart = logs.slice(-3).map(line => truncateForPrompt(line, 140)).join('|')
    return `${returnPart}||${logsPart}`
  }

  private emitNoActionBudgetDebugChat(
    bot: MineflayerWithAgents,
    reason: 'no_action_budget_exhausted' | 'no_action_stagnated',
  ): void {
    const message = reason === 'no_action_budget_exhausted'
      ? `[debug] no-action follow-up budget exhausted (remaining=0).`
      : `[debug] no-action follow-up blocked due to stagnant eval loop.`

    try {
      bot.bot.chat(message)
    }
    catch (err) {
      this.deps.logger.withError(err as Error).warn('Brain: Failed to send no-action budget debug chat')
    }
  }

  private isErrorLlmLogEntry(entry: LlmLogEntry): boolean {
    if (entry.kind === 'repl_error')
      return true

    if (entry.kind === 'repl_result') {
      const errorCount = Number((entry.metadata as Record<string, unknown> | undefined)?.errorCount ?? 0)
      return Number.isFinite(errorCount) && errorCount > 0
    }

    if (entry.kind === 'feedback') {
      const tags = new Set(entry.tags.map(tag => tag.toLowerCase()))
      return tags.has('error') || tags.has('failure')
    }

    return false
  }

  private describeErrorLlmLogEntry(entry: LlmLogEntry): string {
    return `${entry.kind}: ${truncateForPrompt(entry.text, 140)}`
  }

  private emitAutonomyDiagnosis(
    turnId: number,
    event: BotEvent,
    mission: ReturnType<MissionManager['getMission']>,
    watchdog: ReturnType<MissionManager['getWatchdog']>,
    safety: ReturnType<MissionManager['getSafety']>,
    optimizer: ReturnType<MissionManager['getOptimizer']>,
    strategy: ReturnType<MissionManager['getStrategy']>,
    base: ReturnType<BaseManager['getState']>,
    survival: ReturnType<SurvivalManager['getState']>,
  ): void {
    if (!mission)
      return

    const decision = this.diagnosisManager.observe({
      event,
      mission,
      watchdog,
      safety,
      optimizer,
      strategy,
      base,
      survival,
      actionQueue: this.getActionQueueSnapshot(),
    })
    if (!decision)
      return

    const { diagnosis, shouldReflectWithLlm } = decision
    this.deps.logger.withFields({
      trigger: diagnosis.trigger,
      severity: diagnosis.severity,
      rootCause: diagnosis.rootCause,
      summary: diagnosis.summary,
      evidence: diagnosis.evidence,
      recommendations: diagnosis.recommendations,
      suggestedTemplate: diagnosis.suggestedTemplate,
    }).log('Brain: autonomy diagnosis')
    this.appendLlmLog({
      turnId,
      kind: 'scheduler',
      eventType: event.type,
      sourceType: event.source.type,
      sourceId: 'autonomy:diagnosis',
      tags: ['scheduler', 'autonomy', 'diagnosis', diagnosis.rootCause, diagnosis.severity],
      text: `${diagnosis.rootCause}: ${truncateForPrompt(diagnosis.summary, 220)}`,
      metadata: {
        trigger: diagnosis.trigger,
        evidence: diagnosis.evidence,
        recommendations: diagnosis.recommendations,
        suggestedTemplate: diagnosis.suggestedTemplate,
      },
    })
    this.learningJournal.record({
      type: 'diagnosis',
      at: Date.now(),
      turnId,
      trigger: diagnosis.trigger,
      severity: diagnosis.severity,
      rootCause: diagnosis.rootCause,
      summary: diagnosis.summary,
      suggestedTemplate: diagnosis.suggestedTemplate,
      missionStep: mission.nextStepId,
      missionTemplate: mission.templatePatternId,
      survivalMode: survival.mode,
      safetyStatus: safety.status,
      watchdogStatus: watchdog.status,
      rewardTotal: optimizer.telemetry.reward.total,
      strategyId: strategy.active.id,
      strategyVersion: strategy.active.version,
      selectedExperimentId: strategy.selectedExperiment?.id ?? null,
    })

    if (!shouldReflectWithLlm || this.isAutonomyDiagnosisReflectionRunning)
      return

    void this.runAutonomyDiagnosisReflection(turnId, diagnosis, {
      mission,
      watchdog,
      safety,
      optimizer,
      strategy,
      base,
      survival,
      actionQueue: this.getActionQueueSnapshot(),
    })
  }

  private async runAutonomyDiagnosisReflection(
    turnId: number,
    diagnosis: {
      trigger: 'autonomy_tick' | 'autonomy_recovery_tick'
      severity: 'critical' | 'high' | 'medium' | 'low'
      rootCause: string
      summary: string
      evidence: string[]
      recommendations: string[]
      suggestedTemplate: string | null
      signature: string
    },
    context: {
      mission: NonNullable<ReturnType<MissionManager['getMission']>>
      watchdog: ReturnType<MissionManager['getWatchdog']>
      safety: ReturnType<MissionManager['getSafety']>
      optimizer: ReturnType<MissionManager['getOptimizer']>
      strategy: ReturnType<MissionManager['getStrategy']>
      base: ReturnType<BaseManager['getState']>
      survival: ReturnType<SurvivalManager['getState']>
      actionQueue: ActionQueueSnapshot
    },
  ): Promise<void> {
    if (!config.openai.apiKey || !config.openai.model)
      return

    this.isAutonomyDiagnosisReflectionRunning = true
    try {
      const messages: Message[] = [
        {
          role: 'system',
          content: 'You diagnose an autonomous Minecraft bot. Reply in compact plain text with exactly three lines: root_cause=..., leverage=..., next_policy=....',
        },
        {
          role: 'user',
          content: JSON.stringify({
            diagnosis,
            mission: {
              stage: context.mission.stage,
              nextStepId: context.mission.nextStepId,
              reason: context.mission.reason,
              lastFailureReason: context.mission.lastFailureReason,
            },
            watchdog: {
              status: context.watchdog.status,
              reason: context.watchdog.reason,
            },
            safety: {
              status: context.safety.status,
              health: context.safety.health,
              food: context.safety.food,
              reason: context.safety.reason,
            },
            survival: {
              mode: context.survival.mode,
              recoveryPhase: context.survival.recoveryPhase,
              reason: context.survival.reason,
            },
            optimizer: {
              reward: context.optimizer.telemetry.reward.total,
              topFailure: context.optimizer.failures[0] ?? null,
              nextTask: context.optimizer.nextTask ?? null,
            },
            actionQueue: context.actionQueue,
          }),
        },
      ]

      const result = await Promise.race([
        this.deps.llmAgent.callLLM({
          messages,
          reasoning: { effort: 'low' },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('LLM diagnosis call timed out after 30s')), LLM_DIAGNOSIS_TIMEOUT_MS),
        ),
      ])
      const reflection = truncateForPrompt(result.text?.trim() || 'empty diagnosis response', 320)
      this.diagnosisManager.noteReflection()
      this.deps.logger.withFields({
        trigger: diagnosis.trigger,
        rootCause: diagnosis.rootCause,
        reflection,
      }).log('Brain: autonomy llm diagnosis')
      this.learningJournal.record({
        type: 'diagnosis_reflection',
        at: Date.now(),
        turnId,
        trigger: diagnosis.trigger,
        rootCause: diagnosis.rootCause,
        reflection,
        model: config.openai.model,
      })
      this.appendLlmLog({
        turnId,
        kind: 'llm_attempt',
        eventType: 'system_alert',
        sourceType: 'system',
        sourceId: 'autonomy:diagnosis',
        tags: ['llm', 'autonomy', 'diagnosis', 'reflection'],
        text: reflection,
        metadata: {
          signature: diagnosis.signature,
          usage: result.usage,
        },
      })
    }
    catch (err) {
      this.learningJournal.record({
        type: 'diagnosis_reflection_error',
        at: Date.now(),
        turnId,
        trigger: diagnosis.trigger,
        rootCause: diagnosis.rootCause,
        error: toErrorMessage(err),
        model: config.openai.model,
      })
      this.appendLlmLog({
        turnId,
        kind: 'scheduler',
        eventType: 'system_alert',
        sourceType: 'system',
        sourceId: 'autonomy:diagnosis',
        tags: ['scheduler', 'autonomy', 'diagnosis', 'llm_error'],
        text: truncateForPrompt(`Diagnosis reflection failed: ${toErrorMessage(err)}`, 260),
      })
      this.deps.logger.withError(err as Error).warn('Brain: autonomy diagnosis reflection failed')
    }
    finally {
      this.isAutonomyDiagnosisReflectionRunning = false
    }
  }

  private collectRecentErrorTurns(windowTurns = ERROR_BURST_WINDOW_TURNS): {
    recentTurnIds: number[]
    errorTurnIds: number[]
    summaries: string[]
  } {
    const turnIds: number[] = []
    const seen = new Set<number>()

    for (let index = this.llmLogEntries.length - 1; index >= 0; index--) {
      const entry = this.llmLogEntries[index]
      if (!entry || entry.kind !== 'turn_input')
        continue
      if (seen.has(entry.turnId))
        continue
      seen.add(entry.turnId)
      turnIds.push(entry.turnId)
      if (turnIds.length >= windowTurns)
        break
    }

    const entriesByTurnId = new Map<number, LlmLogEntry[]>()
    for (const turnId of turnIds)
      entriesByTurnId.set(turnId, [])

    for (const entry of this.llmLogEntries) {
      const bucket = entriesByTurnId.get(entry.turnId)
      if (!bucket)
        continue
      bucket.push(entry)
    }

    const errorTurnIds: number[] = []
    const summaries: string[] = []
    for (const turnId of turnIds) {
      const turnEntries = entriesByTurnId.get(turnId) ?? []
      const errors = turnEntries.filter(entry => this.isErrorLlmLogEntry(entry))
      if (errors.length === 0)
        continue
      errorTurnIds.push(turnId)
      const evidence = errors.slice(0, 2).map(entry => this.describeErrorLlmLogEntry(entry)).join(' | ')
      summaries.push(`turn=${turnId} ${evidence}`)
    }

    return {
      recentTurnIds: turnIds,
      errorTurnIds,
      summaries,
    }
  }

  private shouldSuppressErrorBurstGuardForRecoverableLogSearch(
    errorSummaries: string[],
    mission: ReturnType<MissionManager['getMission']>,
  ): boolean {
    if (!mission)
      return false

    const isCollectLogsMission = mission.nextStepId === 'collect_logs'
      || mission.templatePatternId === 'resource.collect_logs_local_scan'
    if (!isCollectLogsMission)
      return false

    const recoverableNavigationErrors = errorSummaries.filter((summary) => {
      const normalized = summary.toLowerCase()
      if (!normalized.includes('gotocoordinate'))
        return false
      return normalized.includes('reason=nopath')
        || normalized.includes('no path')
        || normalized.includes('reason=stagnation')
        || normalized.includes('stagnation')
    })

    const recoverableGatherErrors = errorSummaries.filter((summary) => {
      const normalized = summary.toLowerCase()
      if (!normalized.includes('gatherwood'))
        return false
      return normalized.includes('could not gather wood')
        || normalized.includes('reachable nearby tree')
        || normalized.includes('failed to collect any')
    })

    return recoverableNavigationErrors.length >= ERROR_BURST_THRESHOLD
      || recoverableGatherErrors.length >= ERROR_BURST_THRESHOLD
  }

  private shouldSuppressErrorBurstGuardForRecoverableBootstrapCrafting(
    errorSummaries: string[],
    mission: ReturnType<MissionManager['getMission']>,
  ): boolean {
    if (!mission)
      return false

    const isBootstrapMission = mission.stage === 'gather_wood'
      || mission.stage === 'craft_stone_tools'
      || mission.nextStepId === 'craft_planks'
      || mission.nextStepId === 'craft_sticks'
      || mission.nextStepId === 'craft_wooden_pickaxe'
      || mission.nextStepId === 'collect_cobblestone'
    if (!isBootstrapMission)
      return false

    const recoverableBootstrapErrors = errorSummaries.filter((summary) => {
      const normalized = summary.toLowerCase()
      const mentionsCollectStone = normalized.includes('collectblocks')
        || normalized.includes('collect stone')
      if (!mentionsCollectStone)
        return false

      return normalized.includes('could not craft any pickaxe')
        || normalized.includes('don\'t have right tools to harvest stone')
    })

    return recoverableBootstrapErrors.length >= ERROR_BURST_THRESHOLD
  }

  private maybeActivateErrorBurstGuard(
    bot: MineflayerWithAgents,
    event: BotEvent,
    turnId: number,
  ): void {
    if (this.errorBurstGuardState)
      return

    if (turnId <= this.errorBurstGuardSuppressUntilTurnId)
      return

    const { recentTurnIds, errorTurnIds, summaries } = this.collectRecentErrorTurns(ERROR_BURST_WINDOW_TURNS)
    if (errorTurnIds.length < ERROR_BURST_THRESHOLD)
      return

    if (this.shouldSuppressErrorBurstGuardForRecoverableLogSearch(summaries, this.missionManager.getMission())) {
      this.appendLlmLog({
        turnId,
        kind: 'scheduler',
        eventType: event.type,
        sourceType: event.source.type,
        sourceId: ERROR_BURST_GUARD_SOURCE_ID,
        tags: ['scheduler', 'error_burst', 'suppressed', 'recoverable_log_search'],
        text: 'Suppressed error burst guard for recoverable collect_logs navigation failures',
        metadata: {
          errorTurnIds,
          recentErrorSummary: summaries.slice(0, ERROR_BURST_WINDOW_TURNS),
        },
      })
      return
    }

    if (this.shouldSuppressErrorBurstGuardForRecoverableBootstrapCrafting(summaries, this.missionManager.getMission())) {
      this.appendLlmLog({
        turnId,
        kind: 'scheduler',
        eventType: event.type,
        sourceType: event.source.type,
        sourceId: ERROR_BURST_GUARD_SOURCE_ID,
        tags: ['scheduler', 'error_burst', 'suppressed', 'recoverable_bootstrap_crafting'],
        text: 'Suppressed error burst guard for recoverable early bootstrap crafting failures',
        metadata: {
          errorTurnIds,
          recentErrorSummary: summaries.slice(0, ERROR_BURST_WINDOW_TURNS),
        },
      })
      return
    }

    const recentErrorSummary = summaries.slice(0, ERROR_BURST_WINDOW_TURNS)
    this.errorBurstGuardState = {
      threshold: ERROR_BURST_THRESHOLD,
      windowTurns: ERROR_BURST_WINDOW_TURNS,
      errorTurnCount: errorTurnIds.length,
      recentTurnIds,
      recentErrorSummary,
      triggeredAtTurnId: turnId,
    }

    this.appendLlmLog({
      turnId,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: ERROR_BURST_GUARD_SOURCE_ID,
      tags: ['scheduler', 'error_burst', 'guard_triggered', 'error'],
      text: `Error burst guard activated (${errorTurnIds.length}/${Math.max(recentTurnIds.length, ERROR_BURST_WINDOW_TURNS)} recent turns contain errors)`,
      metadata: {
        threshold: ERROR_BURST_THRESHOLD,
        windowTurns: ERROR_BURST_WINDOW_TURNS,
        errorTurnIds,
        recentErrorSummary,
      },
    })

    if (event.source.type === 'system' && event.source.id === ERROR_BURST_GUARD_SOURCE_ID)
      return

    void this.enqueueEvent(bot, {
      type: 'system_alert',
      payload: {
        reason: 'error_burst_guard',
        threshold: ERROR_BURST_THRESHOLD,
        windowTurns: ERROR_BURST_WINDOW_TURNS,
        errorTurnCount: errorTurnIds.length,
        recentErrorSummary,
        guidance: 'Too many recent errors. Call giveUp(...) and send one chat explanation.',
      },
      source: { type: 'system', id: ERROR_BURST_GUARD_SOURCE_ID },
      timestamp: Date.now(),
    }).catch(err => this.deps.logger.withError(err).error('Brain: Failed to enqueue error-burst guard alert'))
  }

  private clearErrorBurstGuardState(turnId: number, reason: 'resolved' | 'manual'): void {
    if (!this.errorBurstGuardState)
      return

    this.appendLlmLog({
      turnId,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: ERROR_BURST_GUARD_SOURCE_ID,
      tags: ['scheduler', 'error_burst', 'guard_cleared', reason],
      text: `Error burst guard cleared (${reason})`,
      metadata: {
        guard: { ...this.errorBurstGuardState },
      },
    })

    this.errorBurstGuardSuppressUntilTurnId = turnId + ERROR_BURST_WINDOW_TURNS
    this.errorBurstGuardState = null
  }

  private updateErrorBurstGuardCompletion(
    turnId: number,
    actions: Array<{
      action: ActionInstruction
      ok: boolean
    }>,
  ): void {
    if (!this.errorBurstGuardState)
      return

    const hasGiveUp = actions.some(item => item.action.tool === 'giveUp' && item.ok)
    const hasChat = actions.some(item => item.action.tool === 'chat' && item.ok)

    if (hasGiveUp && hasChat) {
      this.clearErrorBurstGuardState(turnId, 'resolved')
      return
    }

    if (hasGiveUp || hasChat) {
      this.appendLlmLog({
        turnId,
        kind: 'scheduler',
        eventType: 'system_alert',
        sourceType: 'system',
        sourceId: ERROR_BURST_GUARD_SOURCE_ID,
        tags: ['scheduler', 'error_burst', 'guard_pending'],
        text: 'Error burst guard still pending: this turn must include both giveUp and chat actions',
      })
    }
  }

  private appendLlmLog(entry: {
    turnId: number
    kind: LlmLogEntryKind
    eventType: string
    sourceType: string
    sourceId: string
    tags?: string[]
    text: string
    metadata?: Record<string, unknown>
  }): void {
    const normalized: LlmLogEntry = {
      id: ++this.llmLogIdCounter,
      turnId: entry.turnId,
      kind: entry.kind,
      timestamp: Date.now(),
      eventType: entry.eventType,
      sourceType: entry.sourceType,
      sourceId: entry.sourceId,
      tags: entry.tags ?? [],
      text: entry.text,
      metadata: entry.metadata,
    }

    this.llmLogEntries.push(normalized)
    if (this.llmLogEntries.length > 1000) {
      this.llmLogEntries.shift()
    }
  }

  private touchActionQueue(): void {
    this.actionQueueUpdatedAt = Date.now()
    if (this.activeControlAction === null) {
      this.resolveActionSlotDrain()
    }
  }

  private resolveActionSlotDrain(): void {
    if (this.actionSlotDrainResolver) {
      const resolve = this.actionSlotDrainResolver
      this.actionSlotDrainResolver = null
      this.clearActionSlotDrainTimeout()
      resolve()
    }
  }

  private clearActionSlotDrainTimeout(): void {
    if (this.actionSlotDrainTimeoutId !== null) {
      clearTimeout(this.actionSlotDrainTimeoutId)
      this.actionSlotDrainTimeoutId = null
    }
  }

  private waitForActionSlotEmpty(timeoutMs: number): Promise<void> {
    if (this.activeControlAction === null)
      return Promise.resolve()

    // Reentrant: resolve any outstanding drain promise before replacing
    if (this.actionSlotDrainResolver) {
      this.actionSlotDrainResolver()
      this.clearActionSlotDrainTimeout()
    }

    return new Promise<void>((resolve) => {
      this.actionSlotDrainResolver = resolve
      this.actionSlotDrainTimeoutId = setTimeout(() => {
        this.deps.logger.warn('Brain: action slot drain timed out, proceeding anyway')
        this.resolveActionSlotDrain()
      }, timeoutMs)
    })
  }

  private cloneActionParams(params: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse(JSON.stringify(params)) as Record<string, unknown>
  }

  private toActionQueueEntryView(entry: ControlActionQueueEntry): ActionQueueEntryView {
    return {
      id: entry.id,
      tool: entry.action.tool,
      params: this.cloneActionParams(entry.action.params),
      state: entry.state,
      enqueuedAt: entry.enqueuedAt,
      sourceTurnId: entry.sourceTurnId,
      startedAt: entry.startedAt,
      finishedAt: entry.finishedAt,
      result: entry.result,
      error: entry.error,
    }
  }

  private pushRecentControlAction(entry: ControlActionQueueEntry): void {
    this.recentControlActions.push({
      ...entry,
      action: {
        tool: entry.action.tool,
        params: this.cloneActionParams(entry.action.params),
      },
    })
    if (this.recentControlActions.length > ACTION_QUEUE_RECENT_HISTORY_LIMIT) {
      this.recentControlActions.shift()
    }
  }

  private getActionQueueSnapshot(): ActionQueueSnapshot {
    const executing = this.activeControlAction ? this.toActionQueueEntryView(this.activeControlAction) : null
    const pending = this.pendingControlActions.map(entry => this.toActionQueueEntryView(entry))
    const recent = this.recentControlActions.map(entry => this.toActionQueueEntryView(entry))
    const executingCount = executing ? 1 : 0
    const pendingCount = pending.length

    return {
      executing,
      pending,
      recent,
      capacity: {
        total: MAX_QUEUED_CONTROL_ACTIONS,
        executing: 1,
        pending: MAX_PENDING_CONTROL_ACTIONS,
      },
      counts: {
        total: executingCount + pendingCount,
        executing: executingCount,
        pending: pendingCount,
      },
      updatedAt: this.actionQueueUpdatedAt,
    }
  }

  private isQueueConsumingControlAction(action: ActionInstruction, actionDef: Action | undefined): boolean {
    if (action.tool === 'chat' || action.tool === 'skip' || action.tool === 'stop')
      return false

    if (!actionDef)
      return false

    if (actionDef?.readonly)
      return false

    return actionDef.execution === 'async'
  }

  private clearPendingControlActions(state: Extract<ActionQueueEntryState, 'cancelled' | 'failed'>): number {
    if (this.pendingControlActions.length === 0)
      return 0

    const clearedAt = Date.now()
    const cleared = this.pendingControlActions.splice(0, this.pendingControlActions.length)
    for (const entry of cleared) {
      entry.state = state
      entry.finishedAt = clearedAt
      entry.error = state === 'failed' ? entry.error : entry.error ?? 'Cleared from action queue'
      this.pushRecentControlAction(entry)
    }
    this.touchActionQueue()
    return cleared.length
  }

  private async enqueueControlAction(
    bot: MineflayerWithAgents,
    action: ActionInstruction,
    sourceTurnId: number,
  ): Promise<unknown> {
    const queueSize = this.pendingControlActions.length + (this.activeControlAction ? 1 : 0)
    if (queueSize >= MAX_QUEUED_CONTROL_ACTIONS) {
      throw new Error(`Action queue full (${queueSize}/${MAX_QUEUED_CONTROL_ACTIONS}). Use stop() or wait for completion.`)
    }

    const entry: ControlActionQueueEntry = {
      id: ++this.nextControlActionId,
      action: {
        tool: action.tool,
        params: this.cloneActionParams(action.params),
      },
      sourceTurnId,
      state: 'pending',
      enqueuedAt: Date.now(),
    }
    this.pendingControlActions.push(entry)
    this.touchActionQueue()

    this.appendLlmLog({
      turnId: sourceTurnId,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: 'brain:action_queue',
      tags: ['scheduler', 'action_queue', 'enqueued'],
      text: `Queued control action #${entry.id}: ${entry.action.tool}`,
      metadata: {
        actionId: entry.id,
        pendingCount: this.pendingControlActions.length,
      },
    })

    this.startControlActionWorker(bot)
    return {
      queued: true,
      actionId: entry.id,
      state: entry.state,
      pendingAhead: Math.max(0, this.pendingControlActions.length - 1),
      queue: this.getActionQueueSnapshot().counts,
    }
  }

  private startControlActionWorker(bot: MineflayerWithAgents): void {
    if (this.isActionWorkerRunning)
      return

    this.isActionWorkerRunning = true
    setImmediate(() => {
      void this.runControlActionWorker(bot)
    })
  }

  private async runControlActionWorker(bot: MineflayerWithAgents): Promise<void> {
    try {
      while (this.pendingControlActions.length > 0) {
        const entry = this.pendingControlActions.shift()!
        const runtimeReadyFlag = typeof (bot as { ready?: unknown }).ready === 'boolean'
        if (runtimeReadyFlag && !bot.bot?.entity?.position) {
          entry.state = 'cancelled'
          entry.error = 'Cancelled due to disconnect'
          entry.finishedAt = Date.now()
          this.pushRecentControlAction(entry)

          const clearedCount = this.clearPendingControlActions('cancelled')

          this.appendLlmLog({
            turnId: entry.sourceTurnId,
            kind: 'scheduler',
            eventType: 'feedback',
            sourceType: 'system',
            sourceId: 'brain:action_queue',
            tags: ['scheduler', 'action_queue', 'cancelled', 'disconnected', entry.action.tool],
            text: `Control action #${entry.id} cancelled: ${entry.action.tool}`,
            metadata: {
              actionId: entry.id,
              reason: 'disconnected',
              clearedPendingCount: clearedCount,
            },
          })

          this.activeControlAction = null
          this.touchActionQueue()
          continue
        }
        entry.state = 'executing'
        entry.startedAt = Date.now()
        this.activeControlAction = entry
        this.touchActionQueue()

        this.appendLlmLog({
          turnId: entry.sourceTurnId,
          kind: 'scheduler',
          eventType: 'system_alert',
          sourceType: 'system',
          sourceId: 'brain:action_queue',
          tags: ['scheduler', 'action_queue', 'executing'],
          text: `Executing control action #${entry.id}: ${entry.action.tool}`,
          metadata: {
            actionId: entry.id,
          },
        })

        const actionDef = this.deps.taskExecutor.getAvailableActions().find(item => item.name === entry.action.tool)
        if (actionDef?.followControl === 'detach')
          this.deps.reflexManager.clearFollowTarget()

        const cancellationToken = createCancellationToken()
        this.currentCancellationToken = cancellationToken

        try {
          const result = await this.deps.taskExecutor.executeActionWithResult(entry.action, cancellationToken)
          const explicitFailure = getExplicitActionFailure(result)
          if (explicitFailure?.reason === 'interrupted') {
            entry.state = 'cancelled'
            entry.error = explicitFailure.message ?? 'Interrupted'
            entry.finishedAt = Date.now()
            this.pushRecentControlAction(entry)

            this.appendLlmLog({
              turnId: entry.sourceTurnId,
              kind: 'scheduler',
              eventType: 'feedback',
              sourceType: 'system',
              sourceId: 'brain:action_queue',
              tags: ['scheduler', 'action_queue', 'cancelled', entry.action.tool],
              text: `Control action #${entry.id} cancelled: ${entry.action.tool}`,
              metadata: {
                actionId: entry.id,
                reason: 'interrupted',
              },
            })

            this.activeControlAction = null
            this.touchActionQueue()
            continue
          }
          if (explicitFailure) {
            const detail = explicitFailure.message ?? explicitFailure.reason ?? 'Action reported ok=false'
            const reasonSuffix = explicitFailure.reason ? ` [reason=${explicitFailure.reason}]` : ''
            throw new Error(`${detail}${reasonSuffix}`)
          }

          const cancelledByStop = cancellationToken.isCancelled || this.stopCancelledControlActionIds.has(entry.id)
          if (cancelledByStop) {
            entry.state = 'cancelled'
            entry.error = 'Cancelled by stop action'
            entry.finishedAt = Date.now()
            this.pushRecentControlAction(entry)

            this.appendLlmLog({
              turnId: entry.sourceTurnId,
              kind: 'scheduler',
              eventType: 'feedback',
              sourceType: 'system',
              sourceId: 'brain:action_queue',
              tags: ['scheduler', 'action_queue', 'cancelled', entry.action.tool],
              text: `Control action #${entry.id} cancelled: ${entry.action.tool}`,
              metadata: {
                actionId: entry.id,
                reason: 'stop',
              },
            })

            this.stopCancelledControlActionIds.delete(entry.id)
            this.activeControlAction = null
            this.touchActionQueue()
            continue
          }

          entry.state = 'succeeded'
          entry.result = result
          entry.finishedAt = Date.now()
          this.pushRecentControlAction(entry)
          this.completedControlActionsSinceLastFeedback++
          this.lastControlActionErrorSignature = null
          this.consecutiveIdenticalControlErrors = 0

          this.appendLlmLog({
            turnId: entry.sourceTurnId,
            kind: 'scheduler',
            eventType: 'feedback',
            sourceType: 'system',
            sourceId: 'brain:action_queue',
            tags: ['scheduler', 'action_queue', 'success', entry.action.tool],
            text: `Control action #${entry.id} succeeded: ${entry.action.tool}`,
          })

          this.activeControlAction = null
          this.touchActionQueue()

          if (this.pendingControlActions.length === 0) {
            const completedCount = this.completedControlActionsSinceLastFeedback
            this.completedControlActionsSinceLastFeedback = 0
            await this.enqueueEvent(bot, {
              type: 'feedback',
              payload: {
                status: 'success',
                action: entry.action,
                result: entry.result,
                summary: {
                  queueDrained: true,
                  completedCount,
                },
              },
              source: { type: 'system', id: 'executor' },
              timestamp: Date.now(),
            })
          }
        }
        catch (err) {
          const interrupted = err instanceof ActionError && err.code === 'INTERRUPTED'
          const cancelledByStop = cancellationToken.isCancelled
            || interrupted
            || this.stopCancelledControlActionIds.has(entry.id)

          if (cancelledByStop) {
            entry.state = 'cancelled'
            entry.error = 'Cancelled by stop action'
            entry.finishedAt = Date.now()
            this.pushRecentControlAction(entry)

            this.appendLlmLog({
              turnId: entry.sourceTurnId,
              kind: 'scheduler',
              eventType: 'feedback',
              sourceType: 'system',
              sourceId: 'brain:action_queue',
              tags: ['scheduler', 'action_queue', 'cancelled', entry.action.tool],
              text: `Control action #${entry.id} cancelled: ${entry.action.tool}`,
              metadata: {
                actionId: entry.id,
                reason: interrupted ? 'interrupted' : 'stop',
              },
            })

            this.stopCancelledControlActionIds.delete(entry.id)
            this.activeControlAction = null
            this.touchActionQueue()
            continue
          }

          const errorMessage = toErrorMessage(err)
          entry.state = 'failed'
          entry.error = errorMessage
          entry.finishedAt = Date.now()
          this.pushRecentControlAction(entry)

          const clearedCount = this.clearPendingControlActions('cancelled')
          this.completedControlActionsSinceLastFeedback = 0
          this.activeControlAction = null
          this.touchActionQueue()

          // Identical-error circuit breaker: detect rapid-fire identical failures
          const errorSignature = `${entry.action.tool}:${errorMessage}`
          if (errorSignature === this.lastControlActionErrorSignature) {
            this.consecutiveIdenticalControlErrors++
          }
          else {
            this.lastControlActionErrorSignature = errorSignature
            this.consecutiveIdenticalControlErrors = 1
          }

          this.appendLlmLog({
            turnId: entry.sourceTurnId,
            kind: 'scheduler',
            eventType: 'feedback',
            sourceType: 'system',
            sourceId: 'brain:action_queue',
            tags: ['scheduler', 'action_queue', 'failure', entry.action.tool],
            text: `Control action #${entry.id} failed: ${entry.action.tool}`,
            metadata: {
              actionId: entry.id,
              clearedPendingCount: clearedCount,
              error: errorMessage,
            },
          })

          if (this.consecutiveIdenticalControlErrors >= Brain.IDENTICAL_ERROR_LIMIT) {
            this.appendLlmLog({
              turnId: entry.sourceTurnId,
              kind: 'scheduler',
              eventType: 'system_alert',
              sourceType: 'system',
              sourceId: 'brain:identical_error_circuit_breaker',
              tags: ['scheduler', 'circuit_breaker', 'identical_error'],
              text: `Identical error circuit breaker triggered after ${this.consecutiveIdenticalControlErrors} consecutive identical failures: ${entry.action.tool}`,
              metadata: {
                errorSignature,
                consecutiveCount: this.consecutiveIdenticalControlErrors,
              },
            })

            this.lastControlActionErrorSignature = null
            this.consecutiveIdenticalControlErrors = 0

            await this.enqueueEvent(bot, {
              type: 'system_alert',
              payload: {
                reason: 'identical_error_circuit_breaker',
                consecutiveCount: Brain.IDENTICAL_ERROR_LIMIT,
                errorSignature,
                lastError: errorMessage,
                guidance: 'The same action failed identically multiple times in a row. Call giveUp(...) and explain the issue in chat.',
              },
              source: { type: 'system', id: 'brain:identical_error_circuit_breaker' },
              timestamp: Date.now(),
            })
          }
          else {
            await this.enqueueEvent(bot, {
              type: 'feedback',
              payload: {
                status: 'failure',
                action: entry.action,
                error: errorMessage,
                summary: {
                  failedActionId: entry.id,
                  clearedPendingCount: clearedCount,
                },
              },
              source: { type: 'system', id: 'executor' },
              timestamp: Date.now(),
            })
          }
          break
        }
        finally {
          if (this.currentCancellationToken === cancellationToken) {
            this.currentCancellationToken = undefined
          }
        }
      }
    }
    finally {
      this.isActionWorkerRunning = false
      if (this.pendingControlActions.length > 0 && this.runtimeMineflayer) {
        this.startControlActionWorker(this.runtimeMineflayer)
      }
    }
  }

  private async executeStopAction(bot: MineflayerWithAgents, sourceTurnId: number): Promise<unknown> {
    const clearedCount = this.clearPendingControlActions('cancelled')
    const cancelledActiveActionId = this.activeControlAction?.id
    if (cancelledActiveActionId)
      this.stopCancelledControlActionIds.add(cancelledActiveActionId)

    this.currentCancellationToken?.cancel()
    this.deps.reflexManager.clearFollowTarget()

    try {
      bot.interrupt('stop requested by brain')
    }
    catch (err) {
      this.deps.logger.withError(err as Error).warn('Brain: Failed to interrupt mineflayer during stop')
    }

    if (this.activeControlAction !== null) {
      this.deps.logger.log('INFO', `Brain: waiting for active action #${cancelledActiveActionId} to drain`)
      await this.waitForActionSlotEmpty(5000)
    }

    this.completedControlActionsSinceLastFeedback = 0

    this.appendLlmLog({
      turnId: sourceTurnId,
      kind: 'scheduler',
      eventType: 'system_alert',
      sourceType: 'system',
      sourceId: 'brain:action_queue',
      tags: ['scheduler', 'action_queue', 'stop'],
      text: `Stop requested. Cleared pending control actions: ${clearedCount}`,
      metadata: {
        cancelledActiveActionId,
      },
    })

    const result = await this.deps.taskExecutor.executeActionWithResult({ tool: 'stop', params: {} })
    void this.enqueueEvent(bot, {
      type: 'feedback',
      payload: {
        status: 'success',
        action: { tool: 'stop', params: {} },
        result,
        summary: {
          clearedPendingCount: clearedCount,
          cancelledActiveActionId,
        },
      },
      source: { type: 'system', id: 'executor' },
      timestamp: Date.now(),
    }).catch(err => this.deps.logger.withError(err).error('Brain: Failed to enqueue stop feedback'))

    return {
      ok: true,
      stopped: true,
      clearedPendingCount: clearedCount,
      cancelledActiveActionId,
    }
  }

  private queueNoActionFollowup(
    bot: MineflayerWithAgents,
    triggeringEvent: BotEvent,
    turnId: number,
    returnValue: string | undefined,
    logs: string[],
  ): void {
    const signature = this.buildNoActionSignature(returnValue, logs)
    const budgetBefore = this.noActionFollowupBudgetRemaining
    if (signature === this.noActionFollowupLastSignature)
      this.noActionFollowupStagnationCount++
    else
      this.noActionFollowupStagnationCount = 0
    this.noActionFollowupLastSignature = signature

    const stagnated = this.noActionFollowupStagnationCount >= NO_ACTION_STAGNATION_REPEAT_LIMIT
    const exhausted = this.noActionFollowupBudgetRemaining <= 0
    if (stagnated || exhausted) {
      const reason: 'no_action_budget_exhausted' | 'no_action_stagnated' = exhausted
        ? 'no_action_budget_exhausted'
        : 'no_action_stagnated'

      this.appendLlmLog({
        turnId,
        kind: 'scheduler',
        eventType: triggeringEvent.type,
        sourceType: triggeringEvent.source.type,
        sourceId: triggeringEvent.source.id,
        tags: ['scheduler', 'no_action', 'blocked', reason],
        text: `Blocked no-action follow-up: ${reason}`,
        metadata: {
          budgetBefore,
          budgetAfter: this.noActionFollowupBudgetRemaining,
          stagnationCount: this.noActionFollowupStagnationCount,
          signature,
          returnValue: returnValue ?? 'undefined',
        },
      })

      if (triggeringEvent.source.type === 'system' && triggeringEvent.source.id === NO_ACTION_BUDGET_ALERT_SOURCE_ID) {
        this.deps.logger.log('INFO', `Brain: Suppressed repeated no-action budget alert (${reason})`)
        return
      }

      this.debugService.log('DEBUG', `No-action follow-up blocked: ${reason}`)
      this.emitNoActionBudgetDebugChat(bot, reason)

      const followupEvent: BotEvent = {
        type: 'system_alert',
        payload: {
          reason,
          returnValue: returnValue ?? 'undefined',
          logs: logs.slice(-3),
          noActionBudget: this.getNoActionBudgetState(),
          guidance: 'No-action follow-up budget exhausted. Abandon this approach or call setNoActionBudget(n) for this scenario.',
        },
        source: { type: 'system', id: NO_ACTION_BUDGET_ALERT_SOURCE_ID },
        timestamp: Date.now(),
      }

      void this.enqueueEvent(bot, followupEvent).catch(err =>
        this.deps.logger.withError(err).error('Brain: Failed to enqueue no-action budget alert'),
      )
      return
    }

    this.noActionFollowupBudgetRemaining = Math.max(0, this.noActionFollowupBudgetRemaining - 1)
    const budgetAfter = this.noActionFollowupBudgetRemaining

    const followupEvent: BotEvent = {
      type: 'system_alert',
      payload: {
        reason: 'no_actions',
        returnValue: returnValue ?? 'undefined',
        logs: logs.slice(-3),
        noActionBudget: this.getNoActionBudgetState(),
      },
      source: { type: 'system', id: NO_ACTION_FOLLOWUP_SOURCE_ID },
      timestamp: Date.now(),
    }

    this.appendLlmLog({
      turnId,
      kind: 'scheduler',
      eventType: triggeringEvent.type,
      sourceType: triggeringEvent.source.type,
      sourceId: triggeringEvent.source.id,
      tags: ['scheduler', 'no_action'],
      text: 'Scheduled budgeted no-action follow-up turn',
      metadata: {
        returnValue: returnValue ?? 'undefined',
        budgetBefore,
        budgetAfter,
        stagnationCount: this.noActionFollowupStagnationCount,
        signature,
      },
    })
    this.debugService.log('DEBUG', 'Scheduling budgeted no-action follow-up turn')
    void this.enqueueEvent(bot, followupEvent).catch(err =>
      this.deps.logger.withError(err).error('Brain: Failed to enqueue no-action follow-up'),
    )
  }

  // --- Event Queue Logic ---

  private async enqueueEvent(bot: MineflayerWithAgents, event: BotEvent): Promise<void> {
    return new Promise((resolve, reject) => {
      // Backpressure: drop oldest low-priority events when queue is full
      while (this.queue.length >= MAX_QUEUE_SIZE) {
        const dropIdx = this.queue.findLastIndex(
          item => getEventPriority(item.event) >= EVENT_PRIORITY_FEEDBACK,
        )
        if (dropIdx === -1)
          break
        const [dropped] = this.queue.splice(dropIdx, 1)
        dropped.resolve()
      }

      this.queue.push({ event, resolve, reject })
      // Use setImmediate to avoid re-entrant processQueue calls that could
      // bypass the isProcessing guard during the finally block.
      if (!this.isProcessing) {
        setImmediate(() => this.processQueue(bot))
      }
    })
  }

  /**
   * Coalesce the event queue: promote high-priority events (player chat)
   * ahead of stale low-priority events (feedback, no-action follow-ups),
   * and drop redundant stale follow-ups when a higher-priority event exists.
   */
  private coalesceQueue(): void {
    if (this.queue.length <= 1)
      return

    const hasHighPriority = this.queue.some(
      item => getEventPriority(item.event) <= EVENT_PRIORITY_PERCEPTION,
    )
    if (!hasHighPriority)
      return

    // Drop redundant no-action follow-ups when a player chat is waiting
    const hasPlayerChat = this.queue.some(
      item => getEventPriority(item.event) === EVENT_PRIORITY_PLAYER_CHAT,
    )
    if (hasPlayerChat) {
      const before = this.queue.length
      const dropped: QueuedEvent[] = []
      this.queue = this.queue.filter((item) => {
        if (getEventPriority(item.event) === EVENT_PRIORITY_NO_ACTION_FOLLOWUP) {
          dropped.push(item)
          return false
        }
        return true
      })
      // Resolve dropped promises so they don't hang
      for (const item of dropped)
        item.resolve()

      if (before !== this.queue.length) {
        this.appendLlmLog({
          turnId: this.turnCounter,
          kind: 'scheduler',
          eventType: 'system_alert',
          sourceType: 'system',
          sourceId: 'brain:coalesce',
          tags: ['scheduler', 'coalesce', 'drop_followups'],
          text: `Coalesced queue: dropped ${before - this.queue.length} stale no-action follow-ups (player chat waiting)`,
        })
      }
    }

    // Stable-sort by priority so player chat events are processed first
    this.queue.sort((a, b) => getEventPriority(a.event) - getEventPriority(b.event))
  }

  private async processQueue(bot: MineflayerWithAgents): Promise<void> {
    if (this.isProcessing || this.queue.length === 0)
      return

    try {
      this.isProcessing = true
      this.debugService.emitBrainState({
        status: 'processing',
        queueLength: this.queue.length,
        lastContextView: this.lastContextView,
      })

      this.coalesceQueue()
      const item = this.queue.shift()!

      try {
        await this.processEvent(bot, item.event)
        item.resolve()
      }
      catch (err) {
        this.deps.logger.withError(err).error('Brain: Error processing event')
        item.reject(err as Error)
      }
    }
    finally {
      this.isProcessing = false
      this.debugService.emitBrainState({
        status: 'idle',
        queueLength: this.queue.length,
        lastContextView: this.lastContextView,
      })

      if (this.queue.length > 0) {
        setImmediate(() => this.processQueue(bot))
      }
    }
  }

  // --- Cognitive Cycle ---

  private trackFoodStrategySelection(
    turnId: number,
    mission: NonNullable<ReturnType<MissionManager['getMission']>>,
  ): void {
    if (mission.templatePatternId !== 'resource.collect_food_local_scan' || !mission.foodStrategyHint || !mission.foodPolicyContext)
      return

    const selectedCandidate = mission.foodStrategyCandidates?.find(candidate => candidate.strategy === mission.foodStrategyHint)
    const risk = selectedCandidate?.risk ?? 'low'
    const reason = selectedCandidate?.rationale ?? `Follow the mission food strategy hint: ${mission.foodStrategyHint}.`

    this.learningJournal.record({
      type: 'food_strategy_selected',
      at: Date.now(),
      turnId,
      missionStep: mission.nextStepId,
      strategy: mission.foodStrategyHint,
      risk,
      reason,
      health: mission.foodPolicyContext.health,
      food: mission.foodPolicyContext.food,
      nearbyHostiles: mission.foodPolicyContext.nearbyHostiles,
      candidates: (mission.foodStrategyCandidates ?? []).map(candidate => ({
        strategy: candidate.strategy,
        score: candidate.score,
        risk: candidate.risk,
      })),
    })

    this.pendingFoodStrategyExecutions.set(turnId, {
      turnId,
      missionStep: mission.nextStepId,
      strategy: mission.foodStrategyHint,
      reason,
      risk,
      context: mission.foodPolicyContext,
      discoveryDecision: mission.discoveryDecision,
      startedAt: Date.now(),
      healthBefore: mission.foodPolicyContext.health,
      foodBefore: mission.foodPolicyContext.food,
      inventoryBefore: {
        foodItems: mission.inventory.foodItems,
        cookedFoodItems: mission.inventory.cookedFoodItems,
        rawMeatItems: mission.inventory.rawMeatItems,
        wheatSeeds: mission.inventory.wheatSeeds,
        hoes: mission.inventory.hoes,
      },
    })
  }

  private getNumericResultField(result: unknown, key: string): number {
    if (!result || typeof result !== 'object')
      return 0

    const value = (result as Record<string, unknown>)[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  }

  private matchesFoodStrategyAction(strategy: FoodStrategy, action: ActionInstruction): boolean {
    switch (strategy) {
      case 'cook_inventory':
        return action.tool === 'smeltItem'
          || (action.tool === 'craftRecipe' && action.params?.recipe_name === 'bread')
      case 'harvest_local_crops':
        return action.tool === 'harvestCrops'
      case 'hunt_local_animals':
        return action.tool === 'huntAnimals'
      case 'setup_local_wheat_farm':
        return action.tool === 'setupWheatFarm'
      case 'search_local_food_waypoint':
      case 'reset_food_search':
        return action.tool === 'goToCoordinate'
      case 'skip':
        return action.tool === 'skip'
      default:
        return false
    }
  }

  private getFoodStrategyCooldownMs(strategy: FoodStrategy, error: null | string): number {
    const normalizedError = error?.toLowerCase() ?? ''
    switch (strategy) {
      case 'harvest_local_crops':
        return normalizedError.includes('no mature crops') ? 30_000 : 20_000
      case 'hunt_local_animals':
        return normalizedError.includes('unsafe') ? 90_000 : 45_000
      case 'setup_local_wheat_farm':
        return 180_000
      case 'cook_inventory':
        return 30_000
      case 'search_local_food_waypoint':
      case 'reset_food_search':
        return 15_000
      case 'skip':
        return 5_000
      default:
        return 30_000
    }
  }

  private classifyFoodDiscoveryFailureType(
    strategy: FoodStrategy,
    ok: boolean,
    error: null | string,
    yieldScore: number,
  ): null | 'no_candidate' | 'interrupted' | 'no_path' | 'timeout' | 'low_yield' {
    const normalizedError = error?.toLowerCase() ?? ''
    if (normalizedError.includes('interrupted'))
      return 'interrupted'
    if (normalizedError.includes('no path') || normalizedError.includes('nopath'))
      return 'no_path'
    if (normalizedError.includes('timeout') || normalizedError.includes('stagnation'))
      return 'timeout'

    const isSearchStrategy = strategy === 'search_local_food_waypoint' || strategy === 'reset_food_search'
    if (isSearchStrategy && yieldScore <= 0)
      return 'no_candidate'

    const isYieldStrategy = strategy === 'harvest_local_crops' || strategy === 'hunt_local_animals'
    if ((!ok || yieldScore <= 0) && isYieldStrategy)
      return 'low_yield'

    return null
  }

  private buildDiscoveryContext(
    domain: ResourceDomain,
    mission: NonNullable<ReturnType<MissionManager['getMission']>>,
  ): DiscoveryContext {
    const safety = this.missionManager.getSafety()
    const strategy = this.missionManager.getStrategy()
    const botPos = this.runtimeMineflayer?.bot?.entity?.position
      ? {
          x: this.runtimeMineflayer.bot.entity.position.x,
          y: this.runtimeMineflayer.bot.entity.position.y,
          z: this.runtimeMineflayer.bot.entity.position.z,
        }
      : { x: 0, y: 64, z: 0 }

    return {
      now: Date.now(),
      domain,
      botPos,
      anchorPos: mission.discoveryDecision?.navigationTarget ?? botPos,
      health: safety.health,
      food: safety.food,
      nearbyHostiles: 0,
      lastFailureReason: mission.lastFailureReason,
      strategy: {
        localScanRadius: strategy.active.navigation.localScanRadius,
        searchBudget: strategy.active.navigation.localSearchWaypoints,
        lowHealthThreshold: strategy.active.survival.lowHealthThreshold,
      },
    }
  }

  private classifyDiscoveryFailureFromDetail(detail: string): DiscoveryOutcome['failureType'] {
    const normalized = detail.toLowerCase()
    if (normalized.includes('interrupted'))
      return 'interrupted'
    if (normalized.includes('no path') || normalized.includes('nopath'))
      return 'no_path'
    if (normalized.includes('timeout') || normalized.includes('stagnation'))
      return 'timeout'
    return null
  }

  private reportDeterministicResourceDiscovery(
    mission: NonNullable<ReturnType<MissionManager['getMission']>>,
    outcome: 'success' | 'failure' | 'neutral',
    detail: string,
    actions: Array<{ action: ActionInstruction, ok: boolean, result?: unknown, error?: string }>,
  ): void {
    const domain = mission.resourceDomain
    const decision = mission.discoveryDecision
    if (!decision || !domain || (domain !== 'logs' && domain !== 'raw_iron'))
      return

    const failureTypeFromDetail = this.classifyDiscoveryFailureFromDetail(detail)

    const yieldScore = Math.max(
      0,
      ...actions.map(item => this.getNumericResultField(item.result, 'collected')),
    )
    const noActions = actions.length === 0 || actions.every(item => item.action.tool === 'skip')
    const onlyMovement = actions.length > 0 && actions.every(item => item.action.tool === 'goToCoordinate')
    const ok = outcome === 'success' && yieldScore > 0
    const failureType = failureTypeFromDetail
      ?? (
        !ok
          ? (
              noActions || onlyMovement
                ? 'no_candidate'
                : decision.mode === 'visible_local_scan'
                  ? 'low_yield'
                  : null
            )
          : (
              (decision.mode === 'ring_expansion' || decision.mode === 'anchor_reset') && onlyMovement
                ? 'no_candidate'
                : null
            )
      )

    if (decision.mode !== 'visible_local_scan' && !failureType)
      return

    this.discoveryService.report(
      this.buildDiscoveryContext(domain, mission),
      decision,
      {
        candidateId: decision.selectedCandidate?.id ?? null,
        ok,
        failureType,
        yieldScore,
        durationMs: 0,
      },
    )
  }

  private recordFoodStrategyResult(
    turnId: number,
    ok: boolean,
    actionResult?: unknown,
    error?: null | string,
  ): void {
    const pending = this.pendingFoodStrategyExecutions.get(turnId)
    if (!pending)
      return

    const missionAfter = this.missionManager.getMission()
    const safetyAfter = this.missionManager.getSafety()
    const afterInventory = missionAfter?.inventory ?? {
      foodItems: pending.inventoryBefore.foodItems,
      cookedFoodItems: pending.inventoryBefore.cookedFoodItems,
      rawMeatItems: pending.inventoryBefore.rawMeatItems,
      wheatSeeds: pending.inventoryBefore.wheatSeeds,
      hoes: pending.inventoryBefore.hoes,
    }
    const durationMs = Date.now() - pending.startedAt
    const directFoodDelta = afterInventory.foodItems - pending.inventoryBefore.foodItems
    const cookedFoodDelta = afterInventory.cookedFoodItems - pending.inventoryBefore.cookedFoodItems
    const rawFoodDelta = afterInventory.rawMeatItems - pending.inventoryBefore.rawMeatItems
    const seedDelta = afterInventory.wheatSeeds - pending.inventoryBefore.wheatSeeds
    const hoeDelta = afterInventory.hoes - pending.inventoryBefore.hoes
    const tilesPlanted = this.getNumericResultField(actionResult, 'tilesPlanted')
    const cropsHarvested = this.getNumericResultField(actionResult, 'collected')
    const replanted = this.getNumericResultField(actionResult, 'replanted')
    const animalsKilled = this.getNumericResultField(actionResult, 'animalsKilled')
    const damageTaken = Math.max(0, pending.healthBefore - safetyAfter.health)
    const yieldScore = Math.max(
      directFoodDelta,
      cookedFoodDelta,
      rawFoodDelta,
      cropsHarvested,
      animalsKilled,
      tilesPlanted,
    )
    const rewardDelta = computeFoodReward({
      strategy: pending.strategy,
      ok,
      durationMs,
      healthBefore: pending.healthBefore,
      healthAfter: safetyAfter.health,
      foodBefore: pending.foodBefore,
      foodAfter: safetyAfter.food,
      directFoodDelta,
      cookedFoodDelta,
      rawFoodDelta,
      seedDelta,
      tilesPlanted,
      damageTaken,
      risk: pending.risk,
    })

    this.learningJournal.record({
      type: 'food_strategy_result',
      at: Date.now(),
      turnId,
      missionStep: pending.missionStep,
      strategy: pending.strategy,
      ok,
      durationMs,
      error: error ?? null,
      directFoodDelta,
      cookedFoodDelta,
      rawFoodDelta,
      seedDelta,
      tilesPlanted,
      animalsKilled,
      cropsHarvested,
      damageTaken,
      rewardDelta,
    })

    const trajectoryRecord = {
      episodeId: this.foodEpisodeId,
      turnId,
      at: Date.now(),
      missionStep: pending.missionStep,
      strategy: pending.strategy,
      reason: pending.reason,
      context: pending.context,
      outcome: {
        ok,
        durationMs,
        error: error ?? null,
        healthBefore: pending.healthBefore,
        healthAfter: safetyAfter.health,
        foodBefore: pending.foodBefore,
        foodAfter: safetyAfter.food,
        directFoodDelta,
        cookedFoodDelta,
        rawFoodDelta,
        seedDelta,
        hoeDelta,
        tilesPlanted,
        replanted,
        animalsKilled,
        cropsHarvested,
        damageTaken,
        rewardDelta,
      },
    } as const

    this.foodTrajectoryWriter.record(trajectoryRecord)
    this.foodPolicyStore.record(trajectoryRecord)
    if (pending.discoveryDecision?.domain === 'food') {
      const failureType = this.classifyFoodDiscoveryFailureType(pending.strategy, ok, error ?? null, yieldScore)
      const isNavigationStrategy = pending.strategy === 'search_local_food_waypoint' || pending.strategy === 'reset_food_search'
      if (!isNavigationStrategy || failureType) {
        this.discoveryService.reportFoodDiscovery({
          now: Date.now(),
          domain: 'food',
          botPos: this.runtimeMineflayer?.bot?.entity?.position
            ? {
                x: this.runtimeMineflayer.bot.entity.position.x,
                y: this.runtimeMineflayer.bot.entity.position.y,
                z: this.runtimeMineflayer.bot.entity.position.z,
              }
            : { x: 0, y: 64, z: 0 },
          anchorPos: pending.discoveryDecision.navigationTarget ?? null,
          health: safetyAfter.health,
          food: safetyAfter.food,
          nearbyHostiles: pending.context.nearbyHostiles,
          lastFailureReason: error ?? null,
          strategy: {
            localScanRadius: pending.context.strategy.localScanRadius,
            searchBudget: pending.context.strategy.localSearchWaypoints,
            lowHealthThreshold: pending.context.strategy.lowHealthThreshold,
          },
        }, pending.discoveryDecision, {
          candidateId: pending.discoveryDecision.selectedCandidate?.id ?? null,
          ok,
          failureType,
          yieldScore,
          durationMs,
        })
      }
    }
    if (ok) {
      this.foodPolicyStore.clearCooldown(pending.strategy)
    }
    else {
      this.foodPolicyStore.coolDown(
        pending.strategy,
        Date.now() + this.getFoodStrategyCooldownMs(pending.strategy, error ?? null),
        error ?? 'food strategy failed',
      )
    }
    this.pendingFoodStrategyExecutions.delete(turnId)
  }

  private async processEvent(bot: MineflayerWithAgents, event: BotEvent): Promise<void> {
    if (this.paused) {
      this.appendLlmLog({
        turnId: this.turnCounter,
        kind: 'scheduler',
        eventType: event.type,
        sourceType: event.source.type,
        sourceId: event.source.id,
        tags: ['scheduler', 'paused', 'suppressed'],
        text: `Suppressed event while paused: ${event.type} from ${event.source.type}:${event.source.id}`,
      })
      this.deps.logger.log('INFO', `Brain: Ignoring event while paused (${event.type} from ${event.source.type}:${event.source.id})`)
      return
    }

    this.resumeFromGiveUpIfNeeded(event)
    if (this.shouldSuppressDuringGiveUp(event))
      return
    if (this.isPlayerChatEvent(event)) {
      this.lastPlayerChatAt = event.timestamp
      this.resetNoActionFollowupBudget('player_chat')
    }
    if (this.shouldSuppressAutonomyTick(event, bot))
      return
    if (this.isAutonomyTickEvent(event))
      this.deps.reflexManager.clearFollowTarget()

    const turnId = ++this.turnCounter
    this.maybeActivateErrorBurstGuard(bot, event, turnId)

    // 0. Build Context View
    const snapshot = this.deps.reflexManager.getContextSnapshot()
    let missionContext = this.missionManager.refresh(bot, this.getActionQueueSnapshot(), event)
    let baseState = this.baseManager.refresh(bot, missionContext.safety)
    let survivalState = this.survivalManager.refresh(
      bot,
      missionContext.mission,
      missionContext.watchdog,
      missionContext.safety,
      missionContext.optimizer ?? this.missionManager.getOptimizer(),
      missionContext.strategy ?? this.missionManager.getStrategy(),
      baseState,
    )
    this.emitAutonomyDiagnosis(
      turnId,
      event,
      missionContext.mission,
      missionContext.watchdog,
      missionContext.safety,
      missionContext.optimizer ?? this.missionManager.getOptimizer(),
      missionContext.strategy ?? this.missionManager.getStrategy(),
      baseState,
      survivalState,
    )
    const useDeterministicContinuation = this.isExecutorFeedbackEvent(event) && this.pendingDeterministicExecutorFeedback
    if (useDeterministicContinuation)
      this.pendingDeterministicExecutorFeedback = false

    const shouldUseDeterministicTemplate = this.isAutonomyTickEvent(event)
      || this.isDeterministicRecoveryEvent(event)
      || useDeterministicContinuation

    if (shouldUseDeterministicTemplate && (missionContext.watchdog.shouldInterrupt || missionContext.safety.shouldInterrupt)) {
      await this.executeStopAction(bot, turnId)
      missionContext = this.missionManager.refresh(bot, this.getActionQueueSnapshot(), event)
      baseState = this.baseManager.refresh(bot, missionContext.safety)
      survivalState = this.survivalManager.refresh(
        bot,
        missionContext.mission,
        missionContext.watchdog,
        missionContext.safety,
        missionContext.optimizer ?? this.missionManager.getOptimizer(),
        missionContext.strategy ?? this.missionManager.getStrategy(),
        baseState,
      )
    }
    const deterministicTemplate = shouldUseDeterministicTemplate
      ? this.getDeterministicAutonomyTemplate({
          bot,
          ...missionContext,
          base: baseState,
          survival: survivalState,
        })
      : null
    if (deterministicTemplate?.patternId === 'resource.collect_food_local_scan')
      this.trackFoodStrategySelection(turnId, missionContext.mission)
    if (shouldUseDeterministicTemplate) {
      this.deps.logger.withFields({
        eventType: event.type,
        eventSource: event.source.id,
        missionStep: missionContext.mission.nextStepId,
        missionTemplate: missionContext.mission.templatePatternId,
        survivalMode: survivalState.mode,
        survivalTemplates: survivalState.suggestedTemplates,
        selectedTemplate: deterministicTemplate?.patternId ?? null,
        safetyStatus: missionContext.safety.status,
        watchdogStatus: missionContext.watchdog.status,
      }).log('Brain: autonomy template decision')
    }
    if (shouldUseDeterministicTemplate && (missionContext.safety.shouldPauseAutonomy || survivalState.shouldPauseAutonomy) && !deterministicTemplate) {
      this.deps.logger.withFields({
        safety: missionContext.safety,
        survival: survivalState,
      }).log('Brain: autonomy tick paused because no deterministic recovery template was available')
      this.appendLlmLog({
        turnId,
        kind: 'scheduler',
        eventType: event.type,
        sourceType: event.source.type,
        sourceId: event.source.id,
        tags: ['scheduler', 'autonomy', 'suppressed', 'safety'],
        text: `Suppressed autonomy tick due to survival state: ${survivalState.reason}`,
        metadata: {
          safety: missionContext.safety,
          survival: survivalState,
        },
      })
      return
    }
    const view = buildConsciousContextView(snapshot)
    const contextView = `[PERCEPTION] Self: ${view.selfSummary}\nEnvironment: ${view.environmentSummary}`

    // 1. Construct User Message (Diffing happens here)
    const userMessage = this.buildUserMessage(event, contextView)

    // Update state after consuming difference
    this.lastContextView = contextView

    // 2. Prepare System Prompt (static)
    const systemPrompt = generateBrainSystemPrompt(this.deps.taskExecutor.getAvailableActions())
    this.currentInputEnvelope = {
      id: turnId,
      turnId,
      timestamp: Date.now(),
      event: {
        type: event.type,
        sourceType: event.source.type,
        sourceId: event.source.id,
        payload: event.payload,
      },
      contextView,
      userMessage,
      systemPrompt: {
        preview: truncateForPrompt(systemPrompt, 240),
        length: systemPrompt.length,
      },
    }
    this.appendLlmLog({
      turnId,
      kind: 'turn_input',
      eventType: event.type,
      sourceType: event.source.type,
      sourceId: event.source.id,
      tags: ['input', event.type],
      text: truncateForPrompt(userMessage, 600),
      metadata: {
        queueLength: this.queue.length,
      },
    })

    this.debugService.emitConversationUpdate({
      messages: this.cloneDebugMessages([
        ...this.conversationHistory,
        { role: 'user', content: userMessage },
      ]),
      isProcessing: true,
    })

    // 3. Call LLM with retry logic
    const maxAttempts = 3
    let result: string | null = null
    let capturedReasoning: string | undefined
    let lastError: unknown
    let usedDeterministicTemplate = false

    if (shouldUseDeterministicTemplate && deterministicTemplate) {
      usedDeterministicTemplate = true
      result = deterministicTemplate.code
      this.appendLlmLog({
        turnId,
        kind: 'scheduler',
        eventType: event.type,
        sourceType: event.source.type,
        sourceId: event.source.id,
        tags: ['scheduler', 'autonomy', 'template', deterministicTemplate.kind, deterministicTemplate.patternId],
        text: `Using deterministic autonomy template: ${deterministicTemplate.patternId}`,
      })
    }

    for (let attempt = 1; attempt <= maxAttempts && !result; attempt++) {
      // Check pause at start of each retry attempt
      if (this.paused) {
        this.appendLlmLog({
          turnId,
          kind: 'scheduler',
          eventType: event.type,
          sourceType: event.source.type,
          sourceId: event.source.id,
          tags: ['scheduler', 'paused', 'interrupted'],
          text: `Interrupted during LLM retry loop (attempt ${attempt}/${maxAttempts}) while paused`,
        })
        this.deps.logger.log('INFO', `Brain: Interrupted LLM retry loop while paused (attempt ${attempt}/${maxAttempts})`)
        return
      }

      try {
        // Auto-trim active context if it exceeds the safety limit
        this.autoTrimActiveContext()

        // Build messages: system + [CONTEXT_HISTORY prefix] + active context messages + new user message
        const contextHistoryMsg = this.getContextHistoryMessage()
        const activeMessages = this.conversationHistory.slice(this.activeContextStartIndex)

        // M7: Character-budget guard to prevent oversized LLM requests
        let estimatedChars = systemPrompt.length
          + (contextHistoryMsg?.length ?? 0)
          + userMessage.length
          + activeMessages.reduce((sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0), 0)

        while (estimatedChars > MAX_CONTEXT_CHARS && activeMessages.length > 2) {
          const removed = activeMessages.shift()!
          estimatedChars -= (typeof removed.content === 'string' ? removed.content.length : 0)
        }

        const messages: Message[] = [
          { role: 'system', content: systemPrompt },
          ...(contextHistoryMsg ? [{ role: 'user' as const, content: contextHistoryMsg }] : []),
          ...activeMessages,
          { role: 'user', content: userMessage },
        ]
        this.lastLlmInputSnapshot = {
          systemPrompt,
          userMessage,
          messages: this.cloneMessages(messages),
          conversationHistory: this.cloneMessages(this.conversationHistory),
          updatedAt: Date.now(),
          attempt,
        }
        this.currentInputEnvelope.llm = {
          attempt,
          model: config.openai.model,
        }
        this.appendLlmLog({
          turnId,
          kind: 'llm_attempt',
          eventType: event.type,
          sourceType: event.source.type,
          sourceId: event.source.id,
          tags: ['llm', 'attempt'],
          text: `LLM attempt ${attempt}/${maxAttempts}`,
          metadata: {
            attempt,
            maxAttempts,
            messageCount: messages.length,
          },
        })

        const traceStart = Date.now()

        const llmResult = await Promise.race([
          this.deps.llmAgent.callLLM({
            messages,
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('LLM call timed out after 60s')), LLM_CALL_TIMEOUT_MS),
          ),
        ])

        const content = llmResult.text
        const reasoning = llmResult.reasoning

        if (!content)
          throw new Error('No content from LLM')

        // Capture reasoning for later use
        capturedReasoning = reasoning
        result = content

        this.debugService.traceLLM({
          route: 'brain',
          messages,
          content,
          reasoning,
          usage: llmResult.usage,
          model: config.openai.model,
          duration: Date.now() - traceStart,
        })
        // Store lightweight trace (no full messages clone to prevent O(turns²) memory)
        const estimatedTokens = Math.ceil(messages.reduce((sum, m) => {
          const c = typeof m.content === 'string' ? m.content.length : 0
          return sum + c
        }, 0) / 4)
        this.llmTraceEntries.push({
          id: ++this.llmTraceIdCounter,
          turnId,
          timestamp: Date.now(),
          eventType: event.type,
          sourceType: event.source.type,
          sourceId: event.source.id,
          attempt,
          model: config.openai.model,
          messageCount: messages.length,
          estimatedTokens,
          content,
          reasoning,
          usage: llmResult.usage,
          durationMs: Date.now() - traceStart,
        })
        if (this.llmTraceEntries.length > 500) {
          this.llmTraceEntries.shift()
        }
        this.currentInputEnvelope.llm = {
          attempt,
          model: config.openai.model,
          usage: llmResult.usage,
        }
        this.appendLlmLog({
          turnId,
          kind: 'llm_attempt',
          eventType: event.type,
          sourceType: event.source.type,
          sourceId: event.source.id,
          tags: ['llm', 'response'],
          text: truncateForPrompt(content, 400),
          metadata: {
            attempt,
            usage: llmResult.usage,
            reasoningSize: reasoning?.length ?? 0,
          },
        })

        this.debugService.emitBrainState({
          status: 'processing',
          queueLength: this.queue.length,
          lastContextView: this.lastContextView,
        })

        this.consecutiveAuthErrors = 0
        break // Success, exit retry loop
      }
      catch (err) {
        lastError = err
        const remaining = maxAttempts - attempt
        const isRateLimit = isRateLimitError(err)
        const isAuthOrBadArg = isLikelyAuthOrBadArgError(err)
        const { shouldRetry } = shouldRetryError(err, remaining)
        this.deps.logger.withError(err).error(`Brain: Decision attempt failed (attempt ${attempt}/${maxAttempts}, retry: ${shouldRetry}, rateLimit: ${isRateLimit})`)

        if (!shouldRetry) {
          if (isAuthOrBadArg) {
            this.consecutiveAuthErrors++
            if (this.consecutiveAuthErrors >= 2) {
              this.paused = true
              this.deps.logger.error('Brain: Paused after consecutive auth errors. Check API configuration.')
              this.appendLlmLog({
                turnId,
                kind: 'scheduler',
                eventType: event.type,
                sourceType: event.source.type,
                sourceId: event.source.id,
                tags: ['scheduler', 'paused', 'auth_error'],
                text: `Paused after ${this.consecutiveAuthErrors} consecutive auth errors`,
              })
            }
            throw err
          }

          this.deps.logger.withError(err).warn('Brain: Decision attempts exhausted, skipping turn')
          break
        }

        const backoffMs = isRateLimit
          ? Math.min(30_000, 2000 * (2 ** (attempt - 1))) + Math.floor(Math.random() * 1000)
          : 150
        await sleep(backoffMs)

        // Check pause after backoff sleep (before next retry)
        if (this.paused) {
          this.appendLlmLog({
            turnId,
            kind: 'scheduler',
            eventType: event.type,
            sourceType: event.source.type,
            sourceId: event.source.id,
            tags: ['scheduler', 'paused', 'interrupted'],
            text: `Interrupted after retry backoff (attempt ${attempt}/${maxAttempts}) while paused`,
          })
          this.deps.logger.log('INFO', `Brain: Interrupted after retry backoff while paused (attempt ${attempt}/${maxAttempts})`)
          return
        }
      }
    }

    // 4. Parse & Execute
    if (!result) {
      this.deps.logger.withError(lastError).warn('Brain: No response after all retries')
      this.appendLlmLog({
        turnId,
        kind: 'repl_error',
        eventType: event.type,
        sourceType: event.source.type,
        sourceId: event.source.id,
        tags: ['repl', 'error', 'empty_response'],
        text: 'No LLM response after retries',
      })
      this.maybeActivateErrorBurstGuard(bot, event, turnId)
      return
    }

    // Check pause again after LLM call (allows !pause to interrupt before REPL execution)
    if (this.paused) {
      this.appendLlmLog({
        turnId,
        kind: 'scheduler',
        eventType: event.type,
        sourceType: event.source.type,
        sourceId: event.source.id,
        tags: ['scheduler', 'paused', 'interrupted'],
        text: `Interrupted before REPL execution while paused: ${event.type} from ${event.source.type}:${event.source.id}`,
      })
      this.deps.logger.log('INFO', `Brain: Interrupted processing before REPL while paused (${event.type} from ${event.source.type}:${event.source.id})`)
      return
    }

    try {
      // Only append to conversation history after successful parsing (avoid dirty data on retry)
      this.conversationHistory.push({ role: 'user', content: userMessage })
      // Store reasoning in the assistant message's reasoning field (if available)
      // Reasoning is transient thinking and doesn't need the [REASONING] prefix hack anymore
      const reasoning = usedDeterministicTemplate
        ? (capturedReasoning ? `deterministic_autonomy_template | ${capturedReasoning}` : 'deterministic_autonomy_template')
        : (capturedReasoning || undefined)

      this.conversationHistory.push({
        role: 'assistant',
        content: result,
        ...(reasoning !== undefined && { reasoning }),
      } as Message)

      // Trim conversation history as an in-memory safety net.
      // The active context boundary system handles LLM context window sizing;
      // this only prevents unbounded memory growth for very long sessions.
      if (this.conversationHistory.length > MAX_CONVERSATION_HISTORY_MESSAGES) {
        const trimCount = this.conversationHistory.length - MAX_CONVERSATION_HISTORY_MESSAGES
        this.conversationHistory = this.conversationHistory.slice(trimCount)
        // Adjust the active context start index to account for removed messages
        this.activeContextStartIndex = Math.max(0, this.activeContextStartIndex - trimCount)
      }

      const actionDefs = new Map(this.deps.taskExecutor.getAvailableActions().map(action => [action.name, action]))

      const normalizedLlmCode = this.normalizeReplCode(result)
      const codeToEvaluate = this.repl.canEvaluateAsExpression(normalizedLlmCode)
        ? `return (\n${normalizedLlmCode}\n)`
        : normalizedLlmCode

      const runResult = await this.repl.evaluate(
        codeToEvaluate,
        this.deps.taskExecutor.getAvailableActions(),
        this.createRuntimeGlobals(event, snapshot as unknown as Record<string, unknown>, bot),
        async (action: ActionInstruction) => {
          this.assertFollowIndependencePolicy(action, event)
          const actionDef = actionDefs.get(action.tool)
          if (action.tool === 'stop') {
            return this.executeStopAction(bot, turnId)
          }

          const isControlAction = this.isQueueConsumingControlAction(action, actionDef)
          if (isControlAction)
            return this.enqueueControlAction(bot, action, turnId)

          if (actionDef?.followControl === 'detach')
            this.deps.reflexManager.clearFollowTarget()

          return this.deps.taskExecutor.executeActionWithResult(action)
        },
      )

      this.lastReplOutcome = {
        actionCount: runResult.actions.length,
        okCount: runResult.actions.filter(item => item.ok).length,
        errorCount: runResult.actions.filter(item => !item.ok).length,
        returnValue: runResult.returnValue,
        logs: runResult.logs.slice(-3),
        updatedAt: Date.now(),
      }
      this.appendLlmLog({
        turnId,
        kind: 'repl_result',
        eventType: event.type,
        sourceType: event.source.type,
        sourceId: event.source.id,
        tags: [
          'repl',
          runResult.actions.length === 0 ? 'no_actions' : 'actions',
          runResult.actions.some(item => !item.ok) ? 'error' : 'ok',
        ],
        text: `actions=${runResult.actions.length} return=${runResult.returnValue ?? 'undefined'}`,
        metadata: {
          returnValue: runResult.returnValue,
          actionCount: runResult.actions.length,
          okCount: runResult.actions.filter(item => item.ok).length,
          errorCount: runResult.actions.filter(item => !item.ok).length,
          actions: runResult.actions.map(item => ({
            tool: item.action.tool,
            ok: item.ok,
            error: item.error,
          })),
          logs: runResult.logs.slice(-5),
        },
      })
      if (usedDeterministicTemplate && deterministicTemplate) {
        const rewardTotal = missionContext.optimizer?.telemetry.reward.total
          ?? this.missionManager.getOptimizer().telemetry.reward.total
        const hasActionFailure = runResult.actions.some(item => !item.ok)
        const onlySkips = runResult.actions.length === 0 || runResult.actions.every(item => item.action.tool === 'skip')
        const hasExecutableAction = runResult.actions.some(item => item.action.tool !== 'skip')
        const outcome = hasActionFailure
          ? 'failure'
          : onlySkips
            ? 'neutral'
            : 'success'
        const detail = hasActionFailure
          ? runResult.actions.filter(item => !item.ok).map(item => `${item.action.tool}: ${item.error ?? 'unknown error'}`).join(' | ')
          : onlySkips
            ? `actions=${runResult.actions.length}; return=${runResult.returnValue ?? 'undefined'}`
            : runResult.actions.map(item => item.action.tool).join(', ')
        this.missionManager.noteTemplateExecution(deterministicTemplate.patternId, outcome, detail)
        this.learningJournal.record({
          type: 'template_execution',
          at: Date.now(),
          turnId,
          patternId: deterministicTemplate.patternId,
          outcome,
          detail,
          missionStep: missionContext.mission.nextStepId,
          rewardTotal,
        })
        if (deterministicTemplate.patternId === 'resource.collect_food_local_scan') {
          const pendingFood = this.pendingFoodStrategyExecutions.get(turnId)
          if (pendingFood) {
            const matchedFoodAction = runResult.actions.some(item => this.matchesFoodStrategyAction(pendingFood.strategy, item.action))
            if (pendingFood.strategy === 'skip' || runResult.actions.length === 0 || runResult.actions.every(item => item.action.tool === 'skip')) {
              this.recordFoodStrategyResult(turnId, outcome !== 'failure', undefined, outcome === 'failure' ? detail : null)
            }
            else if (!matchedFoodAction) {
              this.recordFoodStrategyResult(turnId, false, undefined, `Food strategy ${pendingFood.strategy} did not dispatch a matching action.`)
            }
          }
        }
        this.reportDeterministicResourceDiscovery(missionContext.mission, outcome, detail, runResult.actions)
        this.pendingDeterministicExecutorFeedback = hasExecutableAction
      }
      this.updateErrorBurstGuardCompletion(
        turnId,
        runResult.actions.map(item => ({
          action: item.action,
          ok: item.ok,
        })),
      )
      this.maybeActivateErrorBurstGuard(bot, event, turnId)

      if (runResult.actions.length === 0 || runResult.actions.every(item => item.action.tool === 'skip')) {
        this.debugService.emit('debug:repl_result', {
          source: 'llm',
          code: result,
          logs: runResult.logs,
          actions: this.toDebugReplActions(runResult.actions),
          returnValue: runResult.returnValue,
          durationMs: 0,
          timestamp: Date.now(),
        })
        if (runResult.actions.length === 0 && !usedDeterministicTemplate) {
          this.queueNoActionFollowup(bot, event, turnId, runResult.returnValue, runResult.logs)
        }
        else if (runResult.actions.length === 0 && usedDeterministicTemplate) {
          this.deps.logger.withFields({
            patternId: deterministicTemplate?.patternId ?? null,
            returnValue: runResult.returnValue,
            logs: runResult.logs.slice(-3),
          }).log('Brain: deterministic autonomy template produced no executable action')
          this.appendLlmLog({
            turnId,
            kind: 'scheduler',
            eventType: event.type,
            sourceType: event.source.type,
            sourceId: event.source.id,
            tags: ['scheduler', 'autonomy', 'template', 'no_action_suppressed'],
            text: 'Suppressed no-action follow-up for deterministic autonomy template',
            metadata: {
              patternId: deterministicTemplate?.patternId ?? null,
              returnValue: runResult.returnValue,
              logs: runResult.logs.slice(-5),
            },
          })
        }
        this.deps.logger.log('INFO', 'Brain: Skipping turn (observing)')
        this.emitConversationUpdate(false)
        return
      }

      this.debugService.emit('debug:repl_result', {
        source: 'llm',
        code: result,
        logs: runResult.logs,
        actions: this.toDebugReplActions(runResult.actions),
        returnValue: runResult.returnValue,
        durationMs: 0,
        timestamp: Date.now(),
      })

      this.deps.logger.log('INFO', `Brain: Executed ${runResult.actions.length} action(s)`, {
        actions: runResult.actions.map(item => ({
          tool: item.action.tool,
          ok: item.ok,
          result: item.result,
          error: item.error,
        })),
        logs: runResult.logs,
        returnValue: runResult.returnValue,
      })
      this.emitConversationUpdate(false)
    }
    catch (err) {
      if (usedDeterministicTemplate && deterministicTemplate) {
        const rewardTotal = missionContext.optimizer?.telemetry.reward.total
          ?? this.missionManager.getOptimizer().telemetry.reward.total
        this.missionManager.noteTemplateExecution(deterministicTemplate.patternId, 'failure', toErrorMessage(err))
        this.learningJournal.record({
          type: 'template_execution',
          at: Date.now(),
          turnId,
          patternId: deterministicTemplate.patternId,
          outcome: 'failure',
          detail: toErrorMessage(err),
          missionStep: missionContext.mission.nextStepId,
          rewardTotal,
        })
        if (deterministicTemplate.patternId === 'resource.collect_food_local_scan')
          this.recordFoodStrategyResult(turnId, false, undefined, toErrorMessage(err))
        this.reportDeterministicResourceDiscovery(missionContext.mission, 'failure', toErrorMessage(err), [])
      }
      this.deps.logger.withError(err).error('Brain: Failed to execute decision')
      this.appendLlmLog({
        turnId,
        kind: 'repl_error',
        eventType: event.type,
        sourceType: event.source.type,
        sourceId: event.source.id,
        tags: ['repl', 'error'],
        text: truncateForPrompt(toErrorMessage(err), 360),
        metadata: {
          code: result,
        },
      })
      this.maybeActivateErrorBurstGuard(bot, event, turnId)
      this.debugService.emit('debug:repl_result', {
        source: 'llm',
        code: result,
        logs: [],
        actions: [],
        error: toErrorMessage(err),
        durationMs: 0,
        timestamp: Date.now(),
      })
      void this.enqueueEvent(bot, {
        type: 'feedback',
        payload: { status: 'failure', error: toErrorMessage(err) },
        source: { type: 'system', id: 'brain' },
        timestamp: Date.now(),
      })
      this.emitConversationUpdate(false)
    }
  }

  private buildUserMessage(event: BotEvent, contextView: string): string {
    const parts: string[] = []

    // 1. Event Content
    if (event.type === 'perception') {
      const signal = event.payload as PerceptionSignal
      if (signal.type === 'chat_message') {
        parts.push(`[EVENT] ${signal.description}`)
      }
      else {
        parts.push(`[EVENT] Perception Signal: ${signal.description}`)
      }
    }
    else if (event.type === 'feedback') {
      const p = event.payload as any
      const tool = p.action?.tool || 'unknown'
      if (p.status === 'success') {
        const resultText = typeof p.result === 'string' ? p.result : stringifyForLog(p.result)
        parts.push(`[FEEDBACK] ${tool}: Success. ${truncateForPrompt(resultText, 200)}`)
      }
      else {
        parts.push(`[FEEDBACK] ${tool}: Failed. ${p.error}`)
      }
    }
    else {
      parts.push(`[EVENT] ${event.type}: ${JSON.stringify(event.payload)}`)
    }

    if (this.isAutonomyTickEvent(event)) {
      const payload = (event.payload ?? {}) as {
        reason?: string
        mode?: string
        maxActionsPerCycle?: number
        recoveryAfterMs?: number
        giveUpReason?: string
      }
      const mode = typeof payload.mode === 'string' ? payload.mode : config.auto.mode
      const maxActionsPerCycle = typeof payload.maxActionsPerCycle === 'number'
        ? payload.maxActionsPerCycle
        : config.auto.maxActionsPerCycle
      parts.push(`[AUTONOMY] Scheduled self-directed tick. mode=${mode}; maxActionsPerCycle=${maxActionsPerCycle}; policy=low-risk-only`)
      if (payload.reason === 'autonomy_recovery_tick') {
        parts.push(`[AUTONOMY_RECOVERY] Previous giveUp timed out after ${payload.recoveryAfterMs ?? config.auto.giveUpRecoveryMs}ms. Resume with a conservative recovery step instead of waiting for player input. previousReason=${payload.giveUpReason ?? 'unknown'}`)
      }
      parts.push('[AUTONOMY_RULE] Prioritize safe maintenance tasks (survival, inventory cleanup, nearby low-risk gathering). If uncertain or risky, call await skip().')
    }

    // 2. Perception Snapshot Diff
    // Compare with last
    if (contextView !== this.lastContextView) {
      parts.push(contextView)
      // Note: We don't update this.lastContextView here; caller does it after building message
    }

    if (this.givenUp) {
      parts.push(`[STATE] giveUp active (halted until player input). reason=${this.giveUpReason ?? 'unknown'}`)
    }

    if (this.errorBurstGuardState) {
      const guard = this.errorBurstGuardState
      parts.push(`[ERROR_BURST_GUARD] active. errors=${guard.errorTurnCount}/${guard.windowTurns}; threshold=${guard.threshold}`)
      if (guard.recentErrorSummary.length > 0) {
        const condensed = guard.recentErrorSummary
          .slice(0, 3)
          .map(summary => truncateForPrompt(summary, 180))
          .join(' || ')
        parts.push(`[ERROR_BURST_GUARD] recent=${condensed}`)
      }
      parts.push(`[MANDATORY] Too many recent errors. This turn must include BOTH: await giveUp({ reason: "..." }) and await chat({ message: "...", feedback: false }). Explain what failed and what you will do next.`)
    }

    if (this.lastReplOutcome) {
      const ageMs = Date.now() - this.lastReplOutcome.updatedAt
      const returnValue = truncateForPrompt(this.lastReplOutcome.returnValue ?? 'undefined')
      const logs = this.lastReplOutcome.logs.length > 0
        ? this.lastReplOutcome.logs.map((line, index) => `#${index + 1} ${truncateForPrompt(line, 120)}`).join(' | ')
        : '(none)'
      parts.push(`[SCRIPT] Last eval ${ageMs}ms ago: return=${returnValue}; actions=${this.lastReplOutcome.actionCount} (ok=${this.lastReplOutcome.okCount}, err=${this.lastReplOutcome.errorCount}); logs=${logs}`)
    }

    const queueSnapshot = this.getActionQueueSnapshot()
    const runningLabel = queueSnapshot.executing
      ? `${queueSnapshot.executing.tool}#${queueSnapshot.executing.id}`
      : 'none'
    parts.push(`[ACTION_QUEUE] executing=${runningLabel}; pending=${queueSnapshot.counts.pending}; total=${queueSnapshot.counts.total}/${queueSnapshot.capacity.total}`)
    const mission = this.missionManager.getMission()
    if (mission) {
      parts.push(`[MISSION] stage=${mission.stage}; objective=${mission.objective}; nextStep=${mission.nextStepId}; detail=${mission.nextStep}; reason=${mission.reason}; lastProgress=${Date.now() - mission.lastProgressAt}ms ago via ${mission.lastProgressReason}`)
      if (mission.templatePatternId) {
        parts.push(`[MISSION] templatePatternId=${mission.templatePatternId}; instruction=Use patterns.get(mission.templatePatternId) and follow it closely on autonomy ticks.`)
      }
      if (mission.foodStrategyHint) {
        parts.push(`[MISSION] foodStrategyHint=${mission.foodStrategyHint}; foodPressure=${mission.foodPressureLevel ?? 'unknown'}; infrastructureReady=${mission.foodInfrastructureReady ?? false}`)
      }
      if (mission.foodStrategyCandidates && mission.foodStrategyCandidates.length > 0) {
        const foodCandidates = mission.foodStrategyCandidates
          .slice(0, 3)
          .map(candidate => `${candidate.strategy}:${candidate.risk}:${candidate.score}`)
          .join(' | ')
        parts.push(`[MISSION] foodStrategyCandidates=${foodCandidates}`)
      }
      if (mission.lastFailureReason) {
        parts.push(`[MISSION] lastFailure=${truncateForPrompt(mission.lastFailureReason, 180)}`)
      }
      if (mission.blockers.length > 0) {
        parts.push(`[MISSION] blockers=${mission.blockers.map(item => truncateForPrompt(item, 120)).join(' | ')}`)
      }
      if (mission.suggestedActions.length > 0) {
        const suggestedActions = mission.suggestedActions
          .map(action => `${action.tool}:${truncateForPrompt(action.reason, 80)}`)
          .join(' | ')
        parts.push(`[MISSION] suggestedActions=${suggestedActions}`)
      }
      parts.push(`[MISSION] recoveryHint=${truncateForPrompt(mission.recoveryHint, 220)}`)
    }
    const base = this.baseManager.getState()
    parts.push(`[BASE] ready=${base.isReady}; near=${base.isNearBase}; hasBed=${base.hasBed}; hasChest=${base.hasChest}; hasFurnace=${base.hasFurnace}; distance=${base.distanceToBase ?? 'unknown'}; reason=${truncateForPrompt(base.reason, 180)}`)
    if (base.anchor) {
      parts.push(`[BASE] anchor=${base.anchor.x},${base.anchor.y},${base.anchor.z}`)
    }
    const survival = this.survivalManager.getState()
    parts.push(`[SURVIVAL] mode=${survival.mode}; recoveryPhase=${survival.recoveryPhase}; priority=${survival.priority}; timePhase=${survival.timePhase}; hostiles=${survival.nearbyHostiles}; pauseMission=${survival.shouldPauseMission}; returnBase=${survival.shouldReturnBase}; reason=${truncateForPrompt(survival.reason, 180)}`)
    if (survival.deathPoint) {
      parts.push(`[SURVIVAL] deathPoint=${survival.deathPoint.x},${survival.deathPoint.y},${survival.deathPoint.z}; age=${survival.deathPointAgeMs ?? 'unknown'}ms`)
    }
    if (survival.suggestedTemplates.length > 0) {
      parts.push(`[SURVIVAL] templates=${survival.suggestedTemplates.join(' | ')}`)
    }
    const watchdog = this.missionManager.getWatchdog()
    parts.push(`[WATCHDOG] status=${watchdog.status}; idleForMs=${watchdog.idleForMs}; queueStalled=${watchdog.queueStalled}; reason=${watchdog.reason}`)
    const safety = this.missionManager.getSafety()
    parts.push(`[SAFETY] status=${safety.status}; health=${safety.health}; food=${safety.food}; recentDeaths=${safety.recentDeaths}; deathLoop=${safety.deathLoopSuspected}; reason=${safety.reason}`)
    if (safety.suggestedActions.length > 0) {
      const safetyActions = safety.suggestedActions
        .map(action => `${action.tool}:${truncateForPrompt(action.reason, 80)}`)
        .join(' | ')
      parts.push(`[SAFETY] suggestedActions=${safetyActions}`)
    }
    const optimizer = this.missionManager.getOptimizer()
    parts.push(`[OPTIMIZER] reward=${optimizer.telemetry.reward.total}; recentTicks=${optimizer.telemetry.recent.autonomyTicks}; recentFailures=${optimizer.telemetry.recent.actionFailures}; recentDeaths=${optimizer.telemetry.recent.deaths}; summary=${truncateForPrompt(optimizer.summary, 220)}`)
    if (optimizer.failures.length > 0) {
      const failures = optimizer.failures
        .slice(0, 3)
        .map(failure => `${failure.id}:${failure.priority}:${failure.occurrences}`)
        .join(' | ')
      parts.push(`[OPTIMIZER] failures=${failures}`)
    }
    if (optimizer.strategies.length > 0) {
      const strategies = optimizer.strategies
        .slice(0, 2)
        .map(strategy => `${strategy.id}:${strategy.priority}:${truncateForPrompt(strategy.expectedImpact, 80)}`)
        .join(' | ')
      parts.push(`[OPTIMIZER] strategies=${strategies}`)
    }
    if (optimizer.nextTask) {
      parts.push(`[OPTIMIZER] nextTask=${optimizer.nextTask.title}; focus=${optimizer.nextTask.focusArea}; basedOn=${optimizer.nextTask.basedOn}; objective=${truncateForPrompt(optimizer.nextTask.objective, 200)}`)
    }
    if (optimizer.templates.length > 0) {
      const templates = optimizer.templates
        .slice(0, 2)
        .map(template => `${template.patternId}:${template.lastOutcome}:runs=${template.runs}:sr=${template.successRate}`)
        .join(' | ')
      parts.push(`[OPTIMIZER] templates=${templates}`)
    }
    const strategy = this.missionManager.getStrategy()
    parts.push(`[STRATEGY] active=${strategy.active.id}; version=${strategy.active.version}; foodBuffer=${strategy.active.mission.foodBufferTarget}; lowHealth=${strategy.active.survival.lowHealthThreshold}; watchdog=${strategy.active.navigation.watchdogStuckMsOverride ?? 'default'}; summary=${truncateForPrompt(strategy.active.label, 120)}`)
    if (strategy.selectedExperiment) {
      parts.push(`[STRATEGY] selectedExperiment=${strategy.selectedExperiment.id}; accepted=${strategy.selectedExperiment.accepted}; scoreDelta=${strategy.selectedExperiment.scoreDelta}; basedOn=${strategy.selectedExperiment.basedOn}`)
    }
    if (strategy.candidates.length > 0) {
      const candidates = strategy.candidates
        .slice(0, 2)
        .map(candidate => `${candidate.id}:${candidate.accepted ? 'accept' : 'hold'}:${candidate.scoreDelta}`)
        .join(' | ')
      parts.push(`[STRATEGY] candidates=${candidates}`)
    }
    const noActionBudget = this.getNoActionBudgetState()
    parts.push(`[NO_ACTION_BUDGET] remaining=${noActionBudget.remaining}; default=${noActionBudget.default}; max=${noActionBudget.max}; stagnation=${this.noActionFollowupStagnationCount}/${NO_ACTION_STAGNATION_REPEAT_LIMIT}`)
    // Only include [ERROR_BURST] line when the guard is actually active
    // (inactive state is the default and doesn't need to be stated every turn)
    if (this.errorBurstGuardState) {
      parts.push(`[ERROR_BURST] active=yes`)
    }

    // Context boundary status — reminds the model to use enterContext/exitContext
    const activeLabel = this.activeContextState.label
    const activeCount = this.conversationHistory.length - this.activeContextStartIndex
    const archivedCount = this.archivedContexts.length
    if (activeLabel) {
      parts.push(`[CONTEXT] active="${activeLabel}" (${activeCount} messages); archived=${archivedCount}`)
    }
    else {
      parts.push(`[CONTEXT] no active context (${activeCount} messages unmanaged); archived=${archivedCount}. Remember: call enterContext('label') when starting a task.`)
    }

    return parts.join('\n\n')
  }

  private shouldSuppressDuringGiveUp(event: BotEvent): boolean {
    if (!this.givenUp)
      return false

    if (event.source.type === 'system' && event.source.id === ERROR_BURST_GUARD_SOURCE_ID)
      return false

    if (this.maybeRecoverFromGiveUpViaAutonomy(event))
      return false

    if (event.type !== 'perception')
      return true

    const signal = event.payload as PerceptionSignal
    return signal.type !== 'chat_message'
  }

  private resumeFromGiveUpIfNeeded(event: BotEvent): void {
    if (!this.givenUp)
      return

    if (event.type !== 'perception')
      return

    const signal = event.payload as PerceptionSignal
    if (signal.type !== 'chat_message')
      return

    this.clearGiveUpState('player_chat')
  }
}
