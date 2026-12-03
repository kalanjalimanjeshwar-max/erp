<#
.SYNOPSIS
  Strictly READ-ONLY diagnostic report for the CoreERP eSSL X2008 Biometric LAN Bridge.
.DESCRIPTION
  Inspects Scheduled Task state, PID lockfile, live /health & /status responses, redacted
  bridge.config.json summary, read-only data\checkpoints.json summary, TCP 4370 reachability,
  and recent redacted log tails.
  NEVER modifies any file, NEVER mutates checkpoints, NEVER restarts services, and NEVER outputs secrets.
#>
param(
  [string]$TaskName = "CoreERPBiometricBridge",
  [int]$LogTailLines = 25
)

$ErrorActionPreference = "Continue"

$BridgeRoot = (Resolve-Path (Split-Path -Parent $PSScriptRoot)).Path
$ConfigPath = Join-Path $BridgeRoot "bridge.config.json"
$CheckpointPath = Join-Path $BridgeRoot "data\checkpoints.json"
$LockPath = Join-Path $BridgeRoot "data\bridge.lock.json"
$BridgeLogPath = Join-Path $BridgeRoot "logs\bridge.log"
$SupervisorLogPath = Join-Path $BridgeRoot "logs\supervisor.log"

function Redact-Line([string]$Line) {
  if ([string]::IsNullOrEmpty($Line)) { return $Line }
  $r = $Line -replace 'bio_live_[A-Za-z0-9_-]+', 'bio_live_[REDACTED]'
  $r = $r -replace '(?i)(apiKey|x-device-api-key|authorization|password|commKey)\s*[:=]\s*"?[^\s",}]+"?', '$1=[REDACTED]'
  return $r
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host " CoreERP Biometric Bridge — READ-ONLY DIAGNOSTICS" -ForegroundColor Cyan
Write-Host " Timestamp : $((Get-Date).ToString('o'))" -ForegroundColor Cyan
Write-Host " Root      : $BridgeRoot" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan

# 1. Scheduled Task state
Write-Host "`n[1] Windows Scheduled Task ($TaskName)" -ForegroundColor Yellow
try {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
  $taskInfo = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
  Write-Host "  State           : $($task.State)"
  Write-Host "  UserId          : $($task.Principal.UserId) (LogonType=$($task.Principal.LogonType))"
  if ($taskInfo) {
    Write-Host "  LastRunTime     : $($taskInfo.LastRunTime)"
    Write-Host "  LastTaskResult  : $($taskInfo.LastTaskResult)"
  }
} catch {
  Write-Host "  Task '$TaskName' is not registered (or requires permission to query)." -ForegroundColor Red
}

# 2. PID Lockfile
Write-Host "`n[2] Bridge PID Lockfile" -ForegroundColor Yellow
if (Test-Path $LockPath) {
  try {
    $lockData = Get-Content -Path $LockPath -Raw | ConvertFrom-Json
    $proc = Get-Process -Id $lockData.pid -ErrorAction SilentlyContinue
    Write-Host "  Lock PID        : $($lockData.pid) (Alive=$([bool]$proc))"
    Write-Host "  Acquired At     : $($lockData.acquiredAt)"
  } catch {
    Write-Host "  Unable to parse $LockPath" -ForegroundColor Red
  }
} else {
  Write-Host "  No active lockfile found at $LockPath"
}

# 3. Redacted Configuration Summary
Write-Host "`n[3] Configuration Summary (Redacted)" -ForegroundColor Yellow
$healthHost = "127.0.0.1"
$healthPort = 4379
$terminals = @()
if (Test-Path $ConfigPath) {
  try {
    $cfg = Get-Content -Path $ConfigPath -Raw | ConvertFrom-Json
    if ($cfg.healthHost) { $healthHost = [string]$cfg.healthHost }
    if ($cfg.healthPort) { $healthPort = [int]$cfg.healthPort }
    $terminals = @($cfg.terminals)
    $configuredMode = if ($cfg.syncMode) { $cfg.syncMode } else { "<unset — defaults to USER_SYNC_ONLY>" }
    Write-Host "  CoreERP Base URL: $($cfg.coreErpBaseUrl)"
    Write-Host "  Config syncMode : $configuredMode"
    Write-Host "  Env SYNC_MODE   : $(if ($env:BRIDGE_SYNC_MODE) { $env:BRIDGE_SYNC_MODE } else { '<not set in current shell>' })"
    Write-Host "  Health Endpoint : http://${healthHost}:${healthPort}"
    Write-Host "  Terminals       : $($terminals.Count)"
    foreach ($t in $terminals) {
      Write-Host "    - id=$($t.id) serial=$($t.serialNumber) target=$($t.ipAddress):$($t.port) tz=$($t.deviceTimezone) enabled=$(if ($null -eq $t.enabled) { $true } else { $t.enabled }) dpapi=$($t.dpapiCredentialName)"
    }
  } catch {
    Write-Host "  Failed to parse bridge.config.json: $($_.Exception.Message)" -ForegroundColor Red
  }
} else {
  Write-Host "  bridge.config.json not found at $ConfigPath" -ForegroundColor Red
}

# 4. Live /health & /status Probes
Write-Host "`n[4] Live Bridge /health & /status" -ForegroundColor Yellow
try {
  $healthResp = Invoke-WebRequest -Uri "http://${healthHost}:${healthPort}/health" -TimeoutSec 4 -UseBasicParsing
  Write-Host "  GET /health HTTP: $($healthResp.StatusCode)"
  Write-Host "  Body            : $($healthResp.Content)"
} catch {
  if ($_.Exception.Response) {
    $code = [int]$_.Exception.Response.StatusCode
    $reader = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream())
    $body = $reader.ReadToEnd()
    Write-Host "  GET /health HTTP: $code (Non-Healthy)" -ForegroundColor Red
    Write-Host "  Body            : $body"
  } else {
    Write-Host "  GET /health unreachable: $($_.Exception.Message)" -ForegroundColor Red
  }
}

