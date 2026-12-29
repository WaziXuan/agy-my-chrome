# Antigravity MCP "my-chrome" launcher:
# Shares %LOCALAPPDATA%\hermes-mcp\playwright (token.dpapi + @playwright/mcp) with Hermes Agent
# when available, or auto-bootstraps via ensure-runtime.ps1 / save-token.ps1, then wraps
# @playwright/mcp (--extension, blue "Antigravity" tab group, vision+pdf+snapshot-boxes)
# behind cursor-proxy.mjs. Never writes plaintext tokens to disk or stdout.
$ErrorActionPreference = 'Stop'

$sharedDir = Join-Path $env:LOCALAPPDATA 'hermes-mcp\playwright'
$fallbackDir = Join-Path $env:LOCALAPPDATA 'agy-mcp\playwright'

$runtimeDir = $null
foreach ($d in @($sharedDir, $fallbackDir)) {
    if (Test-Path (Join-Path $d 'node_modules\@playwright\mcp\cli.js')) {
        $runtimeDir = $d
        break
    }
}
if (-not $runtimeDir) {
    $runtimeDir = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
        -File (Join-Path $PSScriptRoot 'ensure-runtime.ps1') | Select-Object -Last 1).ToString().Trim()
}

$cli = Join-Path $runtimeDir 'node_modules\@playwright\mcp\cli.js'
if (-not (Test-Path $cli)) {
    [Console]::Error.WriteLine("my-chrome MCP: @playwright/mcp cli.js not found under $runtimeDir")
    exit 1
}

# Locate or opportunistically harvest DPAPI-encrypted Playwright Extension token
$tokFile = @(
    (Join-Path $sharedDir 'token.dpapi'),
    (Join-Path $fallbackDir 'token.dpapi'),
    (Join-Path $runtimeDir 'token.dpapi')
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $tokFile) {
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
        -File (Join-Path $PSScriptRoot 'save-token.ps1') -OutDir $runtimeDir 2>&1 | Out-Null
    $ErrorActionPreference = $eap
    if (Test-Path (Join-Path $runtimeDir 'token.dpapi')) {
        $tokFile = Join-Path $runtimeDir 'token.dpapi'
    }
}

if ($tokFile) {
    Add-Type -AssemblyName System.Security
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect(
        [IO.File]::ReadAllBytes($tokFile),
        $null,
        'CurrentUser'
    )
    $env:PLAYWRIGHT_MCP_EXTENSION_TOKEN = [Text.Encoding]::UTF8.GetString($bytes)
}

$node = @(
    Get-ChildItem (Join-Path $env:LOCALAPPDATA 'hermes\tools\node-*\node.exe') -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | ForEach-Object FullName
) + @(
    Get-Command node.exe, node -All -CommandType Application -ErrorAction SilentlyContinue |
        ForEach-Object Source | Where-Object { $_ -notmatch '\\WindowsApps\\' }
) | Select-Object -First 1

if (-not $node) {
    [Console]::Error.WriteLine('my-chrome MCP: no runnable node.exe found outside WindowsApps')
    exit 1
}

$outDir = Join-Path $env:TEMP 'agy-my-chrome-output'
New-Item -ItemType Directory -Force $outDir | Out-Null

$proxy = Join-Path $PSScriptRoot 'cursor-proxy.mjs'
& $node $proxy $cli `
    --extension `
    --session-name Antigravity `
    --session-color blue `
    --caps 'vision,pdf' `
    --snapshot-boxes `
    --output-dir $outDir `
    @args
exit $LASTEXITCODE
