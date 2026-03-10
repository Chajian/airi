import { describe, expect, it } from 'vitest'

import { parseCliArgs, summarizeRuntimeSnapshot } from './runtime-monitor'

describe('runtime monitor CLI and reporting', () => {
  it('parses long-run report flags', () => {
    const parsed = parseCliArgs([
      '--duration-minutes', '180',
      '--interval-seconds', '30',
      '--report-path', '.runlogs/custom-report.jsonl',
      '--summary-path', '.runlogs/custom-summary.json',
      '--full-snapshot',
      '--real-restart',
    ])

    expect(parsed).toMatchObject({
      durationMinutes: 180,
      intervalSeconds: 30,
      reportPath: '.runlogs/custom-report.jsonl',
      summaryPath: '.runlogs/custom-summary.json',
      fullSnapshot: true,
      dryRunRestart: false,
    })
  })

  it('summarizes bulky snapshots by trimming action history and inventory noise', () => {
    const summary = summarizeRuntimeSnapshot({
      now: 1773149658214,
      self: {
        connected: true,
        heldItem: 'stone_pickaxe',
      },
      actionQueue: {
        executing: {
          id: 99,
          tool: 'goToCoordinate',
          state: 'executing',
        },
        counts: {
          total: 1,
          executing: 1,
          pending: 0,
        },
        recent: [
          { id: 1, tool: 'a', state: 'succeeded', finishedAt: 1, result: { verbose: true } },
          { id: 2, tool: 'b', state: 'succeeded', finishedAt: 2, error: 'ignore' },
          { id: 3, tool: 'c', state: 'succeeded', finishedAt: 3 },
          { id: 4, tool: 'd', state: 'cancelled', finishedAt: 4 },
        ],
      },
      mission: {
        stage: 'smelt_iron',
        nextStepId: 'collect_cobblestone',
        templatePatternId: 'resource.collect_cobblestone_local_scan',
        inventory: {
          cobblestone: 4,
          rawIron: 3,
          noise: 999,
        },
      },
      optimizer: {
        failures: [
          { id: 1 },
          { id: 2 },
          { id: 3 },
          { id: 4 },
        ],
        templates: [
          { patternId: 'a' },
          { patternId: 'b' },
          { patternId: 'c' },
          { patternId: 'd' },
        ],
      },
    } as any)

    expect(summary.actionQueue?.recent).toEqual([
      { id: 2, tool: 'b', state: 'succeeded', finishedAt: 2 },
      { id: 3, tool: 'c', state: 'succeeded', finishedAt: 3 },
      { id: 4, tool: 'd', state: 'cancelled', finishedAt: 4 },
    ])
    expect(summary.mission?.inventory).toEqual({
      logs: 0,
      planks: 0,
      cobblestone: 4,
      furnaces: 0,
      rawIron: 3,
      ironIngots: 0,
      coal: 0,
    })
    expect(summary.optimizer?.failures).toEqual([{ id: 2 }, { id: 3 }, { id: 4 }])
    expect(summary.optimizer?.templates).toEqual([{ patternId: 'b' }, { patternId: 'c' }, { patternId: 'd' }])
  })
})
