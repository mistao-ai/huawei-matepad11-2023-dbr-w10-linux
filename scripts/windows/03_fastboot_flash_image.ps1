<#
.SYNOPSIS
    03_fastboot_flash_image.ps1 — Windows 一键校验并 Fastboot 刷入 reserved3 (FIT) + userdata (Sparse 成品镜像)
.DESCRIPTION
    专为小群/网盘成品镜像设计：
    1) 自动核对 images\ 下 FIT 内核与 Sparse 镜像的 SHA-256；
    2) 自动检查 reserved3 大小 <= 25,165,824 字节（绝不碰 boot/xbl/abl/recovery）；
    3) 自动解压 .simg.zst 得到 .simg 并校验 Android Sparse 魔数头 0xed26ff3a；
    4) 支持 -DryRun 演练；正式写入前必须输入大写 YES 确认。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\windows\03_fastboot_flash_image.ps1 -DryRun
    powershell -ExecutionPolicy Bypass -File .\scripts\windows\03_fastboot_flash_image.ps1
#>
[CmdletBinding()]
param(
    [string]$FitFile = "",
    [switch]$DryRun,
    [switch]$SkipShaCheck,
    [switch]$KernelOnly,
    [switch]$Help
)

$ErrorActionPreference = "Stop"
if ($Help) {
    Write-Host "用法: powershell -ExecutionPolicy Bypass -File .\scripts\windows\03_fastboot_flash_image.ps1 [-FitFile <path>] [-DryRun] [-KernelOnly] [-SkipShaCheck]"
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
$ImgDir = $null
foreach ($cand in @(
    (Join-Path $Root "release-v1.1.2"),
    (Join-Path $Root "release-v1.1.1"),
    (Join-Path $Root "release-v1.1.0"),
    (Join-Path $Root "images"),
    (Join-Path $Root "release-v1.0.4"),
    $Root
)) {
    if (Test-Path -LiteralPath $cand) {
        if ((Test-Path -LiteralPath (Join-Path $cand "dbr-w10-phase3c-s2idle.itb")) -or
            (Test-Path -LiteralPath (Join-Path $cand "dbr-w10-fcam-memfix.itb")) -or
            (Test-Path -LiteralPath (Join-Path $cand "SHA256SUMS-v1.1.2.txt")) -or
            (Test-Path -LiteralPath (Join-Path $cand "SHA256SUMS-v1.1.1.txt")) -or
            (Test-Path -LiteralPath (Join-Path $cand "SHA256SUMS-v1.1.0.txt"))) {
            $ImgDir = $cand
            break
        }
    }
}
if (-not $ImgDir) {
    $ImgDir = Join-Path $Root "release-v1.1.2"
    if (-not (Test-Path -LiteralPath $ImgDir)) { $ImgDir = $Root }
}

$FitV110 = Join-Path $ImgDir "dbr-w10-phase3c-s2idle.itb"
$FitLegacy = Join-Path $ImgDir "dbr-w10-fcam-memfix.itb"
if ($FitFile) {
    $FitPath = $FitFile
} elseif (Test-Path -LiteralPath $FitV110) {
    $FitPath = $FitV110
} elseif (Test-Path -LiteralPath $FitLegacy) {
    $FitPath = $FitLegacy
} else {
    $FitPath = $FitV110
}

$SimgZst = Join-Path $ImgDir "dbr-w10-190-ubuntu26.04-v1.0.4-userdata.simg.zst"
$SimgRaw = Join-Path $ImgDir "dbr-w10-190-ubuntu26.04-v1.0.4-userdata.simg"

$KnownFitShas = @{
    "dbr-w10-phase3c-s2idle.itb" = "0187dab2a4c796db99d1b1a6ae11e876e7b61e921920fe9e8e34fe9febb06561"
    "dbr-w10-fcam-memfix.itb"    = "4e00b270e66e274f658b334795af6df6fe417934ece59bcd1a950dd640ba9370"
}
$ExpectedSimgZstSha = "6f66906ff8653780650c9a16866d45b91ba86051348dd99c72fdd07d77133586"
$MaxReserved3Bytes = 25165824

Write-Host "=========================================================="
Write-Host " DBR-W10 Windows Fastboot 一键刷入脚本（reserved3 + userdata）"
Write-Host " 根目录 : $Root"
Write-Host " 模式   : $(if ($DryRun) { 'DRY-RUN 演练（零写入）' } else { '正式刷写' })"
Write-Host "=========================================================="

$fb = Resolve-ToolCmd -EnvName "FASTBOOT" -Names @("fastboot.exe", "fastboot") -ExtraPaths @(
    (Join-Path $Root "tools\platform-tools\fastboot.exe")
)
if (-not $fb) {
    Write-Error "未找到 fastboot.exe！请参考 tools\README_Windows.md 安装 Android platform-tools，或设置环境变量 FASTBOOT。"
    exit 1
}
Write-Host "[OK] fastboot -> $fb"

# 1. Verify FIT kernel image
if (-not (Test-Path -LiteralPath $FitPath)) {
    Write-Error "未找到 FIT 内核镜像: $FitPath（请下载 Release v1.1.2 的 dbr-w10-phase3c-s2idle.itb 放入 release-v1.1.2\ 或通过 -FitFile 指定）"
    exit 1
}
$fitSize = (Get-Item -LiteralPath $FitPath).Length
if ($fitSize -gt $MaxReserved3Bytes) {
    Write-Error "FIT 镜像超过 reserved3 上限 ($fitSize > $MaxReserved3Bytes B)，严禁刷入！"
    exit 1
}
if (-not $SkipShaCheck) {
    $fitName = Split-Path -Leaf $FitPath
    $fitSha = Get-FileSha256Lower -Path $FitPath
    if ($KnownFitShas.ContainsKey($fitName)) {
        if ($fitSha -ne $KnownFitShas[$fitName]) {
            Write-Error "$fitName SHA-256 不匹配! 期望: $($KnownFitShas[$fitName]) 实际: $fitSha"
            exit 1
        }
        Write-Host "[OK] FIT 内核校验通过: $fitName ($fitSize B, <= 24 MiB)"
    } else {
        Write-Warning "自定义 FIT 文件 $fitName（未在内置 SHA 表中，大小 $fitSize B <= 24 MiB，SHA-256: $fitSha）"
    }
}

# 2. Prepare & verify userdata sparse image (unless -KernelOnly)
if (-not $KernelOnly) {
    if (-not (Test-Path -LiteralPath $SimgRaw)) {
        if (-not (Test-Path -LiteralPath $SimgZst)) {
            Write-Error "未找到 $SimgZst 或已解压的 $SimgRaw"
            exit 1
        }
        if (-not $SkipShaCheck) {
            Write-Host "正在校验 userdata.simg.zst SHA-256（约 5-10 秒）..."
            $zstSha = Get-FileSha256Lower -Path $SimgZst
            if ($zstSha -ne $ExpectedSimgZstSha) {
                Write-Error "userdata.simg.zst SHA-256 不匹配! 实际: $zstSha"
                exit 1
            }
            Write-Host "[OK] userdata.simg.zst SHA-256 校验通过"
        }
        $zstd = Resolve-ToolCmd -EnvName "ZSTD" -Names @("zstd.exe", "zstd") -ExtraPaths @((Join-Path $Root "tools\zstd.exe"))
        $sevenz = Resolve-ToolCmd -EnvName "SEVENZ" -Names @("7z.exe", "7z") -ExtraPaths @("C:\Program Files\7-Zip\7z.exe", "C:\Program Files (x86)\7-Zip\7z.exe")
        if ($DryRun) {
            if ($zstd) {
                Write-Host "  [dry-run] & `"$zstd`" -d -f `"$SimgZst`" -o `"$SimgRaw`""
            } elseif ($sevenz) {
                Write-Host "  [dry-run] & `"$sevenz`" x -y `"-o$ImgDir`" `"$SimgZst`""
            } else {
                Write-Host "  [dry-run] 需先解压 $SimgZst -> $SimgRaw（安装: winget install Facebook.Zstandard 或 7zip.7zip）"
            }
        } else {
            if ($zstd) {
                Write-Host "正在使用 zstd 解压 Sparse 镜像..."
                & $zstd -d -f $SimgZst -o $SimgRaw
                if ($LASTEXITCODE -ne 0) { throw "zstd 解压失败" }
            } elseif ($sevenz) {
                Write-Host "正在使用 7-Zip 解压 Sparse 镜像..."
                & $sevenz x -y "-o$ImgDir" $SimgZst
                if ($LASTEXITCODE -ne 0) { throw "7-Zip 解压失败" }
            } else {
                Write-Error "未检测到 zstd 或 7-Zip，请先安装 (winget install Facebook.Zstandard) 或手动解压 $SimgZst 后重跑。"
                exit 1
            }
        }
    }

    if (Test-Path -LiteralPath $SimgRaw) {
        $fs = [System.IO.File]::OpenRead($SimgRaw)
        $hdr = New-Object byte[] 4
        [void]$fs.Read($hdr, 0, 4)
        $fs.Close()
        $magic = [System.BitConverter]::ToUInt32($hdr, 0)
        $magicHex = $magic.ToString("x8")
        if ($magicHex -ne "ed26ff3a") {
            Write-Error "无效的 Android Sparse 镜像魔数: 0x$magicHex（期望 0xed26ff3a）"
            exit 1
        }
        Write-Host "[OK] Android Sparse 魔数校验通过 (0x$magicHex): $SimgRaw"
    }
}

# 3. Execute or preview fastboot commands
if ($DryRun) {
    Write-Host "`n--- 演练模式计划执行的 Fastboot 命令 ---"
    Write-Host "  [dry-run] & `"$fb`" devices"
    Write-Host "  [dry-run] & `"$fb`" flash reserved3 `"$FitPath`""
    if (-not $KernelOnly) {
        Write-Host "  [dry-run] & `"$fb`" flash userdata `"$SimgRaw`""
    }
    Write-Host "  [dry-run] & `"$fb`" reboot"
    Write-Host "`nDRY-RUN 演练通过（零设备写入）。确认平板已进入 U-Boot Fastboot 后去掉 -DryRun 正式刷入。"
    exit 0
}

$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$fbDevs = (& $fb devices 2>$null | Out-String).Trim()
$ErrorActionPreference = $prevEap
if (-not $fbDevs) {
    Write-Error "未检测到 Fastboot 设备！请先让平板进入 U-Boot 菜单的 Fastboot 模式并连接 USB 数据线。"
    exit 1
}
Write-Host "`n已检测到 Fastboot 设备:"
Write-Host $fbDevs

Write-Host "`n=========================================================="
Write-Host " ⚠️  安全提醒：刷写前请务必先将华为 M-Pencil 从侧边磁吸位取下放一边！"
Write-Host " ⚠️  即将向平板写入以下分区（不会触碰 boot / xbl / abl / recovery）："
Write-Host "   1) reserved3 <- $FitPath"
if (-not $KernelOnly) {
    Write-Host "   2) userdata  <- $SimgRaw（将覆盖整个 userdata 分区！）"
}
Write-Host "=========================================================="
$confirm = Read-Host "确认这是 DBR-W10 (190 面板 + ILITEK_TDDI) 且已完成 9008 备份，输入大写 YES 继续"
if ($confirm -cne "YES") {
    Write-Host "已取消。"
    exit 0
}

& $fb flash reserved3 $FitPath
if ($LASTEXITCODE -ne 0) { throw "fastboot flash reserved3 失败" }

if (-not $KernelOnly) {
    & $fb flash userdata $SimgRaw
    if ($LASTEXITCODE -ne 0) { throw "fastboot flash userdata 失败" }
}

Write-Host "`n[OK] 刷写完成！正在重启平板进入 Ubuntu 26.04（首次开机将自动扩容并提取本机传感器校准）..."
& $fb reboot
