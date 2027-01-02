<#
.SYNOPSIS
    00_check_env.ps1 — Windows 纯只读环境自检脚本（工具链 / 9008 端口 / Fastboot / 固件与镜像哈希校验）
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\windows\00_check_env.ps1
#>
[CmdletBinding()]
param(
    [switch]$Help
)

$ErrorActionPreference = "Stop"
if ($Help) {
    Write-Host "用法: powershell -ExecutionPolicy Bypass -File .\scripts\windows\00_check_env.ps1"
    exit 0
}

function Get-BundleRoot {
    param([string]$ScriptPath)
    $d = Split-Path -Parent $ScriptPath
    # Support running from scripts\windows\, scripts\, or root directly
    if ((Split-Path -Leaf $d) -ieq "windows") {
        $p1 = Split-Path -Parent $d
        if ((Split-Path -Leaf $p1) -ieq "scripts") {
            return (Split-Path -Parent $p1)
        }
    }
    if ((Split-Path -Leaf $d) -ieq "scripts" -or (Split-Path -Leaf $d) -ieq "scripts_win") {
        return (Split-Path -Parent $d)
    }
    return $d
}

function Get-FileSha256Lower {
    param([string]$Path)
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}

function Resolve-ToolCmd {
    param(
        [string]$EnvName,
        [string[]]$Names,
        [string[]]$ExtraPaths = @()
    )
    $envVal = [Environment]::GetEnvironmentVariable($EnvName)
    if ($envVal -and (Test-Path -LiteralPath $envVal)) { return $envVal }
    foreach ($ep in $ExtraPaths) {
        if ($ep -and (Test-Path -LiteralPath $ep)) { return $ep }
    }
    foreach ($n in $Names) {
        $c = Get-Command $n -ErrorAction SilentlyContinue
        if ($c) { return $c.Source }
    }
    return $null
}

function Resolve-EdlSpec {
    param([string]$Root)
    $bin = Resolve-ToolCmd -EnvName "EDL" -Names @("edl.exe", "edl", "edl.py") -ExtraPaths @(
        (Join-Path $Root "tools\edl.exe"),
        (Join-Path $Root "tools\edl\edl.py")
    )
    if ($bin) {
        if ($bin.EndsWith(".py", [System.StringComparison]::OrdinalIgnoreCase)) {
            $py = Resolve-ToolCmd -EnvName "PYTHON" -Names @("python.exe", "python", "py.exe")
            if ($py) { return @{ Exe = $py; PrefixArgs = @($bin) } }
        }
        return @{ Exe = $bin; PrefixArgs = @() }
    }
    $py = Resolve-ToolCmd -EnvName "PYTHON" -Names @("python.exe", "python")
    if ($py) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        & $py -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('edlclient') else 1)" 2>$null
        $rc = $LASTEXITCODE
        $ErrorActionPreference = $prevEap
        if ($rc -eq 0) {
            return @{ Exe = $py; PrefixArgs = @("-m", "edlclient.edl") }
        }
    }
    return $null
}

function Test-Has9008Device {
    try {
        $devs = Get-CimInstance Win32_PnPEntity -ErrorAction SilentlyContinue |
            Where-Object { $_.DeviceID -match 'VID_05C6&PID_9008' -or $_.Name -match 'QDLoader 9008' }
        return ($null -ne $devs -and @($devs).Count -gt 0)
    } catch {
        return $false
    }
}

$Root = Get-BundleRoot -ScriptPath $MyInvocation.MyCommand.Path
Write-Host "=========================================================="
Write-Host " DBR-W10 Windows 环境自检（纯只读，不写入任何设备数据）"
Write-Host " 工作根目录: $Root"
Write-Host " PowerShell: $($PSVersionTable.PSVersion)"
Write-Host "=========================================================="

Write-Host "`n[1/4] 检测宿主工具链..."
$edlSpec = Resolve-EdlSpec -Root $Root
if ($edlSpec) {
    Write-Host "  [OK]   edl      -> $($edlSpec.Exe) $($edlSpec.PrefixArgs -join ' ')"
} else {
    Write-Host "  [WARN] edl      -> 未找到（仅 9008 备份/解锁/回滚时需要；见 tools\README_Windows.md）"
}

$fb = Resolve-ToolCmd -EnvName "FASTBOOT" -Names @("fastboot.exe", "fastboot") -ExtraPaths @(
    (Join-Path $Root "tools\platform-tools\fastboot.exe")
)
if ($fb) { Write-Host "  [OK]   fastboot -> $fb" } else { Write-Host "  [WARN] fastboot -> 未找到（见 tools\README_Windows.md）" }

$adb = Resolve-ToolCmd -EnvName "ADB" -Names @("adb.exe", "adb") -ExtraPaths @(
    (Join-Path $Root "tools\platform-tools\adb.exe")
)
if ($adb) { Write-Host "  [OK]   adb      -> $adb" } else { Write-Host "  [INFO] adb      -> 未找到（可选）" }

