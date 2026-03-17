import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { spawn } from 'node:child_process'

interface OvernightArgs {
  deadlineAt: string
  intervalSeconds: number
  debugPort: number
  dryRunRestart: boolean
  fullSnapshot: boolean
  statusOnly: boolean
  stopOnly: boolean
  reportPath: null | string
  summaryPath: null | string
  manifestPath: null | string
  stdoutPath: null | string
  stderrPath: null | string
}

interface OvernightManifest {
  pid: number
  launchedAt: string
  deadlineAt: string
  durationMinutes: number
  intervalSeconds: number
  debugPort: number
  dryRunRestart: boolean
  fullSnapshot: boolean
  cwd: string
  reportPath: string
  summaryPath: string
  stdoutPath: string
  stderrPath: string
  command: string[]
}

function parseNumberArg(value: null | string | undefined, fallback: number): number {
  if (!value)
    return fallback
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function getNextTenAm(now: Date): Date {
  const next = new Date(now)
  next.setHours(10, 0, 0, 0)
  if (next.getTime() <= now.getTime())
    next.setDate(next.getDate() + 1)
  return next
}

/**
 * Parse the launcher CLI once so detached overnight runs use a fully explicit
 * manifest and do not rely on hidden defaults scattered across shell scripts.
 */
export function parseArgs(argv: string[]): OvernightArgs {
  const args = new Map<string, string | true>()
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--'))
      continue

    const next = argv[index + 1]
    if (!next || next.startsWith('--')) {
      args.set(token, true)
      continue
    }

    args.set(token, next)
    index += 1
  }

  const defaultDeadline = getNextTenAm(new Date()).toISOString()
  return {
    deadlineAt: typeof args.get('--deadline-at') === 'string' ? String(args.get('--deadline-at')) : defaultDeadline,
    intervalSeconds: parseNumberArg(args.get('--interval-seconds') as string | undefined, 60),
    debugPort: parseNumberArg(args.get('--debug-port') as string | undefined, 3000),
    dryRunRestart: !args.has('--real-restart'),
    fullSnapshot: args.has('--full-snapshot'),
    statusOnly: args.has('--status'),
    stopOnly: args.has('--stop'),
    reportPath: typeof args.get('--report-path') === 'string' ? String(args.get('--report-path')) : null,
    summaryPath: typeof args.get('--summary-path') === 'string' ? String(args.get('--summary-path')) : null,
    manifestPath: typeof args.get('--manifest-path') === 'string' ? String(args.get('--manifest-path')) : null,
    stdoutPath: typeof args.get('--stdout-path') === 'string' ? String(args.get('--stdout-path')) : null,
    stderrPath: typeof args.get('--stderr-path') === 'string' ? String(args.get('--stderr-path')) : null,
  }
}

function resolveOutputPath(baseDir: string, input: null | string, fallback: string): string {
  if (!input)
    return join(baseDir, fallback)
  return resolve(baseDir, input)
}

function createManifestPaths(args: OvernightArgs): {
  runlogDir: string
  reportPath: string
  summaryPath: string
  manifestPath: string
  stdoutPath: string
  stderrPath: string
} {
  const workspaceDir = process.cwd()
  const runlogDir = join(workspaceDir, '.runlogs')
  mkdirSync(runlogDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/:/g, '-')
  const reportPath = resolveOutputPath(runlogDir, args.reportPath, `overnight-monitor-${stamp}.jsonl`)
  const summaryPath = resolveOutputPath(runlogDir, args.summaryPath, `overnight-monitor-${stamp}.summary.json`)
  const manifestPath = resolveOutputPath(runlogDir, args.manifestPath, 'overnight-monitor.manifest.json')
  const stdoutPath = resolveOutputPath(runlogDir, args.stdoutPath, `overnight-launcher-${stamp}.stdout.log`)
  const stderrPath = resolveOutputPath(runlogDir, args.stderrPath, `overnight-launcher-${stamp}.stderr.log`)
  return { runlogDir, reportPath, summaryPath, manifestPath, stdoutPath, stderrPath }
}

/**
 * Keep PID liveness checking local to the launcher so status and stop commands
 * can work without shelling out to platform-specific process inspection.
 */
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0)
    return false

  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

function readManifest(manifestPath: string): OvernightManifest | null {
  if (!existsSync(manifestPath))
    return null

  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8')) as OvernightManifest
  }
  catch {
    return null
  }
}

