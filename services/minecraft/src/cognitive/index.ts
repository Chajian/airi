import type { MineflayerPlugin } from '../libs/mineflayer'
import type { CognitiveEngineOptions, MineflayerWithAgents } from './types'

import { config } from '../composables/config'
import { DebugService } from '../debug'
import { McpReplServer } from '../debug/mcp-repl-server'
import { ChatMessageHandler } from '../libs/mineflayer'
import { AutonomyController } from './autonomy/controller'
import { AUTONOMY_TICK_SOURCE_ID } from './autonomy/types'
import { createAgentContainer } from './container'

const AUTONOMY_START_DELAY_MS = 5_000

function formatAutonomyStatus(status: ReturnType<AutonomyController['getStatus']>): string {
  const switchText = status.enabled ? 'on' : 'off'
  const nextTickText = typeof status.nextTickInMs === 'number' ? `${status.nextTickInMs}ms` : 'n/a'
  return `[debug] auto=${switchText} mode=${status.mode} tick=${status.tickMs}ms cooldown=${status.cooldownMs}ms maxActions=${status.maxActionsPerCycle} next=${nextTickText}`
}

export function CognitiveEngine(options: CognitiveEngineOptions): MineflayerPlugin {
  let container: ReturnType<typeof createAgentContainer>
  let spawnHandler: (() => void) | null = null
  let mcpReplServer: McpReplServer | null = null
  let autonomyController: AutonomyController | null = null
  let chatHandlerCleanup: (() => void) | null = null
  let started = false
  let damageWakeCleanup: (() => void) | null = null

  // Keep airiClient reference for future use
  void options.airiClient

  return {
    async created(bot) {
      // Create container and get required services
      container = createAgentContainer()
      const botWithAgents = bot as unknown as MineflayerWithAgents

      const perceptionPipeline = container.resolve('perceptionPipeline')
      const brain = container.resolve('brain')
      const reflexManager = container.resolve('reflexManager')
      const taskExecutor = container.resolve('taskExecutor')
      const logger = container.resolve('logger')
      const debugService = DebugService.getInstance()
      mcpReplServer = new McpReplServer(brain)
      mcpReplServer.start()

      debugService.onCommand('request_repl_state', () => {
        debugService.emit('debug:repl_state', brain.getReplState())
      })

      debugService.onCommand('request_conversation', () => {
        brain.broadcastConversationState()
      })

      debugService.onCommand('request_runtime_snapshot', () => {
        debugService.emit('debug:runtime_snapshot', {
          snapshot: brain.getRuntimeMonitorSnapshot(botWithAgents),
          timestamp: Date.now(),
        })
      })

      debugService.onCommand('execute_repl', async (command) => {
        if (command.type !== 'execute_repl')
          return

        const code = command.payload?.code
        if (typeof code !== 'string') {
          debugService.emit('debug:repl_result', {
            source: 'manual',
            code: '',
            logs: [],
            actions: [],
            error: 'Invalid REPL request: code must be a string',
            durationMs: 0,
            timestamp: Date.now(),
          })
          return
        }

        const result = await brain.executeDebugRepl(code)
        debugService.emit('debug:repl_result', result)
      })

      // Initialize task executor with mineflayer instance
      taskExecutor.setMineflayer(bot)
      await taskExecutor.initialize()

      botWithAgents.reflexManager = reflexManager

      const startCognitive = () => {
        if (started)
          return
        started = true

        // Initialize layers
        reflexManager.init(botWithAgents)
        brain.init(botWithAgents)

        // Ensure perception rules engine is instantiated (Awilix is lazy).
        void container.resolve('ruleEngine')

        // Initialize perception pipeline (raw events + detectors)
        perceptionPipeline.init(botWithAgents)

        autonomyController = new AutonomyController({
          mode: config.auto.mode,
          tickMs: config.auto.tickMs,
          cooldownMs: config.auto.cooldownMs,
          maxActionsPerCycle: config.auto.maxActionsPerCycle,
          startDelayMs: AUTONOMY_START_DELAY_MS,
          onTick: async (payload) => {
            await brain.injectDebugEvent({
              type: 'system_alert',
              payload,
              source: { type: 'system', id: AUTONOMY_TICK_SOURCE_ID },
              timestamp: payload.triggeredAt,
            })
          },
          onError: (err) => {
            logger.withError(err).warn('Cognitive: Autonomy tick failed')
          },
        })
        autonomyController.start()

        let lastObservedHealth = bot.bot.health
        let lastDamageWakeAt = 0
        const onHealth = () => {
          const currentHealth = bot.bot.health
          const previousHealth = lastObservedHealth
          const tookDamage = currentHealth < previousHealth
          lastObservedHealth = currentHealth

          if (!tookDamage || !autonomyController)
            return

          const now = Date.now()
          if (now - lastDamageWakeAt < 1000)
            return

          const requested = autonomyController.requestTick({
            reason: 'autonomy_recovery_tick',
            ignoreCooldown: true,
          })
          if (requested) {
            lastDamageWakeAt = now
            logger.withFields({
              health: currentHealth,
              previousHealth,
              requestedAt: now,
            }).log('Cognitive: requested autonomy recovery tick after damage')
          }
        }
        bot.bot.on('health', onHealth)
        damageWakeCleanup = () => {
          bot.bot.off('health', onHealth)
        }

        let tickCount = 0
        bot.onTick('tick', () => {
          tickCount++
          if (tickCount % 5 !== 0)
            return

          // Other periodic updates can go here
        })

        // Resolve EventBus for message handling
        const eventBus = container.resolve('eventBus')

        // NOTICE: EventBus trace forwarding disabled - trace logs removed to reduce noise
        // All events from EventBus were being forwarded to DebugService as trace events,
        // causing thousands of 'raw:sighted:entity_moved' entries in the logs.
        // Conscious layer (LLM) events are still logged separately.

        // Set message handling via EventBus
        const chatHandler = new ChatMessageHandler(bot.username)
        const onChat = (username: string, message: string) => {
          if (chatHandler.isBotMessage(username))
            return

          const normalizedMessage = message.trim().toLowerCase()

          if (normalizedMessage === '!pause') {
            const paused = brain.togglePaused()
            bot.bot.chat(`[debug] Cognitive engine ${paused ? 'paused' : 'resumed'} (by ${username}).`)
            return
          }

          if (normalizedMessage === '!auto status') {
            if (!autonomyController) {
              bot.bot.chat('[debug] Autonomy controller is unavailable.')
              return
            }

            bot.bot.chat(formatAutonomyStatus(autonomyController.getStatus()))
            return
          }

          if (normalizedMessage === '!auto on') {
            if (!autonomyController) {
              bot.bot.chat('[debug] Autonomy controller is unavailable.')
              return
            }

            const preferredMode = config.auto.mode === 'full' ? 'full' : 'safe'
            const status = autonomyController.enable(preferredMode)
            bot.bot.chat(`${formatAutonomyStatus(status)} (requested by ${username})`)
            return
          }

          if (normalizedMessage === '!auto off') {
            if (!autonomyController) {
              bot.bot.chat('[debug] Autonomy controller is unavailable.')
              return
            }

            const status = autonomyController.disable()
            bot.bot.chat(`${formatAutonomyStatus(status)} (requested by ${username})`)
            return
          }

          if (normalizedMessage === '!auto safe') {
            if (!autonomyController) {
              bot.bot.chat('[debug] Autonomy controller is unavailable.')
              return
            }

            const status = autonomyController.setMode('safe')
            bot.bot.chat(`${formatAutonomyStatus(status)} (requested by ${username})`)
            return
          }

          if (normalizedMessage === '!auto full') {
            if (!autonomyController) {
              bot.bot.chat('[debug] Autonomy controller is unavailable.')
              return
            }

            const status = autonomyController.setMode('full')
            bot.bot.chat(`${formatAutonomyStatus(status)} (requested by ${username})`)
            return
          }

          // Bridge chat directly into EventBus as a signal so Reflex can react to it.
          eventBus.emit({
            type: 'signal:chat_message',
            payload: Object.freeze({
              type: 'chat_message',
              description: `Chat from ${username}: "${message}"`,
              sourceId: username,
              confidence: 1.0,
              timestamp: Date.now(),
              metadata: {
                username,
                message,
              },
            }),
            source: {
              component: 'perception',
              id: 'chat',
            },
          })

          // Chat is handled via signal:chat_message only; no extra perception emission needed.
        }
        bot.bot.on('chat', onChat)
        chatHandlerCleanup = () => {
          bot.bot.off('chat', onChat)
        }
      }

      if (bot.bot.entity) {
        startCognitive()
      }
      else {
        spawnHandler = () => startCognitive()
        bot.bot.once('spawn', spawnHandler)
      }
    },

    async beforeCleanup(bot) {
      if (autonomyController) {
        autonomyController.stop()
        autonomyController = null
      }

      if (chatHandlerCleanup) {
        chatHandlerCleanup()
        chatHandlerCleanup = null
      }

      if (damageWakeCleanup) {
        damageWakeCleanup()
        damageWakeCleanup = null
      }

      if (mcpReplServer) {
        mcpReplServer.stop()
        mcpReplServer = null
      }

      if (container) {
        const brain = container.resolve('brain')
        brain.destroy()

        const taskExecutor = container.resolve('taskExecutor')
        await taskExecutor.destroy()

        const perceptionPipeline = container.resolve('perceptionPipeline')
        perceptionPipeline.destroy()

        const ruleEngine = container.resolve('ruleEngine')
        ruleEngine.destroy()

        const reflexManager = container.resolve('reflexManager')
        reflexManager.destroy()
      }

      if (spawnHandler) {
        bot.bot.off('spawn', spawnHandler)
        spawnHandler = null
      }
      started = false
    },
  }
}
