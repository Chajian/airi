import type { Logg } from '@guiiai/logg'
import type { Bot, BotOptions } from 'mineflayer'

import type { MineflayerPlugin } from './plugin'
import type { TickEvents, TickEventsHandler } from './ticker'
import type { EventHandlers, EventsHandler } from './types'

import EventEmitter from 'eventemitter3'
import mineflayer from 'mineflayer'

import { useLogg } from '@guiiai/logg'

import { parseCommand } from './command'
import { Components } from './components'
import { Health } from './health'
import { Memory } from './memory'
import { ChatMessageHandler } from './message'
import { suppressNextPathStop } from '../../skills/patched-goto'
import { Status } from './status'
import { Ticker } from './ticker'

export interface MineflayerOptions {
  botConfig: BotOptions
  plugins?: Array<MineflayerPlugin>
  reconnect?: {
    enabled?: boolean
    maxRetries?: number
  }
}

export class Mineflayer extends EventEmitter<EventHandlers> {
  public bot: Bot
  public username: string
  public health: Health = new Health()
  public ready: boolean = false
  public components: Components = new Components()
  public status: Status = new Status()
  public memory: Memory = new Memory()

  public isCreative: boolean = false
  public allowCheats: boolean = false
  public lastKnownPos: null | { x: number, y: number, z: number } = null

  private respawnRequestedAt: number | null = null
  private respawnTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectSpawnTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts: number = 0
  private isReconnecting: boolean = false
  private isStopping: boolean = false
  private reconnectPluginSetupPromise: Promise<void> = Promise.resolve()
  private duplicateLoginCount: number = 0
  private duplicateLoginWindowStart: number | null = null
  private reconnectSuspendedUntil: number | null = null

  private options: MineflayerOptions
  private logger: Logg
  private commands: Map<string, EventsHandler<'command'>> = new Map()
  private ticker: Ticker = new Ticker()
  private activeChatHandler: ((username: string, message: string) => void) | null = null

  constructor(options: MineflayerOptions) {
    super()
    this.options = options
    this.bot = mineflayer.createBot(options.botConfig)
    this.username = options.botConfig.username
    this.logger = useLogg(`Bot:${this.username}`).useGlobalConfig()

    this.on('interrupt', () => {
      this.logger.log('Interrupted')
    })
  }

  public interrupt(reason?: string) {
    this.logger.withFields({ reason }).log('Interrupt requested')

    try {
      suppressNextPathStop(this.bot);
      (this.bot).pathfinder?.stop?.()
    }
    catch { }

    try {
      (this.bot).pvp?.stop?.()
    }
    catch { }

    try {
      ; (this.bot).stopDigging?.()
    }
    catch { }

    try {
      ; (this.bot).deactivateItem?.()
    }
    catch { }

    try {
      if (typeof this.bot.clearControlStates === 'function') {
        this.bot.clearControlStates()
      }
      else {
        ; (['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'] as const).forEach((control) => {
          this.bot.setControlState(control as any, false)
        })
      }
    }
    catch { }

    this.logger.withFields({ reason }).log('Interrupted')
    this.emit('interrupt')
  }

