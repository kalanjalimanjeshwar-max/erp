param(
  [string]$ServiceName = "CoreERPBiometricBridge",
  [string]$NssmPath = "nssm.exe",
  [string]$NodePath = "",
  [string]$ServiceAccount = "",
  [switch]$RequireFullSyncMode
)

$ErrorActionPreference = "Stop"
$BridgeRoot = (Resolve-Path (Split-Path -Parent $PSScriptRoot)).Path
$EntryScript = Join-Path $BridgeRoot "dist\index.js"
$DpapiStorePath = Join-Path $BridgeRoot "data\credentials.dpapi.json"
$ConfigPath = Join-Path $BridgeRoot "bridge.config.json"

if ([string]::IsNullOrWhiteSpace($NodePath)) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($nodeCmd -and $nodeCmd.Source) {
    $NodePath = $nodeCmd.Source
  } else {
    $NodePath = "C:\Program Files\nodejs\node.exe"
  }
}

if (-not (Test-Path $EntryScript)) {
  throw "Build artifacts not found at $EntryScript. Run 'npm run build' first."
}

if (-not (Get-Command $NssmPath -ErrorAction SilentlyContinue)) {
  throw "NSSM executable '$NssmPath' not found. Install NSSM (https://nssm.cc) or pass -NssmPath."
}

# Guard: NSSM defaults to LocalSystem, which CANNOT decrypt Windows DPAPI CurrentUser credentials.
$isLocalSystemAccount = [string]::IsNullOrWhiteSpace($ServiceAccount) -or ($ServiceAccount -match '^(NT AUTHORITY\\)?SYSTEM$' -or $ServiceAccount -match '^LocalSystem$')
if (Test-Path $DpapiStorePath) {
  $storeMeta = Get-Content -Path $DpapiStorePath -Raw | ConvertFrom-Json
  $storeScope = [string]$storeMeta.scope
  if ($storeScope -eq "CurrentUser" -and $isLocalSystemAccount) {
    throw "Refusing to install NSSM service '$ServiceName' under LocalSystem while '$DpapiStorePath' uses Windows DPAPI scope 'CurrentUser'. LocalSystem cannot decrypt CurrentUser DPAPI secrets. Use '.\scripts\install-task-scheduler.ps1' under your interactive Windows user account instead, or migrate secrets to 'LocalMachine' scope / specify a dedicated Windows -ServiceAccount."
  }
}

# Pre-flight configuration validation with explicit working directory
if (Test-Path $ConfigPath) {
  $validateArgs = @($EntryScript, "--validate-config")
  if ($RequireFullSyncMode) {
    $validateArgs += "--require-full"
  }
  $prevWorkDir = $env:BRIDGE_WORK_DIR
  Push-Location $BridgeRoot
  try {
    $env:BRIDGE_WORK_DIR = $BridgeRoot
    $validateOut = & $NodePath @validateArgs 2>&1
    $validateExitCode = $LASTEXITCODE
  } finally {
    if ($null -eq $prevWorkDir) {
      Remove-Item Env:BRIDGE_WORK_DIR -ErrorAction SilentlyContinue
    } else {
      $env:BRIDGE_WORK_DIR = $prevWorkDir
    }
    Pop-Location
  }
  if ($validateExitCode -ne 0) {
    throw "Bridge configuration validation failed before NSSM service installation:`n$($validateOut -join "`n")"
  }
}

Write-Host "Installing Windows Service '$ServiceName' via NSSM..." -ForegroundColor Cyan
& $NssmPath install $ServiceName $NodePath $EntryScript
& $NssmPath set $ServiceName AppDirectory $BridgeRoot
& $NssmPath set $ServiceName AppEnvironmentExtra "BRIDGE_WORK_DIR=$BridgeRoot"
& $NssmPath set $ServiceName DisplayName "CoreERP eSSL X2008 Biometric LAN Bridge"
& $NssmPath set $ServiceName Description "Polls eSSL X2008 biometric terminal over LAN TCP 4370 and syncs attendance punches securely to CoreERP."
& $NssmPath set $ServiceName Start SERVICE_AUTO_START
& $NssmPath set $ServiceName AppExit Default Restart
& $NssmPath set $ServiceName AppRestartDelay 5000
& $NssmPath set $ServiceName AppStdout (Join-Path $BridgeRoot "logs\service-stdout.log")
& $NssmPath set $ServiceName AppStderr (Join-Path $BridgeRoot "logs\service-stderr.log")
& $NssmPath set $ServiceName AppRotateFiles 1
& $NssmPath set $ServiceName AppRotateBytes 5242880

if (-not [string]::IsNullOrWhiteSpace($ServiceAccount)) {
  Write-Host "Configure Windows service logon credentials for '$ServiceAccount' via NSSM or services.msc before starting." -ForegroundColor Yellow
}

Write-Host "Starting service '$ServiceName'..." -ForegroundColor Green
& $NssmPath start $ServiceName
Write-Host "Done. Check health at http://127.0.0.1:4379/health"
