param(
  [string]$TaskName = "CoreERPBiometricBridge",
  [int]$StopTimeoutSeconds = 12
)

$ErrorActionPreference = "Continue"

$BridgeRoot = (Resolve-Path (Split-Path -Parent $PSScriptRoot)).Path
$DataDir = Join-Path $BridgeRoot "data"
$EntryScript = Join-Path $BridgeRoot "dist\index.js"
$LockFilePath = Join-Path $DataDir "bridge.lock.json"
$SupervisorPidFile = Join-Path $DataDir "supervisor.pid.json"
$StopSentinelFile = Join-Path $DataDir "supervisor.stop"

function Get-ProcessCommandLineSafe {
  param([int]$ProcessId)
  try {
    $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue
    if ($cim -and $cim.CommandLine) {
      return [string]$cim.CommandLine
    }
  } catch { }
  return ""
}

function Wait-ProcessExitSafe {
  param(
    [int]$ProcessId,
    [int]$TimeoutSeconds = 5
  )
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) {
      return $true
    }
    Start-Sleep -Milliseconds 250
  }
  return (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue))
}

function Test-IsBridgeProcess {
  param([int]$ProcessId)
  $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
  if (-not $proc) { return $false }
  if ($proc.ProcessName -notmatch '^node(\.exe)?$') { return $false }
  $cmdLine = Get-ProcessCommandLineSafe -ProcessId $ProcessId
  if ([string]::IsNullOrWhiteSpace($cmdLine)) { return $false }
  $normalizedCmd = $cmdLine.ToLowerInvariant()
  $normalizedEntry = $EntryScript.ToLowerInvariant()
  $normalizedRoot = $BridgeRoot.ToLowerInvariant()
  return ($normalizedCmd.Contains($normalizedEntry) -or ($normalizedCmd.Contains($normalizedRoot) -and $normalizedCmd.Contains("dist\index.js")))
}

function Test-IsSupervisorProcess {
  param([int]$ProcessId)
  if ($ProcessId -eq $PID) { return $false }
  $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
  if (-not $proc) { return $false }
  if ($proc.ProcessName -notmatch '^(powershell|pwsh)(\.exe)?$') { return $false }
  $cmdLine = Get-ProcessCommandLineSafe -ProcessId $ProcessId
  if ([string]::IsNullOrWhiteSpace($cmdLine)) { return $false }
  $normalizedCmd = $cmdLine.ToLowerInvariant()
  return ($normalizedCmd.Contains("run-bridge-supervised.ps1") -and $normalizedCmd.Contains($BridgeRoot.ToLowerInvariant()))
}

try {
  # 0. Create temporary stop sentinel so a running supervisor cannot respawn the child during stop
  if (Test-Path $DataDir) {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($StopSentinelFile, "stop", $utf8NoBom)
  }

  # 1. Stop Scheduled Task and wait cleanly until it is no longer Running
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task -and $task.State -eq "Running") {
    Write-Host "Stopping Scheduled Task '$TaskName'..." -ForegroundColor Yellow
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $taskDeadline = (Get-Date).AddSeconds($StopTimeoutSeconds)
    while ((Get-Date) -lt $taskDeadline) {
      $currentTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
      if (-not $currentTask -or $currentTask.State -ne "Running") {
        break
      }
      Start-Sleep -Milliseconds 300
    }
  }

  # 2. Stop supervisor process cleanly BEFORE stopping the child Node daemon so it cannot respawn
  if (Test-Path $SupervisorPidFile) {
    try {
      $supData = Get-Content -Path $SupervisorPidFile -Raw | ConvertFrom-Json
      if ($supData.pid -and (Test-IsSupervisorProcess -ProcessId ([int]$supData.pid))) {
        Write-Host "Stopping CoreERP Biometric Bridge supervisor (PID $($supData.pid))..." -ForegroundColor Yellow
        Stop-Process -Id ([int]$supData.pid) -ErrorAction SilentlyContinue
        if (-not (Wait-ProcessExitSafe -ProcessId ([int]$supData.pid) -TimeoutSeconds 5)) {
          Stop-Process -Id ([int]$supData.pid) -Force -ErrorAction SilentlyContinue
          [void](Wait-ProcessExitSafe -ProcessId ([int]$supData.pid) -TimeoutSeconds 3)
        }
      }
    } catch {
      Write-Warning "Could not cleanly parse '$SupervisorPidFile'."
    }
    Remove-Item -Path $SupervisorPidFile -Force -ErrorAction SilentlyContinue
  }

  # 3. Stop live bridge Node daemon recorded in bridge.lock.json ONLY after verifying command line matches this bridge
  if (Test-Path $LockFilePath) {
    try {
      $lockData = Get-Content -Path $LockFilePath -Raw | ConvertFrom-Json
      if ($lockData.pid) {
        $targetPid = [int]$lockData.pid
        if (Test-IsBridgeProcess -ProcessId $targetPid) {
          Write-Host "Stopping CoreERP Biometric Bridge process (PID $targetPid)..." -ForegroundColor Yellow
          $bridgeProc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
          if ($bridgeProc) {
            try { [void]$bridgeProc.CloseMainWindow() } catch { }
          }
          if (-not (Wait-ProcessExitSafe -ProcessId $targetPid -TimeoutSeconds 3)) {
            Stop-Process -Id $targetPid -ErrorAction SilentlyContinue
            if (-not (Wait-ProcessExitSafe -ProcessId $targetPid -TimeoutSeconds 4)) {
              Stop-Process -Id $targetPid -Force -ErrorAction SilentlyContinue
              [void](Wait-ProcessExitSafe -ProcessId $targetPid -TimeoutSeconds 3)
            }
          }
        } elseif (Get-Process -Id $targetPid -ErrorAction SilentlyContinue) {
          Write-Warning "PID $targetPid in '$LockFilePath' does not match CoreERP bridge '$EntryScript'. Refusing to stop unrelated process."
        }
      }
      Remove-Item -Path $LockFilePath -Force -ErrorAction SilentlyContinue
    } catch {
      Write-Warning "Could not cleanly parse '$LockFilePath'."
    }
  }
} finally {
  Remove-Item -Path $StopSentinelFile -Force -ErrorAction SilentlyContinue
}

Write-Host "CoreERP Biometric Bridge stopped. Checkpoints (./data/checkpoints.json), DPAPI store, and logs (./logs) were preserved." -ForegroundColor Green
