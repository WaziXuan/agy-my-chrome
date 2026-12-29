# Deterministic automated test suite for save-token.ps1 (Bug #5: LevelDB 56-bit sequence numbers,
# Snappy SSTables, WAL WriteBatch framing, and deletion tombstones) and install.ps1 (v2.0 direct
# node.exe mcp_config.json + Bug #8a stale file cleanup + Bug #8b empty/JSONC mcp_config.json).
# Runs purely against synthetic temp directories (plus a read-only live Chrome User Data smoke
# check writing token.dpapi to a disposable temp folder). Never prints any real Chrome token.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$repoRoot = Split-Path -Parent $PSScriptRoot
$saveTokenScript = Join-Path $repoRoot 'plugin\scripts\save-token.ps1'
$installScript = Join-Path $repoRoot 'install.ps1'
$extId = 'mmlmfjhmonkocbjadbfplnigmagldckm'
$targetUserKey = [Text.Encoding]::ASCII.GetBytes("_chrome-extension://$extId") + [byte[]](0x00, 0x01) + [Text.Encoding]::ASCII.GetBytes('auth-token')
$siblingUserKey = [Text.Encoding]::ASCII.GetBytes("_chrome-extension://$extId") + [byte[]](0x00, 0x01) + [Text.Encoding]::ASCII.GetBytes('allow-helper')

function Assert-True([bool]$Condition, [string]$Message) {
    if (-not $Condition) {
        throw "ASSERTION FAILED: $Message"
    }
}

function Write-Varint64([IO.MemoryStream]$Stream, [uint64]$Value) {
    [uint64]$v = $Value
    while ($v -ge 0x80) {
        $Stream.WriteByte([byte](($v -band 0x7F) -bor 0x80))
        $v = $v -shr 7
    }
    $Stream.WriteByte([byte]$v)
}

function New-InternalKey([byte[]]$UserKey, [uint64]$Seq, [byte]$ValueType) {
    $ik = [byte[]]::new($UserKey.Length + 8)
    [Array]::Copy($UserKey, 0, $ik, 0, $UserKey.Length)
    [uint64]$tag = ($Seq -shl 8) -bor ([uint64]$ValueType)
    $tagBytes = [BitConverter]::GetBytes($tag)
    [Array]::Copy($tagBytes, 0, $ik, $UserKey.Length, 8)
    return ,$ik
}

function Compress-SnappyWithBackref([byte[]]$Raw) {
    # Produces a valid Snappy stream exercising both literals (tag 0x00) and a 2-byte offset
    # copy back-reference (tag 0x02) when a repeated 4+ byte substring exists (e.g. "0000" or "\x00\x00\x00\x00").
    $out = [IO.MemoryStream]::new()
    Write-Varint64 $out ([uint64]$Raw.Length)

    # Find a 4-byte sequence appearing twice to emit a real Snappy copy-2 record; otherwise emit pure literal.
    [int]$copyPos = -1
    [int]$copyOff = 0
    for ($i = 4; $i -le $Raw.Length - 4; $i++) {
        for ($j = 0; $j -le $i - 4; $j++) {
            if ($Raw[$i] -eq $Raw[$j] -and $Raw[$i + 1] -eq $Raw[$j + 1] -and $Raw[$i + 2] -eq $Raw[$j + 2] -and $Raw[$i + 3] -eq $Raw[$j + 3]) {
                $copyPos = $i
                $copyOff = $i - $j
                break
            }
        }
        if ($copyPos -ge 0) { break }
    }

    function Emit-SnappyLiteral([IO.MemoryStream]$Dst, [byte[]]$Buf, [int]$Start, [int]$Len) {
        if ($Len -le 0) { return }
        [int]$lm1 = $Len - 1
        if ($lm1 -lt 60) {
            $Dst.WriteByte([byte]($lm1 -shl 2))
        } elseif ($lm1 -le 0xFF) {
            $Dst.WriteByte([byte](60 -shl 2))
            $Dst.WriteByte([byte]$lm1)
        } else {
            $Dst.WriteByte([byte](61 -shl 2))
            $Dst.WriteByte([byte]($lm1 -band 0xFF))
            $Dst.WriteByte([byte](($lm1 -shr 8) -band 0xFF))
        }
        $Dst.Write($Buf, $Start, $Len)
    }

    if ($copyPos -lt 0) {
        Emit-SnappyLiteral $out $Raw 0 $Raw.Length
    } else {
        Emit-SnappyLiteral $out $Raw 0 $copyPos
        # Copy-2 tag: length = 4 -> ((4 - 1) << 2) | 2 = 14
        $out.WriteByte([byte](((4 - 1) -shl 2) -bor 2))
        $out.WriteByte([byte]($copyOff -band 0xFF))
        $out.WriteByte([byte](($copyOff -shr 8) -band 0xFF))
        Emit-SnappyLiteral $out $Raw ($copyPos + 4) ($Raw.Length - ($copyPos + 4))
    }
    return ,($out.ToArray())
}

