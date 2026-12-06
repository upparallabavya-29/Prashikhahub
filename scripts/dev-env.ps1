# Dot-source before project commands on Windows:  . .\scripts\dev-env.ps1
# Keeps npm cache, logs, temporary files and tool caches inside the repository.
# Process-level variables only; no global Windows or npm settings are changed.
$root = Split-Path -Parent $PSScriptRoot

$env:npm_config_cache = Join-Path $root '.cache\npm'
$env:npm_config_logs_dir = Join-Path $root '.cache\npm\_logs'
$env:npm_config_update_notifier = 'false'
$env:npm_config_fund = 'false'
$env:COREPACK_HOME = Join-Path $root '.cache\corepack'
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $root '.cache\playwright'
$env:NODE_COMPILE_CACHE = Join-Path $root '.cache\node-compile'
$env:DRIZZLE_KIT_TELEMETRY_DISABLED = '1'
$env:DO_NOT_TRACK = '1'
$env:TEMP = Join-Path $root '.tmp'
$env:TMP = $env:TEMP

foreach ($dir in $env:npm_config_cache, $env:TEMP) {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
}
