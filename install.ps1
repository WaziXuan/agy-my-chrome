# Idempotent cross-PC installer for the Antigravity "my-chrome" Playwright plugin (v2.0.1)
# Tested across multi-PC Windows environments (Windows PowerShell 5.1+ and PowerShell 7+).
# 1. Syncs plugin/ into ~/.gemini/config/plugins/my-chrome and removes any stale files/dirs
# 2. Safely migrates any legacy standalone "my-chrome" entry out of ~/.gemini/config/mcp_config.json
#    (handling empty files, UTF-8 BOM, and JSONC comments/trailing commas without crashing on PS 5.1)
# 3. Ensures @playwright/mcp@0.0.86 is present in %LOCALAPPDATA%\hermes-mcp\playwright (or agy-mcp fallback)
#    and rewrites installed mcp_config.json to spawn the local node.exe -> cursor-proxy.mjs directly
#    (1 single node.exe process, zero resident powershell.exe wrapper)
# 4. Runs save-token.ps1 to harvest/refresh token.dpapi from Chrome if Playwright MCP Bridge was opened
# 5. Notifies a running local Antigravity Language Server via RefreshMcpServers if reachable
[CmdletBinding()]
param(
    [string]$ConfigRoot = (Join-Path $HOME '.gemini\config'),
    [string]$TargetRoot = '',
    [switch]$SkipTokenCapture,
    [switch]$KeepLegacyMcpEntry
)
$ErrorActionPreference = 'Stop'

function Resolve-LocalNode {
    @(
        Get-ChildItem (Join-Path $env:LOCALAPPDATA 'hermes\tools\node-*\node.exe') -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending | ForEach-Object FullName
    ) + @(
        Get-Command node.exe, node -All -CommandType Application -ErrorAction SilentlyContinue |
            ForEach-Object Source | Where-Object { $_ -and ($_ -notmatch '\\WindowsApps\\') }
    ) | Select-Object -First 1
}

$srcPlugin = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'plugin'))
if (-not (Test-Path -LiteralPath (Join-Path $srcPlugin 'plugin.json'))) {
    throw "install.ps1: plugin manifest not found at $srcPlugin\plugin.json"
}

$resolvedConfigRoot = [IO.Path]::GetFullPath($ConfigRoot)
if ([string]::IsNullOrWhiteSpace($TargetRoot)) {
    $TargetRoot = Join-Path $resolvedConfigRoot 'plugins\my-chrome'
}
$resolvedTarget = [IO.Path]::GetFullPath($TargetRoot)
$expectedParent = [IO.Path]::GetFullPath((Join-Path $resolvedConfigRoot 'plugins'))
$expectedParentPrefix = $expectedParent.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
if (-not $resolvedTarget.StartsWith($expectedParentPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "install.ps1: refusing to write outside $expectedParent (got $resolvedTarget)"
}

New-Item -ItemType Directory -Force -Path $expectedParent | Out-Null

# 1. Verify no reparse points, sync plugin/ files, and purge stale files/empty directories (Bug #8a fix)
if (Test-Path -LiteralPath $resolvedTarget) {
    $rootItem = Get-Item -LiteralPath $resolvedTarget -Force
    if ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "install.ps1: $resolvedTarget is a symlink/junction; inspect manually before overwriting."
    }
    Get-ChildItem -LiteralPath $resolvedTarget -Recurse -Force | ForEach-Object {
        if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "install.ps1: refusing to modify directory containing reparse point: $($_.FullName)"
        }
    }
}
New-Item -ItemType Directory -Force -Path $resolvedTarget | Out-Null
$targetPrefix = $resolvedTarget.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar

$copiedRelFiles = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$copiedRelDirs = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)