function writeManifest(manifestPath: string, manifest: OvernightManifest): void {
  mkdirSync(dirname(manifestPath), { recursive: true })
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

function removeManifest(manifestPath: string): void {
  if (existsSync(manifestPath))
    rmSync(manifestPath, { force: true })
}

function buildMonitorCommand(args: OvernightArgs, durationMinutes: number, reportPath: string, summaryPath: string): string[] {
  const command = ['monitor:runtime', '--', '--duration-minutes', String(durationMinutes), '--interval-seconds', String(args.intervalSeconds), '--debug-port', String(args.debugPort), '--report-path', reportPath, '--summary-path', summaryPath]
  if (!args.dryRunRestart)
    command.push('--real-restart')
  if (args.fullSnapshot)
    command.push('--full-snapshot')
  return command
}

function quoteForCmd(value: string): string {
  if (value.length === 0)
    return '""'
  if (!/[\s"]/u.test(value))
    return value
  return `"${value.replace(/"/g, '""')}"`
}

function renderStatus(manifest: OvernightManifest | null): string {
  if (!manifest)
    return JSON.stringify({ status: 'missing_manifest' })

  return JSON.stringify({
    status: isPidAlive(manifest.pid) ? 'running' : 'not_running',
    pid: manifest.pid,
    launchedAt: manifest.launchedAt,
    deadlineAt: manifest.deadlineAt,
    reportPath: manifest.reportPath,
    summaryPath: manifest.summaryPath,
    stdoutPath: manifest.stdoutPath,
    stderrPath: manifest.stderrPath,
    dryRunRestart: manifest.dryRunRestart,
    fullSnapshot: manifest.fullSnapshot,
  })
}

function stopRun(manifestPath: string, manifest: OvernightManifest | null): string {
  if (!manifest)
    return JSON.stringify({ status: 'missing_manifest' })

  const wasRunning = isPidAlive(manifest.pid)
  if (wasRunning) {
    try {
      process.kill(manifest.pid)
    }
    catch {
      return JSON.stringify({ status: 'stop_failed', pid: manifest.pid })
    }
  }

  removeManifest(manifestPath)
  return JSON.stringify({ status: wasRunning ? 'stopped' : 'not_running', pid: manifest.pid })
}

/**
 * Launch the existing runtime monitor as a detached child process and persist a
 * manifest so the user can inspect or stop the unattended run later.
 */
function launchOvernight(args: OvernightArgs): OvernightManifest {
  const deadline = new Date(args.deadlineAt)
  if (Number.isNaN(deadline.getTime()))
    throw new Error(`Invalid deadline: ${args.deadlineAt}`)

  const now = new Date()
  const remainingMs = deadline.getTime() - now.getTime()
  if (remainingMs <= 0)
    throw new Error(`Deadline ${args.deadlineAt} is not in the future.`)

  const durationMinutes = Math.ceil(remainingMs / 60_000)
  const paths = createManifestPaths(args)
  const existing = readManifest(paths.manifestPath)
  if (existing && isPidAlive(existing.pid))
    throw new Error(`An overnight monitor is already running (pid=${existing.pid}). Use --status or --stop first.`)

  const command = buildMonitorCommand(args, durationMinutes, paths.reportPath, paths.summaryPath)
  const stdoutFd = openSync(paths.stdoutPath, 'a')
  const stderrFd = openSync(paths.stderrPath, 'a')
  const child = process.platform === 'win32'
    ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', `pnpm ${command.map(quoteForCmd).join(' ')}`], {
        cwd: process.cwd(),
        detached: true,
        stdio: ['ignore', stdoutFd, stderrFd],
        windowsHide: true,
      })
    : spawn('pnpm', command, {
        cwd: process.cwd(),
        detached: true,
        stdio: ['ignore', stdoutFd, stderrFd],
      })
  child.unref()

  const manifest: OvernightManifest = {
    pid: child.pid ?? -1,
    launchedAt: now.toISOString(),
    deadlineAt: deadline.toISOString(),
    durationMinutes,
    intervalSeconds: args.intervalSeconds,
    debugPort: args.debugPort,
    dryRunRestart: args.dryRunRestart,
    fullSnapshot: args.fullSnapshot,
    cwd: process.cwd(),
    reportPath: paths.reportPath,
    summaryPath: paths.summaryPath,
    stdoutPath: paths.stdoutPath,
    stderrPath: paths.stderrPath,
    command: process.platform === 'win32'
      ? [process.env.ComSpec ?? 'cmd.exe', '/d', '/c', `pnpm ${command.map(quoteForCmd).join(' ')}`]
      : ['pnpm', ...command],
  }
  writeManifest(paths.manifestPath, manifest)
  return manifest
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const manifestPath = resolveOutputPath(join(process.cwd(), '.runlogs'), args.manifestPath, 'overnight-monitor.manifest.json')
  const manifest = readManifest(manifestPath)

  if (args.statusOnly) {
    process.stdout.write(`${renderStatus(manifest)}\n`)
    return
  }

  if (args.stopOnly) {
    process.stdout.write(`${stopRun(manifestPath, manifest)}\n`)
    return
  }

  const launched = launchOvernight(args)
  process.stdout.write(`${JSON.stringify({
    status: 'started',
    pid: launched.pid,
    launchedAt: launched.launchedAt,
    deadlineAt: launched.deadlineAt,
    durationMinutes: launched.durationMinutes,
    reportPath: launched.reportPath,
    summaryPath: launched.summaryPath,
    manifestPath,
    stdoutPath: launched.stdoutPath,
    stderrPath: launched.stderrPath,
    dryRunRestart: launched.dryRunRestart,
    fullSnapshot: launched.fullSnapshot,
  })}\n`)
}

const isDirectRun = process.argv[1] != null && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectRun) {
  try {
    main()
  }
  catch (error) {
    const reason = error instanceof Error ? error.stack ?? error.message : String(error)
    process.stderr.write(`${reason}\n`)
    process.exit(1)
  }
}
