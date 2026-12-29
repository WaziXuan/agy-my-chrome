# Reads the Playwright MCP Bridge extension's auth token from Chrome's Local Storage LevelDB
# (honoring 56-bit LevelDB sequence numbers and deletion tombstones across both .log WAL WriteBatches
# and .ldb SSTables) and saves it DPAPI-encrypted (CurrentUser) to token.dpapi in
# %LOCALAPPDATA%\hermes-mcp\playwright. Never prints the token.
[CmdletBinding()]
param(
    [string]$OutDir = (Join-Path $env:LOCALAPPDATA 'hermes-mcp\playwright'),
    [string]$ChromeUserDataDir = (Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$extId = 'mmlmfjhmonkocbjadbfplnigmagldckm'
if (-not (Test-Path -LiteralPath $ChromeUserDataDir)) {
    Write-Output 'NOT FOUND: Chrome User Data directory does not exist on this PC.'
    exit 1
}

function Read-Varint64([byte[]]$Buf, [ref]$Offset, [int]$Limit) {
    [uint64]$result = 0
    [int]$shift = 0
    while ($Offset.Value -lt $Limit -and $shift -le 63) {
        [int]$b = $Buf[$Offset.Value]
        $Offset.Value++
        $result = $result -bor (([uint64]($b -band 0x7F)) -shl $shift)
        if (($b -band 0x80) -eq 0) {
            return $result
        }
        $shift += 7
    }
    throw 'Truncated or overflowed LevelDB varint.'
}

function Compare-BytePrefix([byte[]]$A, [int]$AOffset, [int]$ALen, [byte[]]$B) {
    [int]$min = if ($ALen -lt $B.Length) { $ALen } else { $B.Length }
    for ($i = 0; $i -lt $min; $i++) {
        [int]$ba = $A[$AOffset + $i]
        [int]$bb = $B[$i]
        if ($ba -ne $bb) {
            return ($ba - $bb)
        }
    }
    return ($ALen - $B.Length)
}

function Expand-LevelDbSnappy([byte[]]$Src, [int]$SrcOffset, [int]$SrcLen) {
    [int]$ip = $SrcOffset
    [int]$end = $SrcOffset + $SrcLen
    $ipRef = [ref]$ip
    [int]$uncompLen = [int](Read-Varint64 $Src $ipRef $end)
    if ($uncompLen -lt 0 -or $uncompLen -gt 16777216) {
        throw "Unreasonable Snappy uncompressed size: $uncompLen"
    }
    $ip = $ipRef.Value
    $dst = [byte[]]::new($uncompLen)
    [int]$op = 0
    while ($ip -lt $end) {
        [int]$tag = $Src[$ip]
        $ip++
        [int]$tt = $tag -band 0x03
        if ($tt -eq 0) {
            [int]$lm1 = $tag -shr 2
            if ($lm1 -ge 60) {
                [int]$nb = $lm1 - 59
                if ($ip + $nb -gt $end) { throw 'Truncated Snappy literal length.' }
                $lm1 = 0
                for ($k = 0; $k -lt $nb; $k++) {
                    $lm1 = $lm1 -bor (([int]$Src[$ip]) -shl (8 * $k))
                    $ip++
                }
            }
            [int]$litLen = $lm1 + 1
            if ($ip + $litLen -gt $end -or $op + $litLen -gt $uncompLen) {
                throw 'Snappy literal out of bounds.'
            }
            [Array]::Copy($Src, $ip, $dst, $op, $litLen)
            $ip += $litLen
            $op += $litLen
        } else {
            [int]$cLen = 0
            [int]$cOff = 0
            if ($tt -eq 1) {
                if ($ip -ge $end) { throw 'Truncated Snappy copy-1.' }
                $cLen = (($tag -shr 2) -band 0x07) + 4
                $cOff = (($tag -band 0xE0) -shl 3) -bor ([int]$Src[$ip])
                $ip++
            } elseif ($tt -eq 2) {
                if ($ip + 2 -gt $end) { throw 'Truncated Snappy copy-2.' }
                $cLen = ($tag -shr 2) + 1
                $cOff = ([int]$Src[$ip]) -bor (([int]$Src[$ip + 1]) -shl 8)
                $ip += 2
            } else {
                if ($ip + 4 -gt $end) { throw 'Truncated Snappy copy-4.' }
                $cLen = ($tag -shr 2) + 1
                $cOff = [BitConverter]::ToInt32($Src, $ip)
                $ip += 4
            }
            if ($cOff -le 0 -or $cOff -gt $op -or $op + $cLen -gt $uncompLen) {
                throw 'Invalid Snappy back-reference offset.'
            }
            for ($k = 0; $k -lt $cLen; $k++) {
                $dst[$op] = $dst[$op - $cOff]
                $op++
            }
        }
    }
    if ($op -ne $uncompLen) {
        throw "Snappy length mismatch: expected $uncompLen, got $op"
    }
    return ,$dst
}

function Read-SstBlock([byte[]]$FileBytes, [int]$Offset, [int]$Size) {
    if ($Offset -lt 0 -or $Size -lt 0 -or ($Offset + $Size + 5) -gt $FileBytes.Length) {
        throw 'SSTable block out of range.'
    }
    [int]$ctype = $FileBytes[$Offset + $Size]
    if ($ctype -eq 0) {
        $raw = [byte[]]::new($Size)
        [Array]::Copy($FileBytes, $Offset, $raw, 0, $Size)
        return ,$raw
    } elseif ($ctype -eq 1) {
        return ,(Expand-LevelDbSnappy $FileBytes $Offset $Size)
    } else {
        throw "Unsupported SSTable block compression type: $ctype"
    }
}

function Extract-TokenFromValue([byte[]]$Buf, [int]$ValOffset, [int]$ValLen) {
    if ($ValLen -lt 33 -or $ValLen -gt 256 -or ($ValOffset + $ValLen) -gt $Buf.Length) {
        return $null
    }
    if ($Buf[$ValOffset] -ne 0x01) {
        return $null
    }
    $candidate = [Text.Encoding]::ASCII.GetString($Buf, $ValOffset + 1, $ValLen - 1)
    if ($candidate -match '^[A-Za-z0-9_\-]{32,128}$') {
        return $candidate
    }
    return $null
}

$sstMagic = [byte[]](0x57, 0xFB, 0x80, 0x8B, 0x24, 0x75, 0x47, 0xDB)
$targetKey = [Text.Encoding]::ASCII.GetBytes("_chrome-extension://$extId") + [byte[]](0x00, 0x01) + [Text.Encoding]::ASCII.GetBytes('auth-token')
$extTail = $extId.Substring(16)
$rawNeedle = $extTail + [char]0x00 + [char]0x01 + 'auth-token'
$latin1 = [Text.Encoding]::GetEncoding(28591)
[uint64]$maxReasonableSeq = ([uint64]1 -shl 52)

# Build candidate profile list: last_used first, then Default, then Profile *
$candidates = [System.Collections.Generic.List[string]]::new()
try {
    $localStatePath = Join-Path $ChromeUserDataDir 'Local State'
    if (Test-Path -LiteralPath $localStatePath) {
        $lu = (Get-Content -LiteralPath $localStatePath -Raw -Encoding UTF8 | ConvertFrom-Json).profile.last_used
        if ($lu) { $candidates.Add([string]$lu) }
    }
} catch {}
if (-not $candidates.Contains('Default')) { $candidates.Add('Default') }
Get-ChildItem -LiteralPath $ChromeUserDataDir -Directory -Filter 'Profile *' -ErrorAction SilentlyContinue | ForEach-Object {
    if (-not $candidates.Contains($_.Name)) { $candidates.Add($_.Name) }
}

$found = $null
$foundProf = $null

foreach ($prof in $candidates) {
    $src = Join-Path $ChromeUserDataDir "$prof\Local Storage\leveldb"
    if (-not (Test-Path -LiteralPath $src)) { continue }

    $script:profileHasBest = $false
    $script:profileBestSeq = [uint64]0
    $script:profileBestType = -1
    $script:profileBestToken = $null

    $recordCandidate = {
        param([uint64]$Seq, [int]$VType, [string]$Token)
        if ($VType -eq 1 -and [string]::IsNullOrEmpty($Token)) { return }
        if ($VType -notin 0, 1) { return }
        if ((-not $script:profileHasBest) -or ($Seq -gt $script:profileBestSeq) -or ($Seq -eq $script:profileBestSeq -and $VType -eq 0)) {
            $script:profileHasBest = $true
            $script:profileBestSeq = $Seq
            $script:profileBestType = $VType
            $script:profileBestToken = if ($VType -eq 1) { $Token } else { $null }
        }
    }

    $files = Get-ChildItem -LiteralPath $src -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Extension -in '.log', '.ldb', '.sst' }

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

        $rawStr = $latin1.GetString($bytes)

        if ($f.Extension -eq '.log') {
            if ($rawStr.IndexOf($extTail, [StringComparison]::Ordinal) -lt 0) { continue }

            # Reassemble LevelDB 32 KiB WAL physical blocks into logical WriteBatch records.
            [int]$blockSize = 32768
            [int]$offset = 0
            $fragStream = $null
            $inFragment = $false

            while ($offset -lt $bytes.Length) {
                [int]$blockOffset = $offset % $blockSize
                [int]$remInBlock = $blockSize - $blockOffset
                if ($remInBlock -lt 7) {
                    $offset += $remInBlock
                    continue
                }
                if ($offset + 7 -gt $bytes.Length) { break }

                [int]$recLen = ([int]$bytes[$offset + 4]) -bor (([int]$bytes[$offset + 5]) -shl 8)
                [int]$recType = $bytes[$offset + 6]

                if ($recType -eq 0 -and $recLen -eq 0) {
                    $offset += $remInBlock
                    continue
                }
                if ($recLen -gt ($remInBlock - 7) -or ($offset + 7 + $recLen) -gt $bytes.Length) {
                    break
                }

                [int]$payloadPos = $offset + 7
                $offset += (7 + $recLen)
                $batchBytes = $null

                if ($recType -eq 1) {
                    # kFullType
                    if ($fragStream) { $fragStream.Dispose(); $fragStream = $null }
                    $inFragment = $false
                    $batchBytes = [byte[]]::new($recLen)
                    [Array]::Copy($bytes, $payloadPos, $batchBytes, 0, $recLen)
                } elseif ($recType -eq 2) {
                    # kFirstType
                    if ($fragStream) { $fragStream.Dispose() }
                    $fragStream = [IO.MemoryStream]::new()
                    $fragStream.Write($bytes, $payloadPos, $recLen)
                    $inFragment = $true
                } elseif ($recType -eq 3) {
                    # kMiddleType
                    if ($inFragment -and $fragStream) {
                        $fragStream.Write($bytes, $payloadPos, $recLen)
                    }
                } elseif ($recType -eq 4) {
                    # kLastType
                    if ($inFragment -and $fragStream) {
                        $fragStream.Write($bytes, $payloadPos, $recLen)
                        $batchBytes = $fragStream.ToArray()
                        $fragStream.Dispose()
                        $fragStream = $null
                    }
                    $inFragment = $false
                } else {
                    if ($fragStream) { $fragStream.Dispose(); $fragStream = $null }
                    $inFragment = $false
                }

                if (-not $batchBytes -or $batchBytes.Length -lt 12) { continue }
                if ($latin1.GetString($batchBytes).IndexOf($extTail, [StringComparison]::Ordinal) -lt 0) {
                    continue
                }

                [uint64]$startSeq = [BitConverter]::ToUInt64($batchBytes, 0)
                [uint32]$batchCount = [BitConverter]::ToUInt32($batchBytes, 8)
                [int]$wbPos = 12
                $wbRef = [ref]$wbPos
                [uint64]$entryIdx = 0

                while ($wbRef.Value -lt $batchBytes.Length -and $entryIdx -lt [uint64]$batchCount) {
                    [int]$vtype = $batchBytes[$wbRef.Value]
                    $wbRef.Value++
                    [uint64]$recSeq = $startSeq + $entryIdx
                    $entryIdx++

                    try {
                        if ($vtype -eq 1) {
                            [int]$kLen = [int](Read-Varint64 $batchBytes $wbRef $batchBytes.Length)
                            if ($kLen -lt 0 -or ($wbRef.Value + $kLen) -gt $batchBytes.Length) { break }
                            [int]$kPos = $wbRef.Value
                            $wbRef.Value += $kLen

                            [int]$vLen = [int](Read-Varint64 $batchBytes $wbRef $batchBytes.Length)
                            if ($vLen -lt 0 -or ($wbRef.Value + $vLen) -gt $batchBytes.Length) { break }
                            [int]$vPos = $wbRef.Value
                            $wbRef.Value += $vLen

                            if ((Compare-BytePrefix $batchBytes $kPos $kLen $targetKey) -eq 0) {
                                $tok = Extract-TokenFromValue $batchBytes $vPos $vLen
                                if ($tok) {
                                    & $recordCandidate $recSeq 1 $tok
                                }
                            }
                        } elseif ($vtype -eq 0) {
                            [int]$kLen = [int](Read-Varint64 $batchBytes $wbRef $batchBytes.Length)
                            if ($kLen -lt 0 -or ($wbRef.Value + $kLen) -gt $batchBytes.Length) { break }
                            [int]$kPos = $wbRef.Value
                            $wbRef.Value += $kLen

                            if ((Compare-BytePrefix $batchBytes $kPos $kLen $targetKey) -eq 0) {
                                & $recordCandidate $recSeq 0 $null
                            }
                        } else {
                            break
                        }
                    } catch {
                        break
                    }
                }
            }
            if ($fragStream) { $fragStream.Dispose(); $fragStream = $null }
            continue
        }

        # .ldb / .sst SSTable parsing
        # Fast pre-filter: the 16-char extension ID tail cannot be shared with any other extension's key.
        if ($rawStr.IndexOf($extTail, [StringComparison]::Ordinal) -lt 0) { continue }

        $parsedSst = $false
        if ($bytes.Length -ge 48 -and (Compare-BytePrefix $bytes ($bytes.Length - 8) 8 $sstMagic) -eq 0) {
            try {
                [int]$fp = $bytes.Length - 48
                $fpRef = [ref]$fp
                [int]$footerLimit = $bytes.Length - 8
                $null = Read-Varint64 $bytes $fpRef $footerLimit
                $null = Read-Varint64 $bytes $fpRef $footerLimit
                [int]$idxOff = [int](Read-Varint64 $bytes $fpRef $footerLimit)
                [int]$idxSize = [int](Read-Varint64 $bytes $fpRef $footerLimit)

                $idxBlock = Read-SstBlock $bytes $idxOff $idxSize
                if ($idxBlock.Length -ge 4) {
                    [int]$idxRestarts = [BitConverter]::ToInt32($idxBlock, $idxBlock.Length - 4)
                    [int]$idxEnd = $idxBlock.Length - 4 * (1 + $idxRestarts)
                    if ($idxRestarts -ge 0 -and $idxEnd -ge 0 -and $idxEnd -le $idxBlock.Length) {
                        [int]$ip = 0
                        $ipRef = [ref]$ip
                        $prevIdxKey = [byte[]]::new(0)
                        while ($ipRef.Value -lt $idxEnd) {
                            [int]$sh = [int](Read-Varint64 $idxBlock $ipRef $idxEnd)
                            [int]$nsh = [int](Read-Varint64 $idxBlock $ipRef $idxEnd)
                            [int]$vlen = [int](Read-Varint64 $idxBlock $ipRef $idxEnd)
                            if ($sh -lt 0 -or $nsh -lt 0 -or $vlen -lt 0 -or $sh -gt $prevIdxKey.Length -or ($ipRef.Value + $nsh + $vlen) -gt $idxEnd) {
                                throw 'Corrupt SSTable index entry.'
                            }
                            $curIdxKey = [byte[]]::new($sh + $nsh)
                            if ($sh -gt 0) { [Array]::Copy($prevIdxKey, 0, $curIdxKey, 0, $sh) }
                            [Array]::Copy($idxBlock, $ipRef.Value, $curIdxKey, $sh, $nsh)
                            $ipRef.Value += $nsh
                            [int]$handlePos = $ipRef.Value
                            $ipRef.Value += $vlen
                            $prevIdxKey = $curIdxKey

                            if ($curIdxKey.Length -lt 8) { continue }
                            [int]$idxCmp = Compare-BytePrefix $curIdxKey 0 ($curIdxKey.Length - 8) $targetKey
                            if ($idxCmp -ge 0) {
                                $hpRef = [ref]$handlePos
                                [int]$handleEnd = $handlePos + $vlen
                                [int]$dbOff = [int](Read-Varint64 $idxBlock $hpRef $handleEnd)
                                [int]$dbSize = [int](Read-Varint64 $idxBlock $hpRef $handleEnd)
                                $db = Read-SstBlock $bytes $dbOff $dbSize
                                if ($db.Length -ge 4) {
                                    [int]$dbRestarts = [BitConverter]::ToInt32($db, $db.Length - 4)
                                    [int]$dbEnd = $db.Length - 4 * (1 + $dbRestarts)
                                    [int]$dp = 0
                                    $dpRef = [ref]$dp
                                    $prevDbKey = [byte[]]::new(0)
                                    while ($dpRef.Value -lt $dbEnd) {
                                        [int]$dsh = [int](Read-Varint64 $db $dpRef $dbEnd)
                                        [int]$dnsh = [int](Read-Varint64 $db $dpRef $dbEnd)
                                        [int]$dvlen = [int](Read-Varint64 $db $dpRef $dbEnd)
                                        if ($dsh -lt 0 -or $dnsh -lt 0 -or $dvlen -lt 0 -or $dsh -gt $prevDbKey.Length -or ($dpRef.Value + $dnsh + $dvlen) -gt $dbEnd) {
                                            throw 'Corrupt SSTable data entry.'
                                        }
                                        $curDbKey = [byte[]]::new($dsh + $dnsh)
                                        if ($dsh -gt 0) { [Array]::Copy($prevDbKey, 0, $curDbKey, 0, $dsh) }
                                        [Array]::Copy($db, $dpRef.Value, $curDbKey, $dsh, $dnsh)
                                        $dpRef.Value += $dnsh
                                        [int]$dValPos = $dpRef.Value
                                        $dpRef.Value += $dvlen
                                        $prevDbKey = $curDbKey

                                        if ($curDbKey.Length -lt 8) { continue }
                                        [int]$dbCmp = Compare-BytePrefix $curDbKey 0 ($curDbKey.Length - 8) $targetKey
                                        if ($dbCmp -eq 0) {
                                            [int]$vt = $curDbKey[$curDbKey.Length - 8]
                                            [uint64]$sq = [BitConverter]::ToUInt64($curDbKey, $curDbKey.Length - 8) -shr 8
                                            if ($vt -eq 1) {
                                                $tok = Extract-TokenFromValue $db $dValPos $dvlen
                                                if ($tok) {
                                                    & $recordCandidate $sq 1 $tok
                                                }
                                            } elseif ($vt -eq 0) {
                                                & $recordCandidate $sq 0 $null
                                            }
                                        } elseif ($dbCmp -gt 0) {
                                            break
                                        }
                                    }
                                }
                                if ($idxCmp -gt 0) {
                                    break
                                }
                            }
                        }
                        $parsedSst = $true
                    }
                }
            } catch {
                $parsedSst = $false
            }
        }

        if (-not $parsedSst) {
            # Fallback raw InternalKey scanner for non-standard / headerless .ldb fixtures
            [int]$scanIdx = 0
            while (($hit = $rawStr.IndexOf($rawNeedle, $scanIdx, [StringComparison]::Ordinal)) -ge 0) {
                [int]$tagOff = $hit + $rawNeedle.Length
                $scanIdx = $tagOff
                if ($tagOff + 8 -gt $bytes.Length) { break }
                [int]$vt = $bytes[$tagOff]
                [uint64]$sq = [BitConverter]::ToUInt64($bytes, $tagOff) -shr 8
                if ($vt -in 0, 1 -and $sq -lt $maxReasonableSeq) {
                    if ($vt -eq 1) {
                        [int]$rem = [Math]::Min(160, $bytes.Length - ($tagOff + 8))
                        if ($rem -ge 33) {
                            $slice = $latin1.GetString($bytes, $tagOff + 8, $rem)
                            $m = [regex]::Match($slice, '^[\s\S]{0,8}?\x01([A-Za-z0-9_\-]{32,128})')
                            if ($m.Success) {
                                & $recordCandidate $sq 1 $m.Groups[1].Value
                            }
                        }
                    } else {
                        & $recordCandidate $sq 0 $null
                    }
                }
            }
        }
    }

    if ($script:profileHasBest -and $script:profileBestType -eq 1 -and -not [string]::IsNullOrEmpty($script:profileBestToken)) {
        $found = $script:profileBestToken
        $foundProf = $prof
        break
    }
}

if (-not $found) {
    Write-Output "NOT FOUND: open chrome-extension://$extId/manage.html once in Chrome, then rerun save-token.ps1"
    exit 1
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$blob = [Security.Cryptography.ProtectedData]::Protect(
    [Text.Encoding]::UTF8.GetBytes($found),
    $null,
    'CurrentUser'
)
$dest = Join-Path $OutDir 'token.dpapi'
[IO.File]::WriteAllBytes($dest, $blob)
Write-Output ("saved (profile={0}, length={1}, target={2})" -f $foundProf, $found.Length, $dest)
