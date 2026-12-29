# Reads the Playwright MCP Bridge extension's auth token from Chrome's Local Storage and saves it
# DPAPI-encrypted (CurrentUser) to token.dpapi in %LOCALAPPDATA%\hermes-mcp\playwright (shared with
# Hermes Agent so a single token capture activates both Hermes and Antigravity). Never prints the token.
[CmdletBinding()]
param(
    [string]$OutDir = (Join-Path $env:LOCALAPPDATA 'hermes-mcp\playwright')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$extId = 'mmlmfjhmonkocbjadbfplnigmagldckm'
$ud = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
if (-not (Test-Path $ud)) {
    Write-Output 'NOT FOUND: Chrome User Data directory does not exist on this PC.'
    exit 1
}

# Build candidate profile list: last_used first, then Default, then Profile *
$candidates = [System.Collections.Generic.List[string]]::new()
try {
    $lu = (Get-Content (Join-Path $ud 'Local State') -Raw | ConvertFrom-Json).profile.last_used
    if ($lu) { $candidates.Add([string]$lu) }
} catch {}
if (-not $candidates.Contains('Default')) { $candidates.Add('Default') }
Get-ChildItem $ud -Directory -Filter 'Profile *' -ErrorAction SilentlyContinue | ForEach-Object {
    if (-not $candidates.Contains($_.Name)) { $candidates.Add($_.Name) }
}

$enc = [Text.Encoding]::GetEncoding(28591)  # 1:1 raw byte mapping
# In LevelDB .ldb SSTables, shared key prefixes ("_chrome-extension://m...") are prefix-compressed away,
# and 8-12 bytes of InternalKey sequence/type + Snappy literal framing sit before the \x01 value tag.
# Match the unique 16-char tail of the extension ID so both live .log and compacted .ldb files match.
$extTail = $extId.Substring(16)
$pattern = [regex]::Escape($extTail) + '\x00\x01auth-token[\s\S]{0,16}?\x01([A-Za-z0-9_\-]{32,128})'

$found = $null
$foundProf = $null

foreach ($prof in $candidates) {
    $src = Join-Path $ud "$prof\Local Storage\leveldb"
    if (-not (Test-Path $src)) { continue }
    $files = Get-ChildItem $src -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Extension -in '.log', '.ldb' } |
        Sort-Object LastWriteTime, Name
    foreach ($f in $files) {
        $bytes = $null
        try {
            $fs = [IO.FileStream]::new(
                $f.FullName,
                [IO.FileMode]::Open,
                [IO.FileAccess]::Read,
                ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
            )
            try {
                $ms = [IO.MemoryStream]::new()
                $fs.CopyTo($ms)
                $bytes = $ms.ToArray()
            } finally {
                $fs.Dispose()
            }
        } catch {
            continue
        }
        if (-not $bytes -or $bytes.Length -eq 0) { continue }
        $text = $enc.GetString($bytes)
        foreach ($m in [regex]::Matches($text, $pattern, 'Singleline')) {
            $found = $m.Groups[1].Value
            $foundProf = $prof
        }
    }
    if ($found) { break }
}

if (-not $found) {
    Write-Output "NOT FOUND: open chrome-extension://$extId/manage.html once in Chrome, then rerun save-token.ps1"
    exit 1
}

New-Item -ItemType Directory -Force $OutDir | Out-Null
$blob = [Security.Cryptography.ProtectedData]::Protect(
    [Text.Encoding]::UTF8.GetBytes($found),
    $null,
    'CurrentUser'
)
$dest = Join-Path $OutDir 'token.dpapi'
[IO.File]::WriteAllBytes($dest, $blob)
Write-Output ("saved (profile={0}, length={1}, target={2})" -f $foundProf, $found.Length, $dest)
