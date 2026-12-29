<#
.SYNOPSIS
    02_prepare_unlock_abl.ps1 — 本地校验 abl_hw865870unlock.elf 并零填充生成 4 MB abl-unlock-4m.img（不接触平板）
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\windows\02_prepare_unlock_abl.ps1
#>
[CmdletBinding()]
param(
    [string]$SourcePath = "",
    [string]$OutputPath = "",
    [switch]$Help
)

$ErrorActionPreference = "Stop"
if ($Help) {
    Write-Host "用法: powershell -ExecutionPolicy Bypass -File .\scripts\windows\02_prepare_unlock_abl.ps1"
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
if (-not $SourcePath) { $SourcePath = Join-Path $Root "firmware\abl_hw865870unlock.elf" }
if (-not $OutputPath) { $OutputPath = Join-Path $Root "firmware\abl-unlock-4m.img" }

$ExpectedSrcSha = "552e96d2565627563b7f2b072f720efd048abdf11fa050959aec55e7d3f0b79d"
$ExpectedDstSha = "b39de91b88ef13db83892cd2e8dc4b914f7f9ed86954039fb1f64fbbf8460011"
$TargetBytes = 4 * 1024 * 1024

if (-not (Test-Path -LiteralPath $SourcePath)) {
    Write-Error "未找到源文件: $SourcePath（请按 firmware\README.txt 自行放入）"
    exit 1
}

$srcSize = (Get-Item -LiteralPath $SourcePath).Length
$srcSha = Get-FileSha256Lower -Path $SourcePath
if ($srcSize -ne 602112 -or $srcSha -ne $ExpectedSrcSha) {
    Write-Error "abl_hw865870unlock.elf 校验失败! 实际: $srcSize B / $srcSha"
    exit 1
}

Write-Host "[OK] 源文件校验通过，正在零填充生成 4 MB abl-unlock-4m.img..."
$raw = [System.IO.File]::ReadAllBytes($SourcePath)
$buf = New-Object byte[] $TargetBytes
[System.Buffer]::BlockCopy($raw, 0, $buf, 0, $raw.Length)
[System.IO.File]::WriteAllBytes($OutputPath, $buf)

$dstSize = (Get-Item -LiteralPath $OutputPath).Length
$dstSha = Get-FileSha256Lower -Path $OutputPath
if ($dstSize -ne $TargetBytes -or $dstSha -ne $ExpectedDstSha) {
    Remove-Item -LiteralPath $OutputPath -Force -ErrorAction SilentlyContinue
    Write-Error "生成的 abl-unlock-4m.img 哈希异常已删除! 实际: $dstSize B / $dstSha"
    exit 1
}

Write-Host "[OK] 成功生成并校验通过: $OutputPath"
Write-Host "     大小   : $dstSize 字节 (4 MB)"
Write-Host "     SHA-256: $dstSha"
