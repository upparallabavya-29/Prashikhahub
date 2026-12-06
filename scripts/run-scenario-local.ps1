# Runs ONE scenario on a brand-new in-process platform (no Docker), then stops it.
# Usage:  powershell -File scripts/run-scenario-local.ps1 -Scenario 4 [-Scale 60] [-Seed 7]
# Each scenario expects an untouched platform, so every run starts a fresh one.
param([Parameter(Mandatory=$true)][int]$Scenario, [int]$Scale = 60, [int]$Seed = 7)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$log = Join-Path $env:TEMP 'parikshahub-platform.log'
$platform = Start-Process -FilePath npx.cmd -ArgumentList 'tsx','tools/dev-platform.ts' -RedirectStandardOutput $log -RedirectStandardError "$log.err" -PassThru -WindowStyle Hidden
try {
  Write-Host 'Starting the platform...'
  for ($i = 0; $i -lt 100; $i++) { if ((Test-Path $log) -and (Select-String -Path $log -Pattern 'demo data ready' -Quiet)) { break }; Start-Sleep -Seconds 3 }
  $env:DEMO_PASSWORD = 'test-password'; $env:OPERATOR_TOKEN = 'test-operator'; $env:QR_SECRET = 'test-qr-secret'; $env:WAIT_TIMEOUT_MS = '180000'
  npx.cmd tsx tools/scenarios.ts $Scenario --seed $Seed --scale $Scale
  Write-Host "scenario exit code: $LASTEXITCODE"
} finally {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'dev-platform' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
}
