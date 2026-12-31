<#
.SYNOPSIS
    99_edl_restore_harmonyos.ps1 — Windows 9008 一键写回原厂引导分区恢复 HarmonyOS
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\windows\99_edl_restore_harmonyos.ps1 -BackupDir .\backups\20261229_dbr_w10_backup
#>
[CmdletBinding()]
param(
    [string]$BackupDir = "",
    [switch]$Help
)

$ErrorActionPreference = "Stop"
if ($Help -or -not $BackupDir) {
    Write-Host "用法: powershell -ExecutionPolicy Bypass -File .\scripts\windows\99_edl_restore_harmonyos.ps1 -BackupDir <备份目录>"
    Write-Host "说明: 写回本机原厂 abl (LUN4)、recovery / recovery_vbmeta / misc (LUN0)；原厂 boot 全程未改动。"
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
$Loader = Join-Path $Root "firmware\dbyprog_emmc_firehose"
$ValidLoaderShas = @(
    "a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d",
    "a7c79dc1df847dacfb797d488f48d8655b8a2ed654f79b15293dcec68f8ac9d6"
)

$edlSpec = Resolve-EdlSpec -Root $Root
if (-not $edlSpec) { Write-Error "未找到 bkerler/edl，见 tools\README_Windows.md。"; exit 1 }
if (-not (Test-Path -LiteralPath $Loader)) { Write-Error "未找到 Firehose Loader: $Loader"; exit 1 }
if ($ValidLoaderShas -notcontains (Get-FileSha256Lower -Path $Loader)) {
    Write-Error "dbyprog_emmc_firehose SHA-256 校验失败，终止回滚！"
    exit 1
}

$prioDir = Join-Path $BackupDir "priority"
$ablBak = Join-Path $prioDir "abl.img"
$recBak = Join-Path $prioDir "recovery.img"
$rvbmBak = Join-Path $prioDir "recovery_vbmeta.img"
$miscBak = Join-Path $prioDir "misc.img"

foreach ($f in @($ablBak, $recBak, $rvbmBak)) {
    if (-not (Test-Path -LiteralPath $f)) { Write-Error "缺少必需原厂备份文件: $f"; exit 1 }
}

$shaFile = Join-Path $BackupDir "SHA256SUMS.txt"
if (Test-Path -LiteralPath $shaFile) {
    Write-Host "正在校验原厂备份 SHA-256..."
    foreach ($line in (Get-Content -LiteralPath $shaFile -Encoding UTF8)) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+(priority/(abl|recovery|recovery_vbmeta|misc)\.img)\s*$') {
            $expect = $Matches[1].ToLowerInvariant()
            $rel = $Matches[2] -replace '/', '\'
            $fp = Join-Path $BackupDir $rel
            if (Test-Path -LiteralPath $fp) {
                $actual = Get-FileSha256Lower -Path $fp
                if ($actual -ne $expect) { Write-Error "备份校验失败: $rel"; exit 1 }
                Write-Host "  [OK] $rel"
            }
        }
    }
}

if (-not (Test-Has9008Device)) {
    Write-Error "未检测到 Qualcomm 9008 设备 (VID_05C6&PID_9008)，请先进入 9008 模式。"
    exit 1
}

Write-Host "`n=========================================================="
Write-Host " ⚠️  安全提醒：写回分区前请先将华为 M-Pencil 从磁吸充电位取下！"
Write-Host " 即将写回原厂引导分区恢复 HarmonyOS（boot 原厂未动）："
Write-Host "   1) LUN4 / abl             <- $ablBak"
Write-Host "   2) LUN0 / recovery        <- $recBak"
Write-Host "   3) LUN0 / recovery_vbmeta <- $rvbmBak"
if (Test-Path -LiteralPath $miscBak) { Write-Host "   4) LUN0 / misc            <- $miscBak" }
Write-Host "=========================================================="
$confirm = Read-Host "确认这是本机备份且处于 9008 模式，输入大写 YES 继续"
if ($confirm -cne "YES") { Write-Host "已取消。"; exit 0 }

function Invoke-Edl {
    param([string[]]$EdlArgs)
    $allArgs = @($edlSpec.PrefixArgs) + $EdlArgs
    & $edlSpec.Exe @allArgs
    if ($LASTEXITCODE -ne 0) { throw "edl 写入失败: $($EdlArgs -join ' ')" }
}

Invoke-Edl @("w", "abl", $ablBak, "--memory=ufs", "--lun=4", "--loader=$Loader")
Invoke-Edl @("w", "recovery", $recBak, "--memory=ufs", "--lun=0", "--loader=$Loader")
Invoke-Edl @("w", "recovery_vbmeta", $rvbmBak, "--memory=ufs", "--lun=0", "--loader=$Loader")
if (Test-Path -LiteralPath $miscBak) {
    Invoke-Edl @("w", "misc", $miscBak, "--memory=ufs", "--lun=0", "--loader=$Loader")
}

Write-Host "`n[OK] 引导分区已全部写回，正在重置设备..."
Invoke-Edl @("reset", "--memory=ufs", "--loader=$Loader")
Write-Host "如未自动重启，请同时长按「开机键 + 音量-」或长按电源键 15-30 秒。若之前格式化过 userdata，回滚后进原厂 Recovery 恢复出厂设置即可正常进入鸿蒙。"
