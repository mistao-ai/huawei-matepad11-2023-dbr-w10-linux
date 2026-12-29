# Windows 宿主刷机工具安装指引（DBR-W10）

本目录 `scripts\windows\*.ps1` 原生兼容 **Windows 10 / 11 自带的 PowerShell 5.1 与 PowerShell 7+**。

## 1. 一键安装命令行工具（推荐 `winget`）
打开 PowerShell 运行：
```powershell
# Android platform-tools（含 fastboot.exe / adb.exe）
winget install Google.PlatformTools

# Zstandard 解压工具（用于解压 .simg.zst，或改用 7-Zip）
winget install Facebook.Zstandard
# 或者：winget install 7zip.7zip
```

## 2. 安装高通 9008 驱动与 Google Fastboot 驱动
- **高通 9008 驱动**：安装 `Qualcomm HS-USB QDLoader 9008` 驱动（安装后进 9008 模式可在设备管理器「端口 COM 和 LPT」看到 `Qualcomm HS-USB QDLoader 9008 (COMx)`，且 `VID_05C6&PID_9008`）。
  - *注意*：若使用 `bkerler/edl` 的 libusb/WinUSB 模式，需用 **Zadig** 将 `QHSUSB_BULK` / `Qualcomm HS-USB QDLoader 9008` 切换为 **WinUSB** 驱动。
- **Fastboot 驱动**：插线进 Fastboot 若设备管理器出现黄色感叹号 `Android`，安装官方 `Google USB Driver`（`android_winusb.inf`）即可。

## 3. 安装 `bkerler/edl`（9008 备份、解锁、回滚用）
```powershell
# 需 Python 3.10+
git clone https://github.com/bkerler/edl.git tools\edl
cd tools\edl
pip install -r requirements.txt
pip install .
```
安装完成后回到整合包根目录运行自检：
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\windows\00_check_env.ps1
```
