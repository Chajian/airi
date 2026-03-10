import type { BotOptions } from 'mineflayer'

import { env } from 'node:process'

import { useLogger } from '../utils/logger'

const logger = useLogger()

// Configuration interfaces
interface OpenAIConfig {
  apiKey: string
  baseUrl: string
  model: string
  reasoningModel: string
}

interface AiriConfig {
  wsBaseUrl: string
  clientName: string
}

export type AutoMode = 'off' | 'safe' | 'full'

interface AutoConfig {
  mode: AutoMode
  tickMs: number
  cooldownMs: number
  maxActionsPerCycle: number
  giveUpRecoveryMs: number
  watchdogStuckMs: number
}

interface Config {
  openai: OpenAIConfig
  bot: BotOptions
  airi: AiriConfig
  auto: AutoConfig
}

function redactSecret(value: string): string {
  if (!value)
    return ''
  if (value.length <= 8)
    return '***'
  return `${value.slice(0, 4)}***${value.slice(-4)}`
}

// Helper functions for type-safe environment variable parsing
function getEnvVar<V extends string>(key: string, defaultValue?: V): V | undefined {
  return (env[key] || defaultValue) as V | undefined
}

function getEnvNumber(key: string, defaultValue: number): number {
  const raw = env[key]
  if (!raw)
    return defaultValue

  const parsed = Number.parseInt(raw, 10)
  return Number.isNaN(parsed) ? defaultValue : parsed
}

function getEnvAutoMode(key: string, defaultValue: AutoMode): AutoMode {
  const raw = env[key]
  if (!raw)
    return defaultValue

  const normalized = raw.trim().toLowerCase()
  if (normalized === 'off' || normalized === 'safe' || normalized === 'full')
    return normalized

  logger.warn(`Invalid AUTO_MODE "${raw}", falling back to "${defaultValue}"`)
  return defaultValue
}

// Default configurations
const defaultConfig: Config = {
  openai: {
    apiKey: '',
    baseUrl: '',
    model: '',
    reasoningModel: '',
  },
  bot: {
    username: 'airi-bot',
    host: 'localhost',
    port: 25565,
    password: '',
    version: '1.20',
  },
  airi: {
    wsBaseUrl: 'ws://localhost:6121/ws',
    clientName: 'minecraft-bot',
  },
  auto: {
    mode: 'off',
    tickMs: 15000,
    cooldownMs: 10000,
    maxActionsPerCycle: 2,
    giveUpRecoveryMs: 60000,
    watchdogStuckMs: 120000,
  },
}

// Create a singleton config instance
export const config: Config = { ...defaultConfig }

// Initialize environment configuration
export function initEnv(): void {
  logger.log('Initializing environment variables')

  // Update config with environment variables
  config.openai = {
    apiKey: getEnvVar('OPENAI_API_KEY', defaultConfig.openai.apiKey)!,
    baseUrl: getEnvVar('OPENAI_API_BASEURL', defaultConfig.openai.baseUrl)!,
    model: getEnvVar('OPENAI_MODEL', defaultConfig.openai.model)!,
    reasoningModel: getEnvVar('OPENAI_REASONING_MODEL', defaultConfig.openai.reasoningModel)!,
  }

  config.bot = {
    username: getEnvVar('BOT_USERNAME', defaultConfig.bot.username as string)!,
    host: getEnvVar('BOT_HOSTNAME', defaultConfig.bot.host as string)!,
    port: getEnvNumber('BOT_PORT', defaultConfig.bot.port as number),
    auth: getEnvVar('BOT_AUTH', defaultConfig.bot.auth as string | undefined) as BotOptions['auth'],
    version: getEnvVar('BOT_VERSION', defaultConfig.bot.version as string),
  }

  config.airi = {
    wsBaseUrl: getEnvVar('AIRI_WS_BASEURL', defaultConfig.airi.wsBaseUrl)!,
    clientName: getEnvVar('AIRI_CLIENT_NAME', defaultConfig.airi.clientName)!,
  }

  config.auto = {
    mode: getEnvAutoMode('AUTO_MODE', defaultConfig.auto.mode),
    tickMs: Math.max(2000, getEnvNumber('AUTO_TICK_MS', defaultConfig.auto.tickMs)),
    cooldownMs: Math.max(0, getEnvNumber('AUTO_COOLDOWN_MS', defaultConfig.auto.cooldownMs)),
    maxActionsPerCycle: Math.max(1, getEnvNumber('AUTO_MAX_ACTIONS_PER_CYCLE', defaultConfig.auto.maxActionsPerCycle)),
    giveUpRecoveryMs: Math.max(0, getEnvNumber('AUTO_GIVEUP_RECOVERY_MS', defaultConfig.auto.giveUpRecoveryMs)),
    watchdogStuckMs: Math.max(30000, getEnvNumber('AUTO_WATCHDOG_STUCK_MS', defaultConfig.auto.watchdogStuckMs)),
  }

  logger.withFields({
    config: {
      ...config,
      openai: {
        ...config.openai,
        apiKey: redactSecret(config.openai.apiKey),
      },
    },
  }).log('Environment variables initialized')
}