function New-SstBlockBytes([array]$Entries, [bool]$UsePrefixCompression = $true) {
    $ms = [IO.MemoryStream]::new()
    $prevKey = [byte[]]::new(0)
    foreach ($e in $Entries) {
        [byte[]]$ik = $e.InternalKey
        [byte[]]$val = $e.Value
        [int]$shared = 0
        if ($UsePrefixCompression -and $prevKey.Length -gt 0) {
            [int]$lim = [Math]::Min($prevKey.Length, $ik.Length)
            while ($shared -lt $lim -and $prevKey[$shared] -eq $ik[$shared]) {
                $shared++
            }
        }
        [int]$nonShared = $ik.Length - $shared
        Write-Varint64 $ms ([uint64]$shared)
        Write-Varint64 $ms ([uint64]$nonShared)
        Write-Varint64 $ms ([uint64]$val.Length)
        $ms.Write($ik, $shared, $nonShared)
        if ($val.Length -gt 0) {
            $ms.Write($val, 0, $val.Length)
        }
        $prevKey = $ik
    }
    # Single restart point at offset 0 + num_restarts = 1
    $ms.Write([BitConverter]::GetBytes([uint32]0), 0, 4)
    $ms.Write([BitConverter]::GetBytes([uint32]1), 0, 4)
    return ,($ms.ToArray())
}

function Write-SyntheticLdbFile([string]$Path, [array]$Entries, [bool]$SnappyCompress = $false, [datetime]$LastWriteTime) {
    # Entries must be sorted in LevelDB InternalKey order (user_key asc, seq desc)
    $fileMs = [IO.MemoryStream]::new()

    $rawDataBlock = New-SstBlockBytes $Entries $true
    $storedDataBlock = if ($SnappyCompress) { Compress-SnappyWithBackref $rawDataBlock } else { $rawDataBlock }
    [uint64]$dataOffset = 0
    [uint64]$dataSize = [uint64]$storedDataBlock.Length
    $fileMs.Write($storedDataBlock, 0, $storedDataBlock.Length)
    $fileMs.WriteByte([byte]$(if ($SnappyCompress) { 1 } else { 0 }))
    $fileMs.Write([byte[]](0, 0, 0, 0), 0, 4) # 4B CRC placeholder

    # MetaIndex empty block
    $metaRaw = New-SstBlockBytes @() $false
    [uint64]$metaOffset = [uint64]$fileMs.Position
    [uint64]$metaSize = [uint64]$metaRaw.Length
    $fileMs.Write($metaRaw, 0, $metaRaw.Length)
    $fileMs.WriteByte(0)
    $fileMs.Write([byte[]](0, 0, 0, 0), 0, 4)

    # Index block pointing to data block using last entry's InternalKey (or max separator)
    $handleMs = [IO.MemoryStream]::new()
    Write-Varint64 $handleMs $dataOffset
    Write-Varint64 $handleMs $dataSize
    $lastIk = $Entries[$Entries.Count - 1].InternalKey
    $idxEntries = @(@{ InternalKey = $lastIk; Value = $handleMs.ToArray() })
    $idxRaw = New-SstBlockBytes $idxEntries $false
    $storedIdx = if ($SnappyCompress) { Compress-SnappyWithBackref $idxRaw } else { $idxRaw }
    [uint64]$idxOffset = [uint64]$fileMs.Position
    [uint64]$idxSize = [uint64]$storedIdx.Length
    $fileMs.Write($storedIdx, 0, $storedIdx.Length)
    $fileMs.WriteByte([byte]$(if ($SnappyCompress) { 1 } else { 0 }))
    $fileMs.Write([byte[]](0, 0, 0, 0), 0, 4)

    # 48-byte LevelDB Table Footer
    $footerMs = [IO.MemoryStream]::new()
    Write-Varint64 $footerMs $metaOffset
    Write-Varint64 $footerMs $metaSize
    Write-Varint64 $footerMs $idxOffset
    Write-Varint64 $footerMs $idxSize
    while ($footerMs.Length -lt 40) { $footerMs.WriteByte(0) }
    $magic = [byte[]](0x57, 0xFB, 0x80, 0x8B, 0x24, 0x75, 0x47, 0xDB)
    $footerMs.Write($magic, 0, 8)
    $footerBytes = $footerMs.ToArray()
    $fileMs.Write($footerBytes, 0, 48)

    [IO.File]::WriteAllBytes($Path, $fileMs.ToArray())
    if ($LastWriteTime) {
        (Get-Item -LiteralPath $Path).LastWriteTime = $LastWriteTime
    }
}

