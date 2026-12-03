<#
.SYNOPSIS
  Idempotent, safe Windows install / update / repair script for the CoreERP eSSL X2008 Biometric LAN Bridge.
.DESCRIPTION
  Performs the following operator-approved steps cleanly without ever deleting or resetting
  data\checkpoints.json, data\credentials.dpapi.json, or .env:
    1. Optionally persists syncMode (FULL or USER_SYNC_ONLY) in bridge.config.json with a timestamped backup
       ONLY when -SetSyncMode is explicitly supplied.
    2. Builds the bridge TypeScript sources (unless -SkipBuild is passed).
    3. Validates bridge configuration, CoreERP URL safety, syncMode, and checkpoint integrity (--validate-config).
    4. Stops any running bridge instance cleanly (stop-bridge.ps1).
    5. Registers/updates the Windows Scheduled Task under the current interactive user (preserving DPAPI CurrentUser).
    6. Starts the Scheduled Task and verifies http://127.0.0.1:4379/health and /status (unless -NoStart is passed).
#>
param(
  [string]$TaskName = "CoreERPBiometricBridge",
  [ValidateSet("", "FULL", "USER_SYNC_ONLY")]
  [string]$SetSyncMode = "",
  [switch]$RequireFullSyncMode,
  [switch]$SkipBuild,
  [switch]$NoStart,
  [int]$VerifyTimeoutSeconds = 20
)

$ErrorActionPreference = "Stop"

$BridgeRoot = (Resolve-Path (Split-Path -Parent $PSScriptRoot)).Path
$ConfigPath = Join-Path $BridgeRoot "bridge.config.json"
$StopScript = Join-Path $BridgeRoot "scripts\stop-bridge.ps1"
$InstallTaskScript = Join-Path $BridgeRoot "scripts\install-task-scheduler.ps1"
$EntryScript = Join-Path $BridgeRoot "dist\index.js"

Write-Host "=== CoreERP Biometric Bridge Install / Repair ===" -ForegroundColor Cyan
Write-Host "Bridge Root : $BridgeRoot"
Write-Host "Task Name   : $TaskName"

# 1. Optional explicit syncMode persistence in bridge.config.json (atomic write + backup; never touches checkpoints or secrets)
if (-not [string]::IsNullOrWhiteSpace($SetSyncMode)) {
  if (-not (Test-Path $ConfigPath)) {
    throw "Cannot set syncMode='$SetSyncMode': '$ConfigPath' does not exist. Copy bridge.config.example.json first."
  }
  $timestamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
  $backupPath = "$ConfigPath.bak.$timestamp"
  Copy-Item -Path $ConfigPath -Destination $backupPath -Force
  Write-Host "Backed up existing bridge.config.json to: $backupPath" -ForegroundColor Yellow

  $cfg = Get-Content -Path $ConfigPath -Raw | ConvertFrom-Json
  $cfg | Add-Member -NotePropertyName "syncMode" -NotePropertyValue $SetSyncMode -Force
  $tmpPath = "$ConfigPath.tmp.$PID"
  $jsonText = $cfg | ConvertTo-Json -Depth 10
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($tmpPath, $jsonText, $utf8NoBom)
  Move-Item -Path $tmpPath -Destination $ConfigPath -Force
  Write-Host "Updated syncMode to '$SetSyncMode' in bridge.config.json (UTF-8 without BOM)." -ForegroundColor Green
}

# 2. Build bridge artifacts
if (-not $SkipBuild) {
  Write-Host "Building bridge TypeScript sources..." -ForegroundColor Cyan
  Push-Location $BridgeRoot
  try {
    & npm run build
    if ($LASTEXITCODE -ne 0) {
      throw "Bridge build failed with exit code $LASTEXITCODE."
    }
  } finally {
    Pop-Location
  }
}

if (-not (Test-Path $EntryScript)) {
  throw "Bridge build output not found at '$EntryScript'."
}

