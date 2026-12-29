# Antigravity MCP "my-chrome" v2.0 CLI fallback launcher.
# Resolves a runnable local node.exe outside WindowsApps and invokes cursor-proxy.mjs directly.
# cursor-proxy.mjs v2.0 handles @playwright/mcp runtime discovery, one-shot DPAPI token.dpapi
# loading, in-memory "✦ <ShortName>" tab-group multiplexing, and snapshot slimming on its own.
$ErrorActionPreference = 'Stop'

$node = @(
    Get-ChildItem (Join-Path $env:LOCALAPPDATA 'hermes\tools\node-*\node.exe') -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | ForEach-Object FullName
) + @(
    Get-Command node.exe, node -All -CommandType Application -ErrorAction SilentlyContinue |
        ForEach-Object Source | Where-Object { $_ -and ($_ -notmatch '\\WindowsApps\\') }
) | Select-Object -First 1

if (-not $node) {
    [Console]::Error.WriteLine('my-chrome MCP: no runnable node.exe found outside WindowsApps')
    exit 1
}

& $node (Join-Path $PSScriptRoot 'cursor-proxy.mjs') @args
exit $LASTEXITCODE