$zstd = Resolve-ToolCmd -EnvName "ZSTD" -Names @("zstd.exe", "zstd") -ExtraPaths @(
    (Join-Path $Root "tools\zstd.exe")
)
$sevenz = Resolve-ToolCmd -EnvName "SEVENZ" -Names @("7z.exe", "7z") -ExtraPaths @(
    "C:\Program Files\7-Zip\7z.exe",
    "C:\Program Files (x86)\7-Zip\7z.exe"
)
if ($zstd) {
    Write-Host "  [OK]   zstd     -> $zstd"
} elseif ($sevenz) {
    Write-Host "  [OK]   7-Zip    -> $sevenz（可用于解压 .simg.zst）"
} else {
    Write-Host "  [WARN] zstd/7z  -> 均未找到（解压 .simg.zst 前请运行: winget install Facebook.Zstandard 或 7zip.7zip）"
}

Write-Host "`n[2/4] 检测 Qualcomm 9008 (VID_05C6&PID_9008) 与 Fastboot 设备..."
if (Test-Has9008Device) {
    Write-Host "  [OK]   已检测到 Qualcomm EDL 9008 设备 (05c6:9008)"
} else {
    Write-Host "  [INFO] 当前未检测到 9008 设备（鸿蒙 4.3 进 9008：插工程线 -> 点重启 -> 灭屏瞬间按住 9008 键 6-10 秒确认不亮起华为 Logo 再松手）"
}
if ($fb) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $fbOut = (& $fb devices 2>$null | Out-String).Trim()
    $ErrorActionPreference = $prevEap
    if ($fbOut) {
        Write-Host "  [OK]   Fastboot 设备:"
        $fbOut -split "`n" | ForEach-Object { Write-Host "         $_" }
    } else {
        Write-Host "  [INFO] 当前未检测到 Fastboot 设备"
    }
}

Write-Host "`n[3/4] 校验 firmware\ 9008 引导文件（如已自行放置）..."
$fwChecks = @(
    @{ Rel = "firmware\dbyprog_emmc_firehose"; Sizes = @(697648, 697840); Shas = @("a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d", "a7c79dc1df847dacfb797d488f48d8655b8a2ed654f79b15293dcec68f8ac9d6") },
    @{ Rel = "firmware\abl_hw865870unlock.elf"; Sizes = @(602112); Shas = @("552e96d2565627563b7f2b072f720efd048abdf11fa050959aec55e7d3f0b79d") }
)
foreach ($item in $fwChecks) {
    $full = Join-Path $Root $item.Rel
    if (Test-Path -LiteralPath $full) {
        $sz = (Get-Item -LiteralPath $full).Length
        $sha = Get-FileSha256Lower -Path $full
        if (($item.Sizes -contains $sz) -and ($item.Shas -contains $sha)) {
            Write-Host "  [OK]   $($item.Rel) ($sz B, SHA-256 匹配)"
        } else {
            Write-Host "  [FAIL] $($item.Rel) 校验不匹配! 实际: $sz B / $sha" -ForegroundColor Red
        }
    } else {
        Write-Host "  [INFO] 尚未放置 $($item.Rel)（需自备，见 firmware\README.txt）"
    }
}

Write-Host "`n[4/4] 校验 Release / 镜像哈希清单（SHA256SUMS-v1.1.2.txt / v1.1.1 / v1.1.0 / SHA256SUMS.txt）..."
$shaFile = $null
foreach ($cand in @(
    (Join-Path $Root "release-v1.1.2\SHA256SUMS-v1.1.2.txt"),
    (Join-Path $Root "SHA256SUMS-v1.1.2.txt"),
    (Join-Path $Root "release-v1.1.1\SHA256SUMS-v1.1.1.txt"),
    (Join-Path $Root "SHA256SUMS-v1.1.1.txt"),
    (Join-Path $Root "release-v1.1.0\SHA256SUMS-v1.1.0.txt"),
    (Join-Path $Root "SHA256SUMS-v1.1.0.txt"),
    (Join-Path $Root "SHA256SUMS.txt")
)) {
    if (Test-Path -LiteralPath $cand) { $shaFile = $cand; break }
}
if ($shaFile) {
    $shaBaseDir = Split-Path -Parent $shaFile
    Write-Host "  使用清单: $shaFile"
    $okCnt = 0; $missCnt = 0; $failCnt = 0
    foreach ($line in (Get-Content -LiteralPath $shaFile -Encoding UTF8)) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+(.+?)\s*$') {
            $expect = $Matches[1].ToLowerInvariant()
            $rel = $Matches[2].Trim() -replace '/', '\'
            $fp = Join-Path $shaBaseDir $rel
            if (-not (Test-Path -LiteralPath $fp)) {
                Write-Host "  [MISS] $rel"
                $missCnt++
                continue
            }
            $actual = Get-FileSha256Lower -Path $fp
            if ($actual -eq $expect) {
                Write-Host "  [OK]   $rel"
                $okCnt++
            } else {
                Write-Host "  [FAIL] $rel (期望 $expect 实际 $actual)" -ForegroundColor Red
                $failCnt++
            }
        }
    }
    Write-Host "  汇总: 通过 $okCnt, 缺失 $missCnt, 失败 $failCnt"
    if ($failCnt -gt 0) { exit 1 }
} else {
    Write-Host "  [INFO] 未找到 release-v1.1.0\SHA256SUMS-v1.1.0.txt 或根目录 SHA256SUMS.txt"
}

Write-Host "`n自检完成。"
