import type { InstanceOwner, ManagedBotState, MonitorConfig } from './types'

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import process from 'node:process'

const execFileAsync = promisify(execFile)
const POWER_SHELL_PATH = 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

function ensureParentDir(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
}

function escapePowerShellLiteral(value: string): string {
  return value.replace(/'/g, '\'\'')
}

async function runPowerShell(command: string): Promise<string> {
  const { stdout } = await execFileAsync(POWER_SHELL_PATH, ['-NoLogo', '-Command', command], {
    windowsHide: true,
  })
  return stdout.trim()
}

async function getParentProcessId(pid: number): Promise<null | number> {
  try {
    const stdout = await runPowerShell(`$proc = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue; if ($proc) { [Console]::Out.Write($proc.ParentProcessId) }`)
    if (!stdout)
      return null

    const parsed = Number.parseInt(stdout, 10)
    return Number.isFinite(parsed) ? parsed : null
  }
  catch {
    return null
  }
}

async function isDescendantProcess(candidatePid: number, ancestorPid: number): Promise<boolean> {
  let currentPid: null | number = candidatePid
  while (currentPid && currentPid > 0) {
    if (currentPid === ancestorPid)
      return true
    currentPid = await getParentProcessId(currentPid)
  }

  return false
}

export function isProcessAlive(pid: null | number): boolean {
  if (!pid)
    return false

  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

export async function getPortOwner(port: number): Promise<null | number> {
  try {
    const stdout = await runPowerShell(`$listener = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($listener) { [Console]::Out.Write($listener.OwningProcess) }`)
    if (!stdout)
      return null

    const parsed = Number.parseInt(stdout, 10)
    return Number.isFinite(parsed) ? parsed : null
  }
  catch {
    return null
  }
}

export function readManagedState(stateFilePath: string): null | ManagedBotState {
  if (!existsSync(stateFilePath))
    return null

  try {
    return JSON.parse(readFileSync(stateFilePath, 'utf8')) as ManagedBotState
  }
  catch {
    return null
  }
}

export function writeManagedState(stateFilePath: string, state: ManagedBotState): void {
  ensureParentDir(stateFilePath)
  writeFileSync(stateFilePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

export function clearManagedState(stateFilePath: string): void {
  if (existsSync(stateFilePath))
    unlinkSync(stateFilePath)
}

export async function classifyInstanceOwnership(params: {
  managedState: null | ManagedBotState
  managedPidAlive: boolean
  portOwnerPid: null | number
  isDescendantProcess: (candidatePid: number, ancestorPid: number) => Promise<boolean>
}): Promise<{
  clearManagedState: boolean
  instanceOwner: InstanceOwner
  managedState: null | ManagedBotState
  portOwnerPid: null | number
}> {
  const {
    managedState,
    managedPidAlive,
    portOwnerPid,
    isDescendantProcess,
  } = params

  if (managedState && !managedPidAlive && portOwnerPid !== managedState.pid) {
    return {
      clearManagedState: true,
      instanceOwner: portOwnerPid ? 'external' : 'none',
      managedState: null,
      portOwnerPid,
    }
  }

  if (managedState && managedPidAlive) {
    const matchesManagedTree = portOwnerPid === null
      || portOwnerPid === managedState.pid
      || await isDescendantProcess(portOwnerPid, managedState.pid)

    if (matchesManagedTree) {
      return {
        clearManagedState: false,
        instanceOwner: 'managed',
        managedState,
        portOwnerPid,
      }
    }
  }

  if (portOwnerPid) {
    return {
      clearManagedState: false,
      instanceOwner: 'external',
      managedState,
      portOwnerPid,
    }
  }

  return {
    clearManagedState: false,
    instanceOwner: 'none',
    managedState,
    portOwnerPid: null,
  }
}

export async function resolveInstanceOwnership(debugPort: number, stateFilePath: string): Promise<{
  instanceOwner: InstanceOwner
  portOwnerPid: null | number
  managedState: null | ManagedBotState
}> {
  const portOwnerPid = await getPortOwner(debugPort)
  const managedState = readManagedState(stateFilePath)
  const ownership = await classifyInstanceOwnership({
    managedState,
    managedPidAlive: isProcessAlive(managedState?.pid ?? null),
    portOwnerPid,
    isDescendantProcess,
  })

  if (ownership.clearManagedState)
    clearManagedState(stateFilePath)

  return {
    instanceOwner: ownership.instanceOwner,
    portOwnerPid: ownership.portOwnerPid,
    managedState: ownership.managedState,
  }
}

export async function stopManagedBot(pid: number): Promise<void> {
  if (!isProcessAlive(pid))
    return

  await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
    windowsHide: true,
  })
}

async function waitForManagedPid(pidFilePath: string, timeoutMs: number): Promise<null | number> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (existsSync(pidFilePath)) {
      const raw = readFileSync(pidFilePath, 'utf8').trim()
      const parsed = Number.parseInt(raw, 10)
      if (Number.isFinite(parsed) && parsed > 0) {
        unlinkSync(pidFilePath)
        return parsed
      }
    }

    await new Promise(resolve => setTimeout(resolve, 250))
  }

  return null
}

// This bootstrap path gives the Node monitor a single source of truth for the
// bot process it is allowed to restart later.
export async function startManagedBot(config: MonitorConfig): Promise<ManagedBotState> {
  const stamp = new Date().toISOString().replace(/:/g, '-')
  const stdoutPath = join(config.runlogDir, `runtime-monitor-bot-${stamp}.stdout.log`)
  const stderrPath = join(config.runlogDir, `runtime-monitor-bot-${stamp}.stderr.log`)
  const pidPath = join(config.runlogDir, `runtime-monitor-bot-${stamp}.pid`)

  ensureParentDir(stdoutPath)
  const startCommand = [
    `$pnpm = (Get-Command pnpm.cmd).Source`,
    `$proc = Start-Process -FilePath $pnpm -ArgumentList 'dev' -WorkingDirectory '${escapePowerShellLiteral(config.workspaceDir)}' -RedirectStandardOutput '${escapePowerShellLiteral(stdoutPath)}' -RedirectStandardError '${escapePowerShellLiteral(stderrPath)}' -PassThru`,
    `Set-Content -LiteralPath '${escapePowerShellLiteral(pidPath)}' -Value $proc.Id`,
  ].join('; ')
  await new Promise<void>((resolve, reject) => {
    const launcher = execFile(
      POWER_SHELL_PATH,
      ['-NoLogo', '-Command', startCommand],
      {
        cwd: config.workspaceDir,
        windowsHide: true,
      },
      (error) => {
        if (error && !existsSync(pidPath))
          reject(error)
      },
    )

    launcher.once('error', reject)
    launcher.once('spawn', () => {
      launcher.unref()
      resolve()
    })
  })

  const managedPid = await waitForManagedPid(pidPath, 5_000)
  if (!managedPid) {
    throw new Error('Managed bot launcher did not report a PID within 5000ms')
  }

  const state: ManagedBotState = {
    pid: managedPid,
    debugPort: config.debugPort,
    startedAt: new Date().toISOString(),
    stdoutPath,
    stderrPath,
    command: config.botCommand,
    managedBy: 'runtime-monitor',
  }
  writeManagedState(config.stateFilePath, state)
  return state
}

export async function restartManagedBot(config: MonitorConfig, managedState: null | ManagedBotState): Promise<ManagedBotState> {
  if (managedState?.pid)
    await stopManagedBot(managedState.pid)

  clearManagedState(config.stateFilePath)
  return startManagedBot(config)
}