function New-WriteBatchBytes([uint64]$StartSeq, [array]$Records) {
    $ms = [IO.MemoryStream]::new()
    $ms.Write([BitConverter]::GetBytes($StartSeq), 0, 8)
    $ms.Write([BitConverter]::GetBytes([uint32]$Records.Count), 0, 4)
    foreach ($r in $Records) {
        [byte]$vt = $r.ValueType
        [byte[]]$k = $r.UserKey
        $ms.WriteByte($vt)
        Write-Varint64 $ms ([uint64]$k.Length)
        $ms.Write($k, 0, $k.Length)
        if ($vt -eq 1) {
            [byte[]]$v = $r.Value
            Write-Varint64 $ms ([uint64]$v.Length)
            $ms.Write($v, 0, $v.Length)
        }
    }
    return ,($ms.ToArray())
}

function Write-WalRecord([IO.MemoryStream]$Wal, [byte]$RecType, [byte[]]$Payload, [int]$Offset, [int]$Len) {
    $Wal.Write([byte[]](0, 0, 0, 0), 0, 4) # 4B CRC placeholder
    $Wal.WriteByte([byte]($Len -band 0xFF))
    $Wal.WriteByte([byte](($Len -shr 8) -band 0xFF))
    $Wal.WriteByte($RecType)
    if ($Len -gt 0) {
        $Wal.Write($Payload, $Offset, $Len)
    }
}

function Write-SyntheticWalFile([string]$Path, [array]$Batches, [bool]$FragmentLastBatch = $false, [datetime]$LastWriteTime) {
    $wal = [IO.MemoryStream]::new()
    for ($i = 0; $i -lt $Batches.Count; $i++) {
        [byte[]]$wb = $Batches[$i]
        if ($FragmentLastBatch -and $i -eq ($Batches.Count - 1) -and $wb.Length -ge 20) {
            # Split across FIRST (2), MIDDLE (3), LAST (4) physical records
            [int]$p1 = 7
            [int]$p2 = 8
            [int]$p3 = $wb.Length - $p1 - $p2
            Write-WalRecord $wal 2 $wb 0 $p1
            Write-WalRecord $wal 3 $wb $p1 $p2
            Write-WalRecord $wal 4 $wb ($p1 + $p2) $p3
        } else {
            Write-WalRecord $wal 1 $wb 0 $wb.Length
        }
    }
    [IO.File]::WriteAllBytes($Path, $wal.ToArray())
    if ($LastWriteTime) {
        (Get-Item -LiteralPath $Path).LastWriteTime = $LastWriteTime
    }
}

function New-TokenValueBytes([string]$TokenAscii) {
    return ,([byte[]](0x01) + [Text.Encoding]::ASCII.GetBytes($TokenAscii))
}

function Read-DecryptedToken([string]$DpapiPath) {
    $encBlob = [IO.File]::ReadAllBytes($DpapiPath)
    $raw = [Security.Cryptography.ProtectedData]::Unprotect($encBlob, $null, 'CurrentUser')
    return [Text.Encoding]::UTF8.GetString($raw)
}

