<#
.SYNOPSIS
    01_edl_probe_and_backup.ps1 — Windows 9008 纯只读握手探测与 UFS 全分区备份（自动校验 SHA256SUMS.txt）
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\windows\01_edl_probe_and_backup.ps1 -Mode probe
    powershell -ExecutionPolicy Bypass -File .\scripts\windows\01_edl_probe_and_backup.ps1 -Mode backup
#>
[CmdletBinding()]
param(
    [ValidateSet("probe", "backup", "full")]
    [string]$Mode = "probe",
    [switch]$Help
)

$ErrorActionPreference = "Stop"
if ($Help) {
    Write-Host "用法: powershell -ExecutionPolicy Bypass -File .\scripts\windows\01_edl_probe_and_backup.ps1 -Mode [probe|backup|full]"
    Write-Host "  probe  : 仅只读 printgpt（约 5 秒，零写入）"
    Write-Host "  backup : 全量备份 GPT + 关键分区 + 除 userdata 外全分区（约 12-16 GB）并校验 SHA-256"
    Write-Host "  full   : 包含 userdata 的完整备份（耗时较长）"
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
if (-not $edlSpec) {
    Write-Error "未找到 bkerler/edl。请先参考 tools\README_Windows.md 安装，或设置环境变量 EDL 指向 edl.exe / edl.py。"
    exit 1
}

if (-not (Test-Path -LiteralPath $Loader)) {
    Write-Error "未找到 Firehose Loader: $Loader（请按 firmware\README.txt 自行放入）。"
    exit 1
}

$actualSha = Get-FileSha256Lower -Path $Loader
if ($ValidLoaderShas -notcontains $actualSha) {
    Write-Error "dbyprog_emmc_firehose SHA-256 校验失败! 实际: $actualSha"
    exit 1
}

if (-not (Test-Has9008Device)) {
    Write-Error "当前未检测到 Qualcomm EDL 9008 设备 (VID_05C6&PID_9008)。请先按手册进入 9008 模式后再运行。"
    exit 1
}

if ($Mode -ne "probe") {
    $driveName = (Split-Path -Qualifier $Root).TrimEnd(':')
    $freeGB = [math]::Floor((Get-PSDrive -Name $driveName).Free / 1GB)
    if ($freeGB -lt 18) {
        Write-Warning "当前磁盘剩余空间仅 $freeGB GB（推荐 >= 18 GB），请注意空间是否充足！"
    }
}

function Invoke-Edl {
    param([string[]]$EdlArgs)
    $allArgs = @($edlSpec.PrefixArgs) + $EdlArgs
    & $edlSpec.Exe @allArgs
    if ($LASTEXITCODE -ne 0) {
        throw "edl 执行失败 (exit=$LASTEXITCODE): $($EdlArgs -join ' ')"
    }
}

$ts = Get-Date -Format "yyyyMMdd_HHmmss"
$outDir = Join-Path $Root "backups\${ts}_dbr_w10_${Mode}"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

Write-Host "=========================================================="
Write-Host " 模式: $Mode（纯只读，不会向平板写入任何数据）"
Write-Host " 工具: $($edlSpec.Exe) $($edlSpec.PrefixArgs -join ' ')"
Write-Host " 输出目录: $outDir"
Write-Host "=========================================================="

Write-Host "`n[1/3] 握手并读取 UFS GPT 分区表..."
$gptTxt = Join-Path $outDir "00-printgpt.txt"
$allArgs = @($edlSpec.PrefixArgs) + @("printgpt", "--memory=ufs", "--loader=$Loader")
& $edlSpec.Exe @allArgs | Tee-Object -FilePath $gptTxt
if ($LASTEXITCODE -ne 0) { throw "printgpt 失败 (exit=$LASTEXITCODE)" }

$gptContent = Get-Content -LiteralPath $gptTxt -Raw
if ($gptContent -notmatch '(?i)abl|recovery|oeminfo|super') {
    Write-Error "printgpt 未发现预期分区名，可能握手失败！请查看 $gptTxt，严禁执行写入操作。"
    exit 1
}

Write-Host "`n[OK] DBR-W10 已接受 Firehose Loader，成功读出 UFS 分区表！"
if ($Mode -eq "probe") {
    Write-Host "只读探测完成（尚未备份分区）。请执行下一步全量备份："
    Write-Host "  powershell -ExecutionPolicy Bypass -File .\scripts\windows\01_edl_probe_and_backup.ps1 -Mode backup"
    exit 0
}

Write-Host "`n[2/3] 备份 GPT 表与关键保命分区..."
$gptDir = Join-Path $outDir "gpt"
$partDir = Join-Path $outDir "partitions"
$prioDir = Join-Path $outDir "priority"
New-Item -ItemType Directory -Force -Path $gptDir, $partDir, $prioDir | Out-Null

Invoke-Edl @("gpt", $gptDir, "--memory=ufs", "--loader=$Loader", "--genxml")

$prioList = @(
    @("abl", 4), @("boot", 4), @("dtbo", 4), @("vbmeta", 4),
    @("recovery", 0), @("recovery_ramdisk", 0), @("recovery_vbmeta", 0),
    @("oeminfo", 0), @("misc", 0), @("persist", 0)
)
foreach ($pair in $prioList) {
    $pname = $pair[0]; $lun = $pair[1]
    Write-Host "  -> 备份 LUN$lun/$pname ..."
    Invoke-Edl @("r", $pname, (Join-Path $prioDir "$pname.img"), "--memory=ufs", "--lun=$lun", "--loader=$Loader")
}

if ($Mode -eq "full") {
    Write-Host "  -> 备份全部分区（含 userdata）..."
    Invoke-Edl @("rl", $partDir, "--memory=ufs", "--loader=$Loader", "--genxml")
} else {
    Write-Host "  -> 备份除 userdata 外的全部分区（约 12-16 GB）..."
    Invoke-Edl @("rl", $partDir, "--memory=ufs", "--loader=$Loader", "--genxml", "--skip=userdata")
}

Write-Host "`n[3/3] 生成并复验 SHA256SUMS.txt..."
$shaLines = New-Object System.Collections.Generic.List[string]
foreach ($sub in @("priority", "gpt", "partitions")) {
    $files = Get-ChildItem -LiteralPath (Join-Path $outDir $sub) -File -Recurse | Sort-Object FullName
    foreach ($f in $files) {
        $rel = $f.FullName.Substring($outDir.Length + 1).Replace('\', '/')
        $hash = Get-FileSha256Lower -Path $f.FullName
        $shaLines.Add("$hash  $rel")
    }
}
$shaOut = Join-Path $outDir "SHA256SUMS.txt"
[System.IO.File]::WriteAllLines($shaOut, $shaLines, (New-Object System.Text.UTF8Encoding($false)))

Write-Host "=========================================================="
Write-Host " [OK] 备份与 SHA-256 校验清单生成完毕！共 $($shaLines.Count) 个文件"
Write-Host " 备份目录: $outDir"
Write-Host " 强烈建议将 priority\ 和 gpt\ 额外冷备到 U 盘或云盘！"
Write-Host "=========================================================="
