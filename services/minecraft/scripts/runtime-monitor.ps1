param(
  [int]$DurationMinutes = 60,
  [int]$IntervalSeconds = 60,
  [int]$StuckThreshold = 3
)

$ErrorActionPreference = 'Stop'

$workspace = 'D:\workspace\project\airi'
$runlogDir = Join-Path $workspace 'services\minecraft\.runlogs'
New-Item -ItemType Directory -Force -Path $runlogDir | Out-Null

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$reportPath = Join-Path $runlogDir "runtime-monitor-$stamp.jsonl"

function Get-BotPortOwner {
  $listener = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    return [int]$listener.OwningProcess
  }

  return $null
}

function Stop-BotProcessTree {
  param(
    [int]$ProcessId
  )

  if ($ProcessId) {
    taskkill /PID $ProcessId /T /F | Out-Null
  }
}

function Start-BotProcess {
  $stdout = Join-Path $runlogDir "monitor-bot-$((Get-Date).ToString('yyyyMMdd-HHmmss')).stdout.log"
  $stderr = Join-Path $runlogDir "monitor-bot-$((Get-Date).ToString('yyyyMMdd-HHmmss')).stderr.log"
  $proc = Start-Process `
    -FilePath 'C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe' `
    -ArgumentList '-NoLogo', '-Command', 'cd D:\workspace\project\airi; pnpm -F @proj-airi/minecraft-bot dev' `
    -RedirectStandardOutput $stdout `
    -RedirectStandardError $stderr `
    -PassThru

  Start-Sleep -Seconds 8

  return @{
    pid = $proc.Id
    stdout = $stdout
    stderr = $stderr
  }
}

function Invoke-DebugSnapshot {
  $script = @'
const ws = new WebSocket('ws://127.0.0.1:3000')
let nextId = 1
function send(data) {
  ws.send(JSON.stringify({ id: String(nextId++), data, timestamp: Date.now() }))
}
const code = `JSON.stringify({
  now,
  self: query.self(),
  base,
  survival,
  watchdog,
  safety,
  optimizer: {
    telemetry: optimizer?.telemetry,
    failures: optimizer?.failures,
    nextTask: optimizer?.nextTask,
    summary: optimizer?.summary,
    templates: optimizer?.templates,
  },
  actionQueue,
  mission,
})`
const timeout = setTimeout(() => {
  console.error('timeout waiting for debug repl result')
  process.exit(2)
}, 15000)
ws.addEventListener('open', () => {
  send({ type: 'execute_repl', payload: { code } })
})
ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data.toString())
  const payload = message.data
  if (payload.type !== 'debug:repl_result')
    return

  if (payload.payload?.error) {
    console.error(payload.payload.error)
    process.exit(3)
  }

  let result = payload.payload?.returnValue ?? ''
  if (typeof result === 'string') {
    const singleQuote = String.fromCharCode(39)
    const doubleQuote = '"'
    result = result.trim()
    if (
      result.length >= 2
      && (
        (result.startsWith(singleQuote) && result.endsWith(singleQuote))
        || (result.startsWith(doubleQuote) && result.endsWith(doubleQuote))
      )
    ) {
      result = result.slice(1, -1)
    }
    try {
      result = JSON.parse(result)
    }
    catch { }
  }

  if (typeof result === 'string') {
    console.log(result)
  }
  else {
    console.log(JSON.stringify(result))
  }
  clearTimeout(timeout)
  ws.close()
  setTimeout(() => process.exit(0), 50)
})
ws.addEventListener('error', (error) => {
  clearTimeout(timeout)
  console.error(error.message || String(error))
  process.exit(1)
})
'@

  $json = ($script | node - | Out-String).Trim()
  if (-not $json) {
    throw 'Empty debug snapshot'
  }

  $jsonLines = @(([string]$json) -split "\r?\n") | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) }
  if ($jsonLines.Count -gt 0) {
    $json = ([string]$jsonLines[-1]).Trim()
  }

  return $json | ConvertFrom-Json
}

function Get-DebugSnapshotWithRetry {
  param(
    [int]$MaxAttempts = 3,
    [int]$RetryDelaySeconds = 2
  )

  $lastError = $null

  for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
    try {
      return Invoke-DebugSnapshot
    }
    catch {
      $lastError = $_.Exception.Message
      if ($attempt -lt $MaxAttempts) {
        Start-Sleep -Seconds $RetryDelaySeconds
      }
    }
  }

  throw $lastError
}

function Write-ReportLine {
  param(
    [hashtable]$Entry
  )

  ($Entry | ConvertTo-Json -Depth 100 -Compress) | Add-Content -Path $reportPath -Encoding UTF8
}

$restartCount = 0
$consecutiveStuck = 0
$sampleCount = [Math]::Max(1, [int][Math]::Ceiling(($DurationMinutes * 60) / $IntervalSeconds))
$lastRecovery = $null

for ($sampleIndex = 1; $sampleIndex -le $sampleCount; $sampleIndex++) {
  $sampleTime = Get-Date
  $ownerPid = Get-BotPortOwner
  $snapshot = $null
  $sampleError = $null

  try {
    if (-not $ownerPid) {
      throw 'Debug server is not listening on port 3000'
    }

    $snapshot = Get-DebugSnapshotWithRetry
  }
  catch {
    $sampleError = $_.Exception.Message
  }

  if ($sampleError) {
    if ($ownerPid) {
      Stop-BotProcessTree -ProcessId $ownerPid
    }

    $restart = Start-BotProcess
    $restartCount += 1
    $lastRecovery = @{
      at = $sampleTime.ToString('o')
      reason = $sampleError
      action = 'restart_after_snapshot_failure'
      pid = $restart.pid
    }

    Write-ReportLine @{
      sampledAt = $sampleTime.ToString('o')
      sampleIndex = $sampleIndex
      status = 'recovered'
      reason = $sampleError
      recovery = $lastRecovery
    }

    $consecutiveStuck = 0
  }
  else {
    $queueCounts = $snapshot.actionQueue.counts
    $isStuck = $snapshot.watchdog.status -eq 'stuck' -and ($queueCounts.total -eq 0)

    if ($isStuck) {
      $consecutiveStuck += 1
    }
    else {
      $consecutiveStuck = 0
    }

    $entry = @{
      sampledAt = $sampleTime.ToString('o')
      sampleIndex = $sampleIndex
      status = if ($isStuck) { 'stuck' } else { 'ok' }
      stuckConsecutive = $consecutiveStuck
      mode = $snapshot.survival.mode
      missionStage = $snapshot.mission.stage
      missionStep = $snapshot.mission.nextStepId
      missionTemplate = $snapshot.mission.templatePatternId
      survivalTemplates = $snapshot.survival.suggestedTemplates
      watchdog = $snapshot.watchdog
      actionQueue = $snapshot.actionQueue
      base = $snapshot.base
      self = $snapshot.self
      optimizer = $snapshot.optimizer
      recovery = $lastRecovery
    }

    Write-ReportLine $entry

    if ($consecutiveStuck -ge $StuckThreshold) {
      $pidToRestart = Get-BotPortOwner
      if ($pidToRestart) {
        Stop-BotProcessTree -ProcessId $pidToRestart
      }

      $restart = Start-BotProcess
      $restartCount += 1
      $lastRecovery = @{
        at = (Get-Date).ToString('o')
        reason = "watchdog stuck for $consecutiveStuck consecutive samples"
        action = 'restart_after_stuck_threshold'
        pid = $restart.pid
      }

      Write-ReportLine @{
        sampledAt = (Get-Date).ToString('o')
        sampleIndex = $sampleIndex
        status = 'recovered'
        reason = $lastRecovery.reason
        recovery = $lastRecovery
      }

      $consecutiveStuck = 0
    }
  }

  if ($sampleIndex -lt $sampleCount) {
    Start-Sleep -Seconds $IntervalSeconds
  }
}

[pscustomobject]@{
  reportPath = $reportPath
  restartCount = $restartCount
  samples = $sampleCount
  lastRecovery = $lastRecovery
} | ConvertTo-Json -Depth 20
