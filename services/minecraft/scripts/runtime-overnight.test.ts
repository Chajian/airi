import { describe, expect, it } from 'vitest'

import { getNextTenAm, parseArgs } from './runtime-overnight'

describe('runtime-overnight', () => {
  it('defaults the deadline to the next local 10am window', () => {
    const next = getNextTenAm(new Date('2026-03-10T23:22:44+08:00'))
    expect(next.toISOString()).toBe('2026-03-11T02:00:00.000Z')
  })

  it('parses launcher flags without losing dry-run defaults', () => {
    const parsed = parseArgs([
      '--deadline-at',
      '2026-03-11T10:00:00+08:00',
      '--interval-seconds',
      '45',
      '--debug-port',
      '3001',
      '--full-snapshot',
      '--report-path',
      '.runlogs/overnight.jsonl',
    ])

    expect(parsed.deadlineAt).toBe('2026-03-11T10:00:00+08:00')
    expect(parsed.intervalSeconds).toBe(45)
    expect(parsed.debugPort).toBe(3001)
    expect(parsed.dryRunRestart).toBe(true)
    expect(parsed.fullSnapshot).toBe(true)
    expect(parsed.reportPath).toBe('.runlogs/overnight.jsonl')
  })
})