Get-ChildItem -LiteralPath $srcPlugin -Recurse -Force | ForEach-Object {
    $rel = $_.FullName.Substring($srcPlugin.Length).TrimStart('\', '/').Replace('/', '\')
    $dst = [IO.Path]::GetFullPath((Join-Path $resolvedTarget $rel))
    if (-not $dst.StartsWith($targetPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "install.ps1: path escaped target directory: $dst"
    }
    if ($_.PSIsContainer) {
        [void]$copiedRelDirs.Add($rel)
        New-Item -ItemType Directory -Force -Path $dst | Out-Null
    } else {
        [void]$copiedRelFiles.Add($rel)
        $parentDir = Split-Path -Parent $dst
        if ($parentDir) {
            New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
        }
        Copy-Item -LiteralPath $_.FullName -Destination $dst -Force
    }
}

$staleFilesRemoved = 0
Get-ChildItem -LiteralPath $resolvedTarget -Recurse -Force -File | ForEach-Object {
    $full = [IO.Path]::GetFullPath($_.FullName)
    if ($full.StartsWith($targetPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        $rel = $full.Substring($targetPrefix.Length).Replace('/', '\')
        if (-not $copiedRelFiles.Contains($rel)) {
            Remove-Item -LiteralPath $full -Force
            $staleFilesRemoved++
        }
    }
}

Get-ChildItem -LiteralPath $resolvedTarget -Recurse -Force -Directory |
    Sort-Object { $_.FullName.Length } -Descending |
    ForEach-Object {
        $full = [IO.Path]::GetFullPath($_.FullName)
        if ($full.StartsWith($targetPrefix, [StringComparison]::OrdinalIgnoreCase)) {
            $rel = $full.Substring($targetPrefix.Length).Replace('/', '\')
            if ((-not $copiedRelDirs.Contains($rel)) -and (@(Get-ChildItem -LiteralPath $full -Force).Count -eq 0)) {
                Remove-Item -LiteralPath $full -Force
            }
        }
    }

if ($staleFilesRemoved -gt 0) {
    Write-Host "plugin: installed to $resolvedTarget (cleaned $staleFilesRemoved stale file(s))"
} else {
    Write-Host "plugin: installed to $resolvedTarget"
}

$nodeExe = Resolve-LocalNode

# 2. Migrate legacy standalone "my-chrome" out of ~/.gemini/config/mcp_config.json (Bug #8b fix)
$globalMcp = Join-Path $resolvedConfigRoot 'mcp_config.json'
if ((-not $KeepLegacyMcpEntry) -and (Test-Path -LiteralPath $globalMcp)) {
    $raw = $null
    try {
        $raw = [IO.File]::ReadAllText($globalMcp, [Text.Encoding]::UTF8)
        if ($null -ne $raw) {
            $raw = $raw.TrimStart([char]0xFEFF)
        }
    } catch {
        Write-Warning "mcp_config.json: could not read '$globalMcp': $($_.Exception.Message)"
        $raw = $null
    }

    if ((-not [string]::IsNullOrWhiteSpace($raw)) -and ($raw -match '"my-chrome"')) {
        $parsedPs = $false
        $json = $null
        try {
            $json = $raw | ConvertFrom-Json
            $parsedPs = $true
        } catch {
            $parsedPs = $false
        }

        if ($parsedPs) {
            if ($json -and $json.PSObject.Properties['mcpServers'] -and $json.mcpServers -and $json.mcpServers.PSObject.Properties['my-chrome']) {
                $bak = "$globalMcp.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')-my-chrome-plugin"
                Copy-Item -LiteralPath $globalMcp -Destination $bak -Force
                $json.mcpServers.PSObject.Properties.Remove('my-chrome')
                $newRaw = ConvertTo-Json -InputObject $json -Depth 12
                [IO.File]::WriteAllText($globalMcp, $newRaw + "`n", [Text.UTF8Encoding]::new($false))
                Write-Host "mcp_config.json: migrated legacy standalone 'my-chrome' into plugin (backup: $bak)"
            }
        } else {
            # PS 5.1 ConvertFrom-Json fails on JSONC comments (//, /* */) and trailing commas; use node.exe safely.
            if (-not $nodeExe) {
                $nodeExe = Resolve-LocalNode
            }
            if ($nodeExe) {
                $jsMigrate = @'
const fs = require('fs');
const file = process.argv[2];
const src = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
function stripJsonc(input) {
  let out = '';
  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i];
    if (ch === '"') {
      out += ch;
      i++;
      while (i < n) {
        const sc = input[i];
        out += sc;
        i++;
        if (sc === '\\' && i < n) {
          out += input[i];
          i++;
        } else if (sc === '"') {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && i + 1 < n && input[i + 1] === '/') {
      i += 2;
      while (i < n && input[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && i + 1 < n && input[i + 1] === '*') {
      const close = input.indexOf('*/', i + 2);
      if (close < 0) throw new Error('Unclosed block comment');
      i = close + 2;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < n) {
        if (/\s/.test(input[j])) { j++; continue; }
        if (input[j] === '/' && j + 1 < n && input[j + 1] === '/') {
          j += 2;
          while (j < n && input[j] !== '\n') j++;
          continue;
        }
        if (input[j] === '/' && j + 1 < n && input[j + 1] === '*') {
          const close = input.indexOf('*/', j + 2);
          if (close < 0) throw new Error('Unclosed block comment');
          j = close + 2;
          continue;
        }
        break;
      }
      if (j < n && (input[j] === '}' || input[j] === ']')) {
        i++;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}
const obj = JSON.parse(stripJsonc(src));
if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
    !obj.mcpServers || typeof obj.mcpServers !== 'object' || Array.isArray(obj.mcpServers) ||
    !Object.prototype.hasOwnProperty.call(obj.mcpServers, 'my-chrome')) {
  process.exit(2);
}
delete obj.mcpServers['my-chrome'];
process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
'@
                $jsB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($jsMigrate))
                $eap = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                $cleanOut = (& $nodeExe -e "eval(Buffer.from(process.argv[1],'base64').toString('utf8'))" $jsB64 $globalMcp 2>$null | Out-String)
                $nodeCode = $LASTEXITCODE
                $ErrorActionPreference = $eap

                if ($nodeCode -eq 0 -and (-not [string]::IsNullOrWhiteSpace($cleanOut))) {
                    try {
                        $null = $cleanOut | ConvertFrom-Json
                        $bak = "$globalMcp.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')-my-chrome-plugin"
                        Copy-Item -LiteralPath $globalMcp -Destination $bak -Force
                        [IO.File]::WriteAllText($globalMcp, $cleanOut.TrimEnd() + "`n", [Text.UTF8Encoding]::new($false))
                        Write-Host "mcp_config.json: migrated legacy standalone 'my-chrome' from JSONC into plugin (backup: $bak)"
                    } catch {
                        Write-Warning "mcp_config.json: skipped migrating '$globalMcp' due to validation failure."
                    }
                } elseif ($nodeCode -ne 2) {
                    Write-Warning "mcp_config.json: skipped migrating '$globalMcp' because it is not valid JSON/JSONC."
                }
            } else {
                Write-Warning "mcp_config.json: skipped migrating '$globalMcp' (JSONC comments require node.exe under Windows PowerShell 5.1)."
            }
        }
    }
}

# 3. Ensure @playwright/mcp runtime exists & rewrite installed mcp_config.json to direct node.exe launch
$ensureScript = Join-Path $resolvedTarget 'scripts\ensure-runtime.ps1'
$rtDir = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ensureScript | Select-Object -Last 1).ToString().Trim()
Write-Host "runtime: @playwright/mcp ready at $rtDir"

if (-not $nodeExe) {
    $nodeExe = Resolve-LocalNode
}
if ($nodeExe -and (Test-Path -LiteralPath $nodeExe)) {
    $escapedNode = $nodeExe.Replace('\', '\\').Replace('"', '\"')
    $directTemplate = @'
{
  "mcpServers": {
    "my-chrome": {
      "command": "__NODE_EXE__",
      "args": [
        "${PLUGIN_ROOT}/scripts/cursor-proxy.mjs"
      ]
    }
  }
}
'@
    $directJson = $directTemplate.Replace('__NODE_EXE__', $escapedNode).Replace("`r`n", "`n") + "`n"
    [IO.File]::WriteAllText(
        (Join-Path $resolvedTarget 'mcp_config.json'),
        $directJson,
        [Text.UTF8Encoding]::new($false)
    )
    Write-Host "launcher: configured direct single-process node.exe ($nodeExe)"
} else {
    Write-Warning "launcher: local node.exe not found; keeping start-mcp.ps1 fallback in mcp_config.json"
}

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