  public static async asyncBuild(options: MineflayerOptions) {
    const mineflayer = new Mineflayer(options)

    mineflayer.bot.once('resourcePack', () => {
      mineflayer.bot.acceptResourcePack()
    })

    mineflayer.bot.on('time', () => {
      if (mineflayer.bot.time.timeOfDay === 0)
        mineflayer.emit('time:sunrise', { time: mineflayer.bot.time.timeOfDay })
      else if (mineflayer.bot.time.timeOfDay === 6000)
        mineflayer.emit('time:noon', { time: mineflayer.bot.time.timeOfDay })
      else if (mineflayer.bot.time.timeOfDay === 12000)
        mineflayer.emit('time:sunset', { time: mineflayer.bot.time.timeOfDay })
      else if (mineflayer.bot.time.timeOfDay === 18000)
        mineflayer.emit('time:midnight', { time: mineflayer.bot.time.timeOfDay })
    })

    mineflayer.bot.on('health', () => {
      mineflayer.logger.withFields({
        health: mineflayer.health.value,
        lastDamageTime: mineflayer.health.lastDamageTime,
        lastDamageTaken: mineflayer.health.lastDamageTaken,
        previousHealth: mineflayer.bot.health,
      }).log('Health updated')

      if (mineflayer.bot.health < mineflayer.health.value) {
        mineflayer.health.lastDamageTime = Date.now()
        mineflayer.health.lastDamageTaken = mineflayer.health.value - mineflayer.bot.health
      }

      mineflayer.health.value = mineflayer.bot.health
    })

    mineflayer.bot.once('spawn', () => {
      mineflayer.ready = true
      mineflayer.logger.log('Bot ready')
      mineflayer.duplicateLoginCount = 0
      mineflayer.duplicateLoginWindowStart = null
      mineflayer.reconnectSuspendedUntil = null
    })

    mineflayer.bot.on('spawn', () => {
      mineflayer.respawnRequestedAt = null
      if (mineflayer.respawnTimer) {
        clearTimeout(mineflayer.respawnTimer)
        mineflayer.respawnTimer = null
      }
    })

    mineflayer.bot.on('death', () => {
      mineflayer.logger.error('Bot died')

      const now = Date.now()
      if (mineflayer.respawnRequestedAt && now - mineflayer.respawnRequestedAt < 3000)
        return

      mineflayer.respawnRequestedAt = now
      if (mineflayer.respawnTimer)
        clearTimeout(mineflayer.respawnTimer)

      mineflayer.respawnTimer = setTimeout(() => {
        mineflayer.respawnTimer = null

        if (!mineflayer.bot || !mineflayer.bot._client)
          return

        try {
          mineflayer.bot.respawn()
          mineflayer.logger.log('Respawn requested')
        }
        catch (err) {
          mineflayer.logger.errorWithError('Failed to respawn', err as Error)
        }
      }, 750)
    })

    mineflayer.bot.on('kicked', (reason: string) => {
      const normalized = mineflayer.normalizeDisconnectReason(reason)
      mineflayer.logger.withFields({ reason: normalized }).error('Bot was kicked')
      mineflayer.tryReconnect(normalized ?? 'kicked')
    })

    mineflayer.bot.on('end', (reason) => {
      mineflayer.logger.withFields({ reason }).log('Bot ended')
      mineflayer.tryReconnect(reason ?? 'end')
    })

    mineflayer.bot.on('error', (err: Error) => {
      mineflayer.logger.errorWithError('Bot error:', err)
    })

    mineflayer.bot.on('spawn', () => {
      if (mineflayer.activeChatHandler) {
        mineflayer.bot.removeListener('chat', mineflayer.activeChatHandler)
      }
      mineflayer.activeChatHandler = mineflayer.handleCommand()
      mineflayer.bot.on('chat', mineflayer.activeChatHandler)
    })

    mineflayer.bot.on('spawn', async () => {
      for (const plugin of options?.plugins || []) {
        if (plugin.spawned) {
          await plugin.spawned(mineflayer)
        }
      }
    })

    for (const plugin of options?.plugins || []) {
      if (plugin.created) {
        await plugin.created(mineflayer)
      }
    }

    // Load Plugins
    for (const plugin of options?.plugins || []) {
      if (plugin.loadPlugin) {
        mineflayer.bot.loadPlugin(await plugin.loadPlugin(mineflayer, mineflayer.bot, options.botConfig))
      }
    }

    mineflayer.ticker.on('tick', () => {
      mineflayer.status.update(mineflayer)
      mineflayer.isCreative = mineflayer.bot.game?.gameMode === 'creative'
      mineflayer.allowCheats = false
      const position = mineflayer.bot.entity?.position
      if (position) {
        mineflayer.lastKnownPos = {
          x: position.x,
          y: position.y,
          z: position.z,
        }
      }
    })

    return mineflayer
  }

  public async loadPlugin(plugin: MineflayerPlugin) {
    if (plugin.created)
      await plugin.created(this)

    if (plugin.loadPlugin) {
      this.bot.loadPlugin(await plugin.loadPlugin(this, this.bot, this.options.botConfig))
    }

    if (plugin.spawned)
      this.bot.once('spawn', () => plugin.spawned?.(this))
  }

  public onCommand(commandName: string, cb: EventsHandler<'command'>) {
    this.commands.set(commandName, cb)
  }

  public onTick(event: TickEvents, cb: TickEventsHandler<TickEvents>) {
    this.ticker.on(event, cb)
  }

  public offTick(event: TickEvents, cb: TickEventsHandler<TickEvents>) {
    this.ticker.off(event, cb)
  }

  public async stop() {
    this.isStopping = true

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    if (this.reconnectSpawnTimer) {
      clearTimeout(this.reconnectSpawnTimer)
      this.reconnectSpawnTimer = null
    }

    for (const plugin of this.options?.plugins || []) {
      if (plugin.beforeCleanup) {
        await plugin.beforeCleanup(this)
      }
    }
    this.components.cleanup()
    if (this.activeChatHandler) {
      this.bot.removeListener('chat', this.activeChatHandler)
      this.activeChatHandler = null
    }
    this.bot.quit()
    this.removeAllListeners()
  }