try {
  $statusData = Invoke-RestMethod -Uri "http://${healthHost}:${healthPort}/status" -TimeoutSec 4
  Write-Host "  Running         : $($statusData.running) | PID=$($statusData.pid) | Uptime=$($statusData.uptimeSeconds)s"
  Write-Host "  Runtime syncMode: $($statusData.syncMode) | Aggregate HealthState=$($statusData.healthState)"
  foreach ($t in $statusData.terminals) {
    Write-Host "  Terminal [$($t.id)] ($($t.serialNumber)):"
    Write-Host "    healthState       : $($t.healthState)"
    Write-Host "    bridgeConnected   : $($t.bridgeConnected) | deviceReachable=$($t.deviceReachable) | authError=$($t.authError)"
    Write-Host "    punchPolling      : $($t.punchPollingEnabled) | blocked=$($t.punchSyncBlocked) | reason=$($t.punchSyncBlockReason)"
    Write-Host "    effectiveCutoff   : $($t.effectiveCutoffIso)"
    Write-Host "    lastSyncedPunch   : $($t.lastSyncedPunchTimeIso) | latestPulled=$($t.latestPulledPunchTimeIso)"
    Write-Host "    counts (last run) : pulled=$($t.lastPulledRecordCount) eligible=$($t.lastProcessedPunchCount) uploaded=$($t.lastUploadedPunchCount) dup=$($t.lastDuplicatePunchCount) histFiltered=$($t.lastFilteredHistoricalCount) skippedWatermark=$($t.lastSkippedBeforeWatermarkCount) queue=$($t.pendingQueueSize)"
    Write-Host "    lastSyncAt        : $($t.lastSuccessfulSyncAt) | lastHeartbeatAt=$($t.lastSuccessfulHeartbeatAt) | lastDeviceContact=$($t.lastDeviceContactAt)"
    if ($t.lastError) {
      Write-Host "    lastError         : $(Redact-Line $t.lastError)" -ForegroundColor Red
    }
  }
} catch {
  Write-Host "  GET /status unreachable: $($_.Exception.Message)" -ForegroundColor Red
}

# 5. Read-Only Checkpoint Summary
Write-Host "`n[5] Checkpoint Store Summary (Read-Only)" -ForegroundColor Yellow
if (Test-Path $CheckpointPath) {
  try {
    $cp = Get-Content -Path $CheckpointPath -Raw | ConvertFrom-Json
    Write-Host "  File            : $CheckpointPath (version=$($cp.version), updatedAt=$($cp.updatedAt))"
    foreach ($prop in $cp.terminals.PSObject.Properties) {
      $entry = $prop.Value
      $qLen = if ($entry.pendingQueue) { $entry.pendingQueue.Count } else { 0 }
      $rLen = if ($entry.recentPunchIds) { $entry.recentPunchIds.Count } else { 0 }
      Write-Host "    - [$($prop.Name)] serial=$($entry.serialNumber) watermark=$($entry.lastSyncedPunchTimeIso) pendingQueue=$qLen recentIds=$rLen lastSync=$($entry.lastSuccessfulSyncAt)"
    }
  } catch {
    Write-Host "  Checkpoint JSON parse error: $($_.Exception.Message)" -ForegroundColor Red
  }
} else {
  Write-Host "  checkpoints.json not found at $CheckpointPath" -ForegroundColor Red
}

# 6. TCP Reachability to Configured Biometric Hardware
Write-Host "`n[6] Hardware LAN TCP Reachability" -ForegroundColor Yellow
foreach ($t in $terminals) {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect($t.ipAddress, [int]$t.port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(2000, $false)
    if ($ok -and $client.Connected) {
      $client.EndConnect($iar)
      Write-Host "  $($t.ipAddress):$($t.port) ($($t.id)) -> TCP REACHABLE" -ForegroundColor Green
    } else {
      Write-Host "  $($t.ipAddress):$($t.port) ($($t.id)) -> TCP UNREACHABLE (timeout)" -ForegroundColor Red
    }
    $client.Close()
  } catch {
    Write-Host "  $($t.ipAddress):$($t.port) ($($t.id)) -> TCP ERROR: $($_.Exception.Message)" -ForegroundColor Red
  }
}

# 7. Recent Redacted Logs
Write-Host "`n[7] Recent Bridge Logs (Redacted, last $LogTailLines lines)" -ForegroundColor Yellow
if (Test-Path $BridgeLogPath) {
  Get-Content -Path $BridgeLogPath -Tail $LogTailLines | ForEach-Object { Redact-Line $_ }
} else {
  Write-Host "  No bridge.log found at $BridgeLogPath"
}

if (Test-Path $SupervisorLogPath) {
  Write-Host "`n[8] Recent Supervisor Logs (Redacted, last 10 lines)" -ForegroundColor Yellow
  Get-Content -Path $SupervisorLogPath -Tail 10 | ForEach-Object { Redact-Line $_ }
}

Write-Host "`n=== End of Read-Only Diagnostics ===" -ForegroundColor Cyan
