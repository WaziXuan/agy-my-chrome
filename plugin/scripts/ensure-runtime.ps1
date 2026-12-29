# Ensures @playwright/mcp is installed locally. Prefers %LOCALAPPDATA%\hermes-mcp\playwright
# (shared with Hermes Agent); falls back to %LOCALAPPDATA%\agy-mcp\playwright if needed.
[CmdletBinding()]
param(
    [string]$Version = '0.0.86'
)
$ErrorActionPreference = 'Stop'

$sharedDir = Join-Path $env:LOCALAPPDATA 'hermes-mcp\playwright'
$fallbackDir = Join-Path $env:LOCALAPPDATA 'agy-mcp\playwright'

foreach ($d in @($sharedDir, $fallbackDir)) {
    $cli = Join-Path $d 'node_modules\@playwright\mcp\cli.js'
    if (Test-Path $cli) {
        Write-Output $d
        exit 0
    }
}

$targetDir = $sharedDir
try {
    New-Item -ItemType Directory -Force $targetDir | Out-Null
} catch {
    $targetDir = $fallbackDir
    New-Item -ItemType Directory -Force $targetDir | Out-Null
}

$npm = @(
    Get-ChildItem (Join-Path $env:LOCALAPPDATA 'hermes\tools\node-*\npm.cmd') -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | ForEach-Object FullName
) + @(
    Get-Command npm.cmd, npm -All -CommandType Application -ErrorAction SilentlyContinue |
        ForEach-Object Source | Where-Object { $_ -notmatch '\\WindowsApps\\' }
) | Select-Object -First 1

if (-not $npm) {
    [Console]::Error.WriteLine('my-chrome: npm not found outside WindowsApps; install Node.js >= 20.')
    exit 1
}

$pkgJson = Join-Path $targetDir 'package.json'
if (-not (Test-Path $pkgJson)) {
    '{"name":"shared-playwright-mcp","private":true}' | Set-Content -Encoding ascii $pkgJson
}

$eap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
Push-Location $targetDir
try {
    & $npm install --no-fund --no-audit "@playwright/mcp@$Version" 2>&1 | Out-Null
} finally {
    Pop-Location
    $ErrorActionPreference = $eap
}

$installedCli = Join-Path $targetDir 'node_modules\@playwright\mcp\cli.js'
if (-not (Test-Path $installedCli)) {
    [Console]::Error.WriteLine("my-chrome: failed to install @playwright/mcp@$Version into $targetDir")
    exit 1
}
Write-Output $targetDir
