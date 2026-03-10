import type { Mineflayer } from '../../libs/mineflayer/core'
import type { Logger } from '../../utils/logger'
import type { CancellationToken } from '../conscious/task-state'
import type { ActionInstruction } from './types'

import { EventEmitter } from 'node:events'

import { ActionError } from '../../utils/errors'
import { ActionRegistry } from './action-registry'

interface TaskExecutorConfig {
  logger: Logger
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

export class TaskExecutor extends EventEmitter {
  private logger: Logger
  private initialized = false
  private actionRegistry: ActionRegistry

  constructor(config: TaskExecutorConfig) {
    super()
    this.logger = config.logger
    this.actionRegistry = new ActionRegistry()
  }

  public async initialize(): Promise<void> {
    if (this.initialized)
      return

    this.logger.log('Initializing Task Executor')
    this.initialized = true
  }

  /**
   * Set the mineflayer instance for action execution
   */
  public setMineflayer(mineflayer: Mineflayer): void {
    this.actionRegistry.setMineflayer(mineflayer)
  }

  public async destroy(): Promise<void> {
    this.initialized = false
  }

  public async executeAction(action: ActionInstruction, cancellationToken?: CancellationToken): Promise<void> {
    try {
      await this.executeActionWithResult(action, cancellationToken)
    }
    catch (error) {
      // Errors handled in runSingleAction event emission
    }
  }

  public async executeActionWithResult(action: ActionInstruction, cancellationToken?: CancellationToken): Promise<unknown> {
    if (!this.initialized) {
      throw new Error('TaskExecutor not initialized')
    }

    if (cancellationToken?.isCancelled) {
      this.logger.log('Action execution cancelled before start')
      return 'Action cancelled'
    }

    return this.runSingleAction(action)
  }

  private async runSingleAction(action: ActionInstruction): Promise<unknown> {
    this.emit('action:started', { action })

    try {
      const step = {
        description: action.tool,
        tool: action.tool,
        params: action.params,
      }
      const result = await this.actionRegistry.performAction(step)
      const explicitFailure = getExplicitActionFailure(result)
      if (explicitFailure) {
        const detail = explicitFailure.message ?? explicitFailure.reason ?? 'Action reported ok=false'
        const reasonSuffix = explicitFailure.reason ? ` [reason=${explicitFailure.reason}]` : ''
        if (explicitFailure.reason === 'interrupted')
          throw new ActionError('INTERRUPTED', `${detail}${reasonSuffix}`)
        throw new Error(`${detail}${reasonSuffix}`)
      }

      this.emit('action:completed', { action, result })
      return result
    }
    catch (error) {
      this.logger.withError(error).error('Action execution failed')

      // Interrupts are special - no feedback needed
      if (error instanceof ActionError && error.code === 'INTERRUPTED') {
        this.emit('action:cancelled', { action, error })
        return {
          ok: false,
          reason: 'interrupted',
          message: error.message,
        }
      }

      this.emit('action:failed', { action, error })
      throw error
    }
  }

  public getAvailableActions() {
    return this.actionRegistry.getAvailableActions()
  }
}
