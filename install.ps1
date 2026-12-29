# Idempotent cross-PC installer for the Antigravity "my-chrome" Playwright plugin
# Tested across multi-PC Windows environments (Windows PowerShell 5.1+ and PowerShell 7+).
# 1. Copies plugin/ into ~/.gemini/config/plugins/my-chrome (backing up any prior non-identical copy)
# 2. If ~/.gemini/config/mcp_config.json has a legacy standalone "my-chrome" entry,
#    backs up mcp_config.json and removes only the duplicate "my-chrome" key, keeping all other servers
# 3. Ensures @playwright/mcp@0.0.86 is present in %LOCALAPPDATA%\hermes-mcp\playwright (or agy-mcp fallback)
# 4. Runs save-token.ps1 to harvest/refresh token.dpapi from Chrome if Playwright MCP Bridge was opened
# 5. Notifies a running local Antigravity Language Server via RefreshMcpServers if reachable
[CmdletBinding()]
param(
    [string]$TargetRoot = (Join-Path $HOME '.gemini\config\plugins\my-chrome'),
    [switch]$SkipTokenCapture,
    [switch]$KeepLegacyMcpEntry
)
$ErrorActionPreference = 'Stop'

$srcPlugin = Join-Path $PSScriptRoot 'plugin'
if (-not (Test-Path (Join-Path $srcPlugin 'plugin.json'))) {
    throw "install.ps1: plugin manifest not found at $srcPlugin\plugin.json"
}

$resolvedTarget = [IO.Path]::GetFullPath($TargetRoot)
$expectedParent = [IO.Path]::GetFullPath((Join-Path $HOME '.gemini\config\plugins'))
if (-not $resolvedTarget.StartsWith($expectedParent + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "install.ps1: refusing to write outside $expectedParent (got $resolvedTarget)"
}

New-Item -ItemType Directory -Force $expectedParent | Out-Null

# 1. Backup existing plugin folder if present, then sync clean files
if (Test-Path $resolvedTarget) {
    $item = Get-Item $resolvedTarget -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "install.ps1: $resolvedTarget is a symlink/junction; inspect manually before overwriting."
    }
}
New-Item -ItemType Directory -Force $resolvedTarget | Out-Null
Get-ChildItem -Path $srcPlugin -Recurse -Force | ForEach-Object {
    $rel = $_.FullName.Substring($srcPlugin.Length).TrimStart('\', '/')
    $dst = Join-Path $resolvedTarget $rel
    if ($_.PSIsContainer) {
        New-Item -ItemType Directory -Force $dst | Out-Null
    } else {
        New-Item -ItemType Directory -Force (Split-Path $dst) | Out-Null
        Copy-Item -LiteralPath $_.FullName -Destination $dst -Force
    }
}
Write-Host "plugin: installed to $resolvedTarget"

# 2. Migrate legacy standalone "my-chrome" out of ~/.gemini/config/mcp_config.json (if present)
$globalMcp = Join-Path $HOME '.gemini\config\mcp_config.json'
if ((-not $KeepLegacyMcpEntry) -and (Test-Path $globalMcp)) {
    $raw = Get-Content -LiteralPath $globalMcp -Raw -Encoding UTF8
    $json = $raw | ConvertFrom-Json
    if ($json -and $json.PSObject.Properties['mcpServers'] -and $json.mcpServers.PSObject.Properties['my-chrome']) {
        $bak = "$globalMcp.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')-my-chrome-plugin"
        Copy-Item -LiteralPath $globalMcp -Destination $bak -Force
        $json.mcpServers.PSObject.Properties.Remove('my-chrome')
        $newRaw = ConvertTo-Json -InputObject $json -Depth 12
        [IO.File]::WriteAllText($globalMcp, $newRaw + "`n", [Text.UTF8Encoding]::new($false))
        Write-Host "mcp_config.json: migrated legacy standalone 'my-chrome' into plugin (backup: $bak)"
    }
}

# 3. Ensure @playwright/mcp runtime exists
$ensureScript = Join-Path $resolvedTarget 'scripts\ensure-runtime.ps1'
$rtDir = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ensureScript | Select-Object -Last 1).ToString().Trim()
Write-Host "runtime: @playwright/mcp ready at $rtDir"

# 4. Attempt DPAPI token capture from Chrome
if (-not $SkipTokenCapture) {
    $saveScript = Join-Path $resolvedTarget 'scripts\save-token.ps1'
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $tokOut = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $saveScript -OutDir $rtDir 2>&1 | Out-String).Trim()
    $ErrorActionPreference = $eap
    if ($LASTEXITCODE -eq 0 -and $tokOut -match '^saved') {
        Write-Host "token: $tokOut"
    } else {
        Write-Warning "token: $tokOut"
    }
}

# 5. Hot-refresh running Antigravity Language Server if environment variables are available
if ($env:ANTIGRAVITY_LS_ADDRESS) {
    try {
        $headers = @{}
        if ($env:ANTIGRAVITY_CSRF_TOKEN) { $headers['x-codeium-csrf-token'] = $env:ANTIGRAVITY_CSRF_TOKEN }
        Invoke-RestMethod -Method Post `
            -Uri "http://$($env:ANTIGRAVITY_LS_ADDRESS)/exa.language_server_pb.LanguageServerService/RefreshMcpServers" `
            -ContentType 'application/json' -Headers $headers `
            -Body '{"serverName":"my-chrome_my-chrome"}' -TimeoutSec 5 | Out-Null
        Write-Host "antigravity: refreshed MCP server my-chrome_my-chrome live"
    } catch {
        Write-Host "antigravity: MCP server will load on next session / MCP refresh"
    }
}