  private async initializeReconnectPlugins(): Promise<void> {
    for (const plugin of this.options?.plugins || []) {
      if (plugin.created) {
        await plugin.created(this)
      }
    }

    for (const plugin of this.options?.plugins || []) {
      if (plugin.loadPlugin) {
        const loadedPlugin = await plugin.loadPlugin(this, this.bot, this.options.botConfig)
        this.bot.loadPlugin(loadedPlugin)
      }
    }
  }

  private getReconnectDelayMs(reason: string, attempt: number): number {
    if (this.isDuplicateLoginReason(reason)) {
      return this.recordDuplicateLoginDelay()
    }

    return Math.min(5000, attempt * 500)
  }

  // Detect duplicate-login disconnect reasons for backoff and suspension.
  private isDuplicateLoginReason(reason: string): boolean {
    const normalized = String(reason ?? '').toLowerCase()
    return normalized.includes('duplicate_login') || normalized.includes('duplicate login')
  }

  private tryReconnect(reason: string) {
    const reconnectConfig = this.options.reconnect
    if (!reconnectConfig?.enabled || this.isStopping || this.isReconnecting) {
      return
    }

    const maxRetries = reconnectConfig.maxRetries ?? 5

    if (this.reconnectAttempts >= maxRetries) {
      this.logger.error(`Max reconnect attempts (${maxRetries}) reached. Giving up.`)
      return
    }

    this.reconnectAttempts++
    this.isReconnecting = true

    this.logger.withFields({
      reason,
      attempt: this.reconnectAttempts,
      maxRetries,
    }).log('Reconnecting...')

    const delayMs = this.getReconnectDelayMs(reason, this.reconnectAttempts)
    if (delayMs > 0) {
      if (this.reconnectTimer)
        clearTimeout(this.reconnectTimer)

      const now = Date.now()
      if (this.isDuplicateLoginReason(reason)) {
        const suspendedMs = this.reconnectSuspendedUntil && this.reconnectSuspendedUntil > now
          ? this.reconnectSuspendedUntil - now
          : null
        this.logger.withFields({
          delayMs,
          duplicateLoginCount: this.duplicateLoginCount,
          duplicateLoginWindowStart: this.duplicateLoginWindowStart,
          reconnectSuspendedUntil: this.reconnectSuspendedUntil,
          suspendedMs,
        }).log(suspendedMs ? 'Reconnect suspended due to duplicate_login' : 'Reconnect backoff due to duplicate_login')
      }
      else {
        this.logger.withFields({ delayMs }).log('Reconnect delayed')
      }
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        this.performReconnect()
      }, delayMs)
      return
    }

    this.performReconnect()
  }

  private performReconnect() {
    try {
      // Clean up old bot
      this.ready = false
      this.bot.removeAllListeners()

      // Create new bot with same config
      this.bot = mineflayer.createBot(this.options.botConfig)

      // Re-register all event handlers
      this.setupBotEventHandlers()

      // Reload plugins sequentially and expose readiness to spawn hooks.
      this.reconnectPluginSetupPromise = this.initializeReconnectPlugins().catch((error) => {
        this.logger.errorWithError('Reconnect plugin initialization failed', error as Error)
        // Don't re-throw: let the spawn handler degrade gracefully
      })

      // Safety net: if spawn never fires within 30s, reset isReconnecting
      // so future disconnect events can trigger a new reconnect attempt.
      if (this.reconnectSpawnTimer)
        clearTimeout(this.reconnectSpawnTimer)
      this.reconnectSpawnTimer = setTimeout(() => {
        this.reconnectSpawnTimer = null
        if (this.isReconnecting) {
          this.logger.error('Reconnect spawn timeout (30s), resetting reconnect state')
          this.isReconnecting = false
        }
      }, 30_000)

      this.logger.log('Reconnect initiated, waiting for spawn...')
    }
    catch (err) {
      this.logger.errorWithError('Reconnect failed', err as Error)
      this.isReconnecting = false
    }
  }

  private recordDuplicateLoginDelay(): number {
    const windowMs = 5 * 60 * 1000
    const now = Date.now()
    if (!this.duplicateLoginWindowStart || now - this.duplicateLoginWindowStart > windowMs) {
      this.duplicateLoginWindowStart = now
      this.duplicateLoginCount = 0
    }

    this.duplicateLoginCount += 1
    if (this.duplicateLoginCount >= 3) {
      this.reconnectSuspendedUntil = now + 5 * 60 * 1000
    }

    if (this.reconnectSuspendedUntil && this.reconnectSuspendedUntil > now) {
      return this.reconnectSuspendedUntil - now
    }

    return Math.min(60000, 15000 + (this.duplicateLoginCount - 1) * 15000)
  }

  private setupBotEventHandlers() {
    this.bot.once('resourcePack', () => {
      this.bot.acceptResourcePack()
    })

    this.bot.on('time', () => {
      if (this.bot.time.timeOfDay === 0)
        this.emit('time:sunrise', { time: this.bot.time.timeOfDay })
      else if (this.bot.time.timeOfDay === 6000)
        this.emit('time:noon', { time: this.bot.time.timeOfDay })
      else if (this.bot.time.timeOfDay === 12000)
        this.emit('time:sunset', { time: this.bot.time.timeOfDay })
      else if (this.bot.time.timeOfDay === 18000)
        this.emit('time:midnight', { time: this.bot.time.timeOfDay })
    })

    this.bot.on('health', () => {
      if (this.bot.health < this.health.value) {
        this.health.lastDamageTime = Date.now()
        this.health.lastDamageTaken = this.health.value - this.bot.health
      }
      this.health.value = this.bot.health
    })

    this.bot.once('spawn', () => {
      this.ready = true
      this.reconnectAttempts = 0
      this.isReconnecting = false
      if (this.reconnectSpawnTimer) {
        clearTimeout(this.reconnectSpawnTimer)
        this.reconnectSpawnTimer = null
      }
      this.logger.log('Bot ready (reconnected)')
      this.duplicateLoginCount = 0
      this.duplicateLoginWindowStart = null
      this.reconnectSuspendedUntil = null
    })

    this.bot.on('spawn', () => {
      this.respawnRequestedAt = null
      if (this.respawnTimer) {
        clearTimeout(this.respawnTimer)
        this.respawnTimer = null
      }
    })

    this.bot.on('death', () => {
      this.logger.error('Bot died')

      const now = Date.now()
      if (this.respawnRequestedAt && now - this.respawnRequestedAt < 3000)
        return

      this.respawnRequestedAt = now
      if (this.respawnTimer)
        clearTimeout(this.respawnTimer)

      this.respawnTimer = setTimeout(() => {
        this.respawnTimer = null

        if (!this.bot || !this.bot._client)
          return

        try {
          this.bot.respawn()
          this.logger.log('Respawn requested')
        }
        catch (err) {
          this.logger.errorWithError('Failed to respawn', err as Error)
        }
      }, 750)
    })

    this.bot.on('kicked', (reason: string) => {
      const normalized = this.normalizeDisconnectReason(reason)
      this.logger.withFields({ reason: normalized }).error('Bot was kicked')
      this.tryReconnect(normalized ?? 'kicked')
    })

    this.bot.on('end', (reason) => {
      this.logger.withFields({ reason }).log('Bot ended')
      this.tryReconnect(reason ?? 'end')
    })

    this.bot.on('error', (err: Error) => {
      this.logger.errorWithError('Bot error:', err)
    })

    this.bot.on('spawn', () => {
      if (this.activeChatHandler) {
        this.bot.removeListener('chat', this.activeChatHandler)
      }
      this.activeChatHandler = this.handleCommand()
      this.bot.on('chat', this.activeChatHandler)
    })

    this.bot.on('spawn', async () => {
      try {
        await this.reconnectPluginSetupPromise
      }
      catch {
        this.logger.error('Skipping spawned hooks: reconnect plugin initialization failed')
        return
      }

      for (const plugin of this.options?.plugins || []) {
        if (plugin.spawned) {
          await plugin.spawned(this)
        }
      }
    })
  }

  private normalizeDisconnectReason(reason: unknown): string {
    if (typeof reason === 'string')
      return reason

    if (reason && typeof reason === 'object') {
      const candidate = reason as Record<string, any>
      const translateValue = candidate?.value?.translate?.value
        ?? candidate?.translate?.value
        ?? candidate?.value?.translate
      if (typeof translateValue === 'string')
        return translateValue

      try {
        const serialized = JSON.stringify(reason)
        if (serialized && serialized !== '{}')
          return serialized
      }
      catch { }
    }

    return String(reason ?? 'unknown')
  }

  private handleCommand() {
    return new ChatMessageHandler(this.username).handleChat((sender, message) => {
      const { isCommand, command, args } = parseCommand(sender, message)

      if (!isCommand)
        return

      // Remove the # prefix from command
      const cleanCommand = command.slice(1)
      this.logger.withFields({ sender, command: cleanCommand, args }).log('Command received')

      const handler = this.commands.get(cleanCommand)
      if (handler) {
        handler({ time: this.bot.time.timeOfDay, command: { sender, isCommand, command: cleanCommand, args } })
        return
      }

      // Built-in commands
      switch (cleanCommand) {
        case 'help': {
          const commandList = Array.from(this.commands.keys()).concat(['help'])
          this.bot.chat(`Available commands: ${commandList.map(cmd => `#${cmd}`).join(', ')}`)
          break
        }
        default:
          this.bot.chat(`Unknown command: ${cleanCommand}`)
      }
    })
  }
}
