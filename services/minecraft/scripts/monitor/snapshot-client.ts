import type { DebugMessage, RuntimeSnapshotEvent, ServerEvent } from '../../src/debug/types'
import type { RuntimeSnapshot } from './types'

import WebSocket from 'ws'

export class SnapshotClientError extends Error {
  constructor(
    public readonly stage: 'connect_error' | 'unexpected_message' | 'repl_error' | 'repl_timeout' | 'empty_return_value' | 'json_parse_failed',
    message: string,
  ) {
    super(message)
    this.name = 'SnapshotClientError'
  }
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Normalize debug REPL payloads into a single object shape so the monitor never
// depends on shell-specific quote stripping or text parsing heuristics.
export function normalizeSnapshotPayload(value: unknown): RuntimeSnapshot {
  if (isObjectLike(value))
    return value as RuntimeSnapshot

  if (typeof value !== 'string')
    throw new SnapshotClientError('json_parse_failed', `Unsupported REPL return type: ${typeof value}`)

  let current: unknown = value.trim()
  if (!current)
    throw new SnapshotClientError('empty_return_value', 'Debug REPL returned an empty snapshot payload')

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (isObjectLike(current))
      return current as RuntimeSnapshot

    if (typeof current !== 'string')
      break

    const trimmed = current.trim()
    if (!trimmed)
      throw new SnapshotClientError('empty_return_value', 'Debug REPL returned an empty snapshot payload')

    const wrappedInSingleQuotes = trimmed.length >= 2 && trimmed.startsWith('\'') && trimmed.endsWith('\'')
    const wrappedInDoubleQuotes = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    const hasLeadingSingleQuote = trimmed.startsWith('\'')
    const hasTrailingSingleQuote = trimmed.endsWith('\'')
    const hasLeadingDoubleQuote = trimmed.startsWith('"')
    const hasTrailingDoubleQuote = trimmed.endsWith('"')

    let normalized = wrappedInSingleQuotes || wrappedInDoubleQuotes
      ? trimmed.slice(1, -1)
      : trimmed

    if (hasLeadingSingleQuote && normalized.startsWith('\'{') && normalized.endsWith('}'))
      normalized = normalized.slice(1)
    if (hasTrailingSingleQuote && normalized.startsWith('{') && normalized.endsWith('}\''))
      normalized = normalized.slice(0, -1)
    if (hasLeadingDoubleQuote && normalized.startsWith('"{') && normalized.endsWith('}'))
      normalized = normalized.slice(1)
    if (hasTrailingDoubleQuote && normalized.startsWith('{') && normalized.endsWith('}"'))
      normalized = normalized.slice(0, -1)

    try {
      current = JSON.parse(normalized)
      continue
    }
    catch {
      if (normalized.startsWith('{') && normalized.endsWith('}'))
        throw new SnapshotClientError('json_parse_failed', 'Debug REPL returned malformed JSON object payload')

      current = normalized
      break
    }
  }

  throw new SnapshotClientError('json_parse_failed', `Debug REPL returned non-object payload: ${String(current).slice(0, 120)}`)
}

export async function collectRuntimeSnapshot(url: string, timeoutMs: number): Promise<RuntimeSnapshot> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      maxPayload: 256 * 1024 * 1024,
    })
    let settled = false
    let nextId = 1

    const timeout = setTimeout(() => {
      cleanup()
      reject(new SnapshotClientError('repl_timeout', `Timed out waiting for debug REPL result after ${timeoutMs}ms`))
    }, timeoutMs)

    const cleanup = () => {
      if (settled)
        return
      settled = true
      clearTimeout(timeout)
      ws.removeAllListeners()
      try {
        ws.close()
      }
      catch {
        // Ignore socket cleanup races.
      }
    }

    ws.once('open', () => {
      const message: DebugMessage = {
        id: String(nextId++),
        timestamp: Date.now(),
        data: {
          type: 'request_runtime_snapshot',
        },
      }
      ws.send(JSON.stringify(message))
    })

    ws.on('message', (data) => {
      try {
        const wireMessage = JSON.parse(data.toString()) as DebugMessage<ServerEvent>
        const payload = wireMessage.data
        if (payload.type !== 'debug:runtime_snapshot')
          return

        const snapshotPayload = payload.payload as RuntimeSnapshotEvent
        const snapshot = normalizeSnapshotPayload(snapshotPayload.snapshot)
        cleanup()
        resolve(snapshot)
      }
      catch (error) {
        cleanup()
        reject(new SnapshotClientError('unexpected_message', error instanceof Error ? error.message : String(error)))
      }
    })

    ws.once('error', (error) => {
      cleanup()
      reject(new SnapshotClientError('connect_error', error.message))
    })

    ws.once('close', () => {
      if (settled)
        return
      cleanup()
      reject(new SnapshotClientError('connect_error', 'Debug websocket closed before a snapshot was returned'))
    })
  })
}
