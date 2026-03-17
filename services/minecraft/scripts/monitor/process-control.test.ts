import type { ManagedBotState } from './types'

import { describe, expect, it, vi } from 'vitest'

import { classifyInstanceOwnership } from './process-control'

const managedState: ManagedBotState = {
  pid: 4100,
  debugPort: 3000,
  startedAt: '2026-03-10T13:34:12.455Z',
  stdoutPath: 'D:/workspace/project/airi/services/minecraft/.runlogs/managed.stdout.log',
  stderrPath: 'D:/workspace/project/airi/services/minecraft/.runlogs/managed.stderr.log',
  command: 'pnpm dev',
  managedBy: 'runtime-monitor',
}

describe('process control ownership classification', () => {
  it('keeps descendant debug processes under managed ownership', async () => {
    const isDescendantProcess = vi.fn(async () => true)

    const ownership = await classifyInstanceOwnership({
      managedState,
      managedPidAlive: true,
      portOwnerPid: 4200,
      isDescendantProcess,
    })

    expect(ownership).toMatchObject({
      clearManagedState: false,
      instanceOwner: 'managed',
      managedState,
      portOwnerPid: 4200,
    })
    expect(isDescendantProcess).toHaveBeenCalledWith(4200, 4100)
  })

  it('keeps stale managed ownership when the managed process is gone and no external listener exists', async () => {
    const ownership = await classifyInstanceOwnership({
      managedState,
      managedPidAlive: false,
      portOwnerPid: null,
      isDescendantProcess: vi.fn(async () => false),
    })

    expect(ownership).toMatchObject({
      clearManagedState: true,
      instanceOwner: 'managed',
      managedState,
      portOwnerPid: null,
    })
  })

  it('treats unrelated listeners as external instances', async () => {
    const isDescendantProcess = vi.fn(async () => false)

    const ownership = await classifyInstanceOwnership({
      managedState,
      managedPidAlive: true,
      portOwnerPid: 9900,
      isDescendantProcess,
    })

    expect(ownership).toMatchObject({
      clearManagedState: false,
      instanceOwner: 'external',
      managedState,
      portOwnerPid: 9900,
    })
    expect(isDescendantProcess).toHaveBeenCalledWith(9900, 4100)
  })
})