$tempRoot = Join-Path $env:TEMP ("agy-test-save-token-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null

try {
    $tok100 = 'tok_seq0100_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' # 43 chars
    $tok050 = 'tok_seq0050_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ' # 43 chars
    $tok250 = 'tok_seq0250_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' # 43 chars
    $tok400 = 'tok_seq0400_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC' # 43 chars
    $tokP1  = 'tok_prof001_DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' # 43 chars
    Assert-True ($tok100.Length -eq 43 -and $tok250.Length -eq 43 -and $tok400.Length -eq 43) 'Synthetic token lengths must be 43'

    $now = Get-Date

    # =========================================================================
    # Test 1a: Compaction mtime inversion (.ldb seq=100 NEWER mtime vs .log seq=250 OLDER mtime)
    # Also includes sibling prefix-compressed key and older seq=50 in the Snappy-compressed .ldb!
    # =========================================================================
    $ud1 = Join-Path $tempRoot 'case1a\User Data'
    $ldbDir1 = Join-Path $ud1 'Default\Local Storage\leveldb'
    $out1 = Join-Path $tempRoot 'case1a\out'
    New-Item -ItemType Directory -Force -Path $ldbDir1 | Out-Null

    Write-SyntheticLdbFile -Path (Join-Path $ldbDir1 '000099.ldb') -SnappyCompress $true -LastWriteTime $now -Entries @(
        @{ InternalKey = (New-InternalKey $siblingUserKey 90 1); Value = ([byte[]](0x01, 0x74, 0x72, 0x75, 0x65)) },
        @{ InternalKey = (New-InternalKey $targetUserKey 100 1); Value = (New-TokenValueBytes $tok100) },
        @{ InternalKey = (New-InternalKey $targetUserKey 50 1);  Value = (New-TokenValueBytes $tok050) }
    )

    $wb250 = New-WriteBatchBytes -StartSeq 249 -Records @(
        @{ ValueType = 1; UserKey = $siblingUserKey; Value = ([byte[]](0x01, 0x31)) }, # seq 249
        @{ ValueType = 1; UserKey = $targetUserKey;  Value = (New-TokenValueBytes $tok250) } # seq 250
    )
    Write-SyntheticWalFile -Path (Join-Path $ldbDir1 '000040.log') -Batches (,$wb250) -LastWriteTime ($now.AddMinutes(-20))

    $res1 = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $saveTokenScript -ChromeUserDataDir $ud1 -OutDir $out1 2>&1 | Out-String).Trim()
    Assert-True ($LASTEXITCODE -eq 0) "Test 1a exit code expected 0, got $LASTEXITCODE ($res1)"
    Assert-True ((Read-DecryptedToken (Join-Path $out1 'token.dpapi')) -eq $tok250) 'Test 1a must pick seq=250 from .log over newer-mtime compacted .ldb seq=100'
    Write-Host '[PASS] Test 1a: .log WriteBatch seq=250 beats newer-mtime Snappy .ldb seq=100'

    # =========================================================================
    # Test 1b: Two .ldb SSTables (older-mtime L0 .ldb seq=250 vs newer-mtime L2 .ldb seq=100)
    # =========================================================================
    $ud1b = Join-Path $tempRoot 'case1b\User Data'
    $ldbDir1b = Join-Path $ud1b 'Default\Local Storage\leveldb'
    $out1b = Join-Path $tempRoot 'case1b\out'
    New-Item -ItemType Directory -Force -Path $ldbDir1b | Out-Null

    Write-SyntheticLdbFile -Path (Join-Path $ldbDir1b '000010.ldb') -SnappyCompress $false -LastWriteTime ($now.AddHours(-2)) -Entries @(
        @{ InternalKey = (New-InternalKey $targetUserKey 250 1); Value = (New-TokenValueBytes $tok250) }
    )
    Write-SyntheticLdbFile -Path (Join-Path $ldbDir1b '000088.ldb') -SnappyCompress $true -LastWriteTime $now -Entries @(
        @{ InternalKey = (New-InternalKey $targetUserKey 100 1); Value = (New-TokenValueBytes $tok100) }
    )

    $res1b = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $saveTokenScript -ChromeUserDataDir $ud1b -OutDir $out1b 2>&1 | Out-String).Trim()
    Assert-True ($LASTEXITCODE -eq 0) "Test 1b exit code expected 0, got $LASTEXITCODE"
    Assert-True ((Read-DecryptedToken (Join-Path $out1b 'token.dpapi')) -eq $tok250) 'Test 1b must pick L0 .ldb seq=250 over newer-mtime L2 .ldb seq=100'
    Write-Host '[PASS] Test 1b: older-mtime L0 .ldb seq=250 beats newer-mtime L2 .ldb seq=100'

    # =========================================================================
    # Test 2a & 2b: Deletion tombstone (valueType=0x00, seq=300) after seq=250 -> NOT FOUND (exit 1)
    # Plus Test 2c: Falls back to Profile 1 when Default's highest seq is a deletion tombstone!
    # =========================================================================
    $wbDel300 = New-WriteBatchBytes -StartSeq 300 -Records @(
        @{ ValueType = 0; UserKey = $targetUserKey }
    )
    Write-SyntheticWalFile -Path (Join-Path $ldbDir1b '000089.log') -Batches (,$wbDel300) -LastWriteTime ($now.AddMinutes(-5))
    $out2a = Join-Path $tempRoot 'case2a\out'

    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $res2a = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $saveTokenScript -ChromeUserDataDir $ud1b -OutDir $out2a 2>&1 | Out-String).Trim()
    $code2a = $LASTEXITCODE
    $ErrorActionPreference = $eap

    Assert-True ($code2a -eq 1) "Test 2a expected exit code 1 on WAL tombstone seq=300, got $code2a"
    Assert-True ($res2a -match '^NOT FOUND:') "Test 2a expected NOT FOUND output, got: $res2a"
    Assert-True (-not (Test-Path (Join-Path $out2a 'token.dpapi'))) 'Test 2a must not write token.dpapi when token is deleted'
    Write-Host '[PASS] Test 2a: WAL deletion tombstone (seq=300) invalidates seq=250 (exit 1 NOT FOUND)'

    # Test 2b: Tombstone compacted into .ldb SSTable (valueType=0x00, seq=300)
    Remove-Item -LiteralPath (Join-Path $ldbDir1b '000089.log') -Force
    Write-SyntheticLdbFile -Path (Join-Path $ldbDir1b '000090.ldb') -SnappyCompress $true -LastWriteTime ($now.AddMinutes(-30)) -Entries @(
        @{ InternalKey = (New-InternalKey $targetUserKey 300 0); Value = ([byte[]]::new(0)) }
    )
    $ErrorActionPreference = 'Continue'
    $res2b = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $saveTokenScript -ChromeUserDataDir $ud1b -OutDir $out2a 2>&1 | Out-String).Trim()
    $code2b = $LASTEXITCODE
    $ErrorActionPreference = $eap
    Assert-True ($code2b -eq 1 -and ($res2b -match '^NOT FOUND:')) 'Test 2b expected SSTable tombstone seq=300 to exit 1 NOT FOUND'
    Write-Host '[PASS] Test 2b: SSTable deletion tombstone (seq=300) invalidates seq=250 (exit 1 NOT FOUND)'

    # Test 2c: Profile 1 live token is chosen when Default profile has deletion tombstone at seq=300
    $prof1Dir = Join-Path $ud1b 'Profile 1\Local Storage\leveldb'
    New-Item -ItemType Directory -Force -Path $prof1Dir | Out-Null
    Write-SyntheticLdbFile -Path (Join-Path $prof1Dir '000005.ldb') -SnappyCompress $false -LastWriteTime $now -Entries @(
        @{ InternalKey = (New-InternalKey $targetUserKey 42 1); Value = (New-TokenValueBytes $tokP1) }
    )
    $out2c = Join-Path $tempRoot 'case2c\out'
    $res2c = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $saveTokenScript -ChromeUserDataDir $ud1b -OutDir $out2c 2>&1 | Out-String).Trim()
    Assert-True ($LASTEXITCODE -eq 0) 'Test 2c expected exit 0 via Profile 1 fallback'
    Assert-True ((Read-DecryptedToken (Join-Path $out2c 'token.dpapi')) -eq $tokP1) 'Test 2c must pick Profile 1 live token after Default tombstone'
    Write-Host '[PASS] Test 2c: falls back to Profile 1 when Default token has tombstone'

    # =========================================================================
    # Test 3: New value (seq=400, fragmented FIRST/MIDDLE/LAST WAL record) after deletion (seq=300)
    # =========================================================================
    $wb400 = New-WriteBatchBytes -StartSeq 400 -Records @(
        @{ ValueType = 1; UserKey = $targetUserKey; Value = (New-TokenValueBytes $tok400) }
    )
    Write-SyntheticWalFile -Path (Join-Path $ldbDir1b '000091.log') -Batches (,$wb400) -FragmentLastBatch $true -LastWriteTime ($now.AddMinutes(-10))
    $out3 = Join-Path $tempRoot 'case3\out'
    $res3 = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $saveTokenScript -ChromeUserDataDir $ud1b -OutDir $out3 2>&1 | Out-String).Trim()
    Assert-True ($LASTEXITCODE -eq 0) "Test 3 expected exit 0, got $LASTEXITCODE ($res3)"
    Assert-True ((Read-DecryptedToken (Join-Path $out3 'token.dpapi')) -eq $tok400) 'Test 3 must pick seq=400 over seq=300 tombstone'
    Write-Host '[PASS] Test 3: fragmented WAL seq=400 supersedes seq=300 deletion tombstone'

    # =========================================================================
    # Test 4: Real live Chrome User Data smoke check (never prints the token!)
    # =========================================================================
    $realUd = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
    Assert-True (Test-Path -LiteralPath $realUd) 'Live Chrome User Data directory must exist on this PC'
    $liveOut = Join-Path $tempRoot 'live-smoke'
    $resLive = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $saveTokenScript -OutDir $liveOut 2>&1 | Out-String).Trim()
    Assert-True ($LASTEXITCODE -eq 0) "Test 4 live Chrome smoke check expected exit 0, got $LASTEXITCODE"
    Assert-True ($resLive -match '^saved \(profile=[^,]+, length=43, target=') "Test 4 unexpected status line format"
    $liveBlob = [IO.File]::ReadAllBytes((Join-Path $liveOut 'token.dpapi'))
    $liveBytes = [Security.Cryptography.ProtectedData]::Unprotect($liveBlob, $null, 'CurrentUser')
    Assert-True ($liveBytes.Length -eq 43) "Test 4 expected decrypted live token byte length == 43, got $($liveBytes.Length)"
    [Array]::Clear($liveBytes, 0, $liveBytes.Length)
    Remove-Item -LiteralPath $liveOut -Recurse -Force
    Write-Host '[PASS] Test 4: real Chrome User Data smoke check wrote valid 43-byte DPAPI token'

    # =========================================================================
    # Test 5: Isolated temp-ConfigRoot install.ps1 tests (v2.0 direct node.exe + Bug #8a + Bug #8b)
    # =========================================================================
    $cfgRoot = Join-Path $tempRoot 'isolated-gemini-config'
    $plugTarget = Join-Path $cfgRoot 'plugins\my-chrome'
    New-Item -ItemType Directory -Force -Path (Join-Path $plugTarget 'rules\obsolete-dir') | Out-Null
    [IO.File]::WriteAllText((Join-Path $plugTarget 'rules\stale-legacy-rule.md'), 'stale', [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText((Join-Path $plugTarget 'rules\obsolete-dir\old.txt'), 'old', [Text.UTF8Encoding]::new($false))

    # 5a: 0-byte empty mcp_config.json + stale files cleanup + direct node.exe mcp_config.json
    $globalMcp = Join-Path $cfgRoot 'mcp_config.json'
    [IO.File]::WriteAllBytes($globalMcp, [byte[]]::new(0))

    $prevLs = $env:ANTIGRAVITY_LS_ADDRESS
    $env:ANTIGRAVITY_LS_ADDRESS = ''
    try {
        $instOut1 = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installScript -ConfigRoot $cfgRoot -SkipTokenCapture 2>&1 | Out-String).Trim()
        Assert-True ($LASTEXITCODE -eq 0) "Test 5a install.ps1 failed on 0-byte mcp_config.json: $instOut1"
        Assert-True (-not (Test-Path (Join-Path $plugTarget 'rules\stale-legacy-rule.md'))) 'Test 5a Bug #8a: stale file was not removed'
        Assert-True (-not (Test-Path (Join-Path $plugTarget 'rules\obsolete-dir'))) 'Test 5a Bug #8a: stale directory was not removed'

        $installedMcpRaw = [IO.File]::ReadAllText((Join-Path $plugTarget 'mcp_config.json'), [Text.Encoding]::UTF8)
        $installedMcp = $installedMcpRaw | ConvertFrom-Json
        Assert-True ($installedMcp.mcpServers.'my-chrome'.command -match 'node\.exe$') "Test 5a expected direct node.exe command, got $($installedMcp.mcpServers.'my-chrome'.command)"
        Assert-True ($installedMcp.mcpServers.'my-chrome'.args.Count -eq 1 -and $installedMcp.mcpServers.'my-chrome'.args[0] -eq '${PLUGIN_ROOT}/scripts/cursor-proxy.mjs') 'Test 5a expected exact cursor-proxy.mjs arg'

        # 5b: JSONC mcp_config.json with // and /* */ comments, URL strings ("http://..."), trailing commas, and legacy "my-chrome"
        $jsoncContent = @'
{
  // Global Antigravity MCP servers (JSONC)
  "mcpServers": {
    /* Legacy standalone my-chrome entry to be migrated */
    "my-chrome": {
      "command": "powershell.exe",
      "args": ["-File", "C:\\old\\start-mcp.ps1",],
    },
    "keep-server": {
      "url": "http://127.0.0.1:8080/mcp", // preserve // inside string!
    },
  },
}
'@
        [IO.File]::WriteAllText($globalMcp, $jsoncContent, [Text.UTF8Encoding]::new($true)) # include UTF-8 BOM!
        $instOut2 = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installScript -ConfigRoot $cfgRoot -SkipTokenCapture 2>&1 | Out-String).Trim()
        Assert-True ($LASTEXITCODE -eq 0) "Test 5b install.ps1 failed on JSONC mcp_config.json: $instOut2"
        $migratedObj = ([IO.File]::ReadAllText($globalMcp, [Text.Encoding]::UTF8)) | ConvertFrom-Json
        Assert-True ($null -eq $migratedObj.mcpServers.PSObject.Properties['my-chrome']) 'Test 5b legacy my-chrome should be removed from JSONC mcp_config.json'
        Assert-True ($migratedObj.mcpServers.'keep-server'.url -eq 'http://127.0.0.1:8080/mcp') 'Test 5b keep-server URL with // must remain intact'
        Assert-True (@(Get-ChildItem -LiteralPath $cfgRoot -Filter 'mcp_config.json.bak-*').Count -ge 1) 'Test 5b backup file must be created before JSONC rewrite'

        # 5c: JSONC without "my-chrome" is skipped completely untouched; malformed JSON with "my-chrome" warns non-fatally (exit 0)
        $noMyChromeJsonc = "// comment`n{ `"mcpServers`": { `"other`": { `"command`": `"node`", } } }"
        [IO.File]::WriteAllText($globalMcp, $noMyChromeJsonc, [Text.UTF8Encoding]::new($false))
        $null = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installScript -ConfigRoot $cfgRoot -SkipTokenCapture 2>&1 | Out-String)
        Assert-True ($LASTEXITCODE -eq 0) 'Test 5c JSONC without my-chrome must exit 0'
        Assert-True (([IO.File]::ReadAllText($globalMcp, [Text.Encoding]::UTF8)) -eq $noMyChromeJsonc) 'Test 5c JSONC without my-chrome must remain byte-for-byte untouched'

        [IO.File]::WriteAllText($globalMcp, '{ "mcpServers": { "my-chrome": BROKEN_JSON', [Text.UTF8Encoding]::new($false))
        $instOut5d = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installScript -ConfigRoot $cfgRoot -SkipTokenCapture 2>&1 | Out-String).Trim()
        Assert-True ($LASTEXITCODE -eq 0) "Test 5c malformed mcp_config.json must not crash install.ps1 (got exit $LASTEXITCODE)"
        Assert-True ($instOut5d -match 'skipped migrating') "Test 5c expected non-fatal warning on malformed mcp_config.json"
    } finally {
        $env:ANTIGRAVITY_LS_ADDRESS = $prevLs
    }
    Write-Host '[PASS] Test 5: install.ps1 direct node.exe mcp_config.json + Bug #8a stale cleanup + Bug #8b empty/JSONC migration'

    Write-Host 'ALL TESTS PASSED'
} finally {
    if (Test-Path -LiteralPath $tempRoot) {
        Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
