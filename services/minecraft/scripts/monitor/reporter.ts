import type { MonitorRecord, RuntimeMonitorSummary } from './types'

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export class JsonlReporter {
  constructor(private readonly reportPath: string) {
    mkdirSync(dirname(reportPath), { recursive: true })
  }

  public append(record: MonitorRecord): void {
    appendFileSync(this.reportPath, `${JSON.stringify(record)}\n`, 'utf8')
  }
}

export class SummaryReporter {
  constructor(private readonly summaryPath: string) {
    mkdirSync(dirname(summaryPath), { recursive: true })
  }

  public write(summary: RuntimeMonitorSummary): void {
    writeFileSync(this.summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  }
}

export function createEmptySummary(reportPath: string, summaryPath: string, stateFilePath: string): RuntimeMonitorSummary {
  return {
    startedAt: new Date().toISOString(),
    finishedAt: null,
    lastSampledAt: null,
    completed: false,
    interrupted: false,
    failureReason: null,
    reportPath,
    summaryPath,
    stateFilePath,
    samples: 0,
    statusCounts: {
      healthy: 0,
      monitor_error: 0,
      bot_unreachable: 0,
      stuck: 0,
      recovered: 0,
    },
    recoveryCount: 0,
  }
}
