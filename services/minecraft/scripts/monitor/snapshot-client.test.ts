import { describe, expect, it } from 'vitest'

import { SnapshotClientError, normalizeSnapshotPayload } from './snapshot-client'

describe('snapshot client', () => {
  it('normalizes wrapped JSON strings into object snapshots', () => {
    const snapshot = normalizeSnapshotPayload('\'{"watchdog":{"status":"healthy"}}\'')
    expect(snapshot.watchdog?.status).toBe('healthy')
  })

  it('accepts already-structured object payloads', () => {
    const snapshot = normalizeSnapshotPayload({
      self: {
        connected: true,
      },
    })
    expect(snapshot.self?.connected).toBe(true)
  })

  it('throws on empty debug payloads', () => {
    expect(() => normalizeSnapshotPayload('   ')).toThrow(SnapshotClientError)
  })
})