# 3. Validate configuration and checkpoint safety BEFORE touching the running service
$nodeCmd = Get-Command node -ErrorAction Stop
$validateArgs = @($EntryScript, "--validate-config")
if ($RequireFullSyncMode -or $SetSyncMode -eq "FULL") {
  $validateArgs += "--require-full"
}
Write-Host "Validating bridge configuration and checkpoint safety..." -ForegroundColor Cyan
$prevWorkDir = $env:BRIDGE_WORK_DIR
Push-Location $BridgeRoot
try {
  $env:BRIDGE_WORK_DIR = $BridgeRoot
  $validationOutput = & $nodeCmd.Source @validateArgs 2>&1
  $validateExitCode = $LASTEXITCODE
} finally {
  if ($null -eq $prevWorkDir) {
    Remove-Item Env:BRIDGE_WORK_DIR -ErrorAction SilentlyContinue
  } else {
    $env:BRIDGE_WORK_DIR = $prevWorkDir
  }
  Pop-Location
}
Write-Host ($validationOutput -join "`n")
if ($validateExitCode -ne 0) {
  throw "Bridge configuration validation failed. Repair bridge.config.json or checkpoint state before restarting."
}

# 4. Stop existing bridge cleanly (preserves checkpoints and DPAPI store)
if (Test-Path $StopScript) {
  Write-Host "Stopping any currently running bridge instance cleanly..." -ForegroundColor Cyan
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $StopScript -TaskName $TaskName
}

# 5. Register / repair Windows Scheduled Task under current interactive user
$installParams = @{
  TaskName = $TaskName
}
if ($RequireFullSyncMode -or $SetSyncMode -eq "FULL") {
  $installParams["RequireFullSyncMode"] = $true
}
if ($NoStart) {
  $installParams["NoStart"] = $true
}
& $InstallTaskScript @installParams

if ($NoStart) {
  Write-Host "Repair completed with -NoStart. Start manually when ready." -ForegroundColor Yellow
  exit 0
}

# 6. Verify local /health and /status endpoints cleanly
$healthPort = 4379
$healthHost = "127.0.0.1"
if (Test-Path $ConfigPath) {
  try {
    $parsedCfg = Get-Content -Path $ConfigPath -Raw | ConvertFrom-Json
    if ($parsedCfg.healthPort) { $healthPort = [int]$parsedCfg.healthPort }
    if ($parsedCfg.healthHost) { $healthHost = [string]$parsedCfg.healthHost }
  } catch { }
}

$statusUrl = "http://${healthHost}:${healthPort}/status"
$healthUrl = "http://${healthHost}:${healthPort}/health"
$deadline = (Get-Date).AddSeconds($VerifyTimeoutSeconds)
$statusPayload = $null

Write-Host "Waiting for bridge status endpoint at $statusUrl ..." -ForegroundColor Cyan
while ((Get-Date) -lt $deadline) {
  try {
    $statusPayload = Invoke-RestMethod -Uri $statusUrl -TimeoutSec 3
    if ($statusPayload -and $statusPayload.running -eq $true) {
      break
    }
  } catch {
    Start-Sleep -Seconds 1
  }
}

if (-not $statusPayload) {
  Write-Warning "Bridge did not respond on $statusUrl within ${VerifyTimeoutSeconds}s. Run .\scripts\diagnose-bridge.ps1 to inspect logs."
  exit 1
}

Write-Host "=== Verified Bridge Runtime Summary ===" -ForegroundColor Green
Write-Host "  Running      : $($statusPayload.running)"
Write-Host "  PID          : $($statusPayload.pid)"
Write-Host "  Sync Mode    : $($statusPayload.syncMode)"
Write-Host "  Health State : $($statusPayload.healthState)"
foreach ($t in $statusPayload.terminals) {
  Write-Host "  Terminal [$($t.id)] ($($t.serialNumber)): state=$($t.healthState) bridge=$($t.bridgeConnected) device=$($t.deviceReachable) polling=$($t.punchPollingEnabled) blocked=$($t.punchSyncBlocked) queue=$($t.pendingQueueSize)"
  if ($t.punchSyncBlockReason) {
    Write-Host "    Block Reason: $($t.punchSyncBlockReason)" -ForegroundColor Yellow
  }
  if ($t.lastError) {
    Write-Host "    Last Error  : $($t.lastError)" -ForegroundColor Yellow
  }
}

Write-Host "Health endpoint URL: $healthUrl" -ForegroundColor Cyan
