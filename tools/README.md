# 宿主刷机工具链准备说明（macOS / Linux）

本仓库 `scripts/*.sh` 支持 **macOS** 与 **Linux** 主机，会自动按以下优先级查找工具（无需硬编码本目录）：

1. 环境变量：`EDL=/path/to/edl`、`ADB=/path/to/adb`、`FASTBOOT=/path/to/fastboot`
2. 仓库本地路径：`tools/edl-mac`、`tools/platform-tools/{adb,fastboot}`
3. 系统 `PATH` 中的 `edl` / `edl.py`、`adb`、`fastboot`

---

## 1. 安装 Android `platform-tools`（`adb` / `fastboot`）

- **Linux（Ubuntu / Debian）**：
  ```bash
  sudo apt update && sudo apt install -y android-sdk-platform-tools usbutils
  ```
- **macOS（Homebrew）**：
  ```bash
  brew install --cask android-platform-tools
  ```
  或从 Google 官方下载解压到本仓库 `tools/platform-tools/` 目录。

## 2. 安装高通 9008 工具 `bkerler/edl`

推荐使用独立 Python 虚拟环境安装，避免污染系统 Python：

- **Linux（Ubuntu / Debian）**：
  ```bash
  sudo apt install -y python3-venv python3-pip libusb-1.0-0-dev liblzma-dev git
  git clone --depth 1 https://github.com/bkerler/edl.git tools/edl-src
  python3 -m venv tools/edl-venv
  tools/edl-venv/bin/pip install -r tools/edl-src/requirements.txt
  tools/edl-venv/bin/pip install tools/edl-src
  # 方式 A：加入 PATH；或方式 B：通过环境变量调用：
  export EDL="$PWD/tools/edl-venv/bin/edl"
  ```
- **macOS（Homebrew）**：
  ```bash
  brew install python@3.12 libusb git
  git clone --depth 1 https://github.com/bkerler/edl.git tools/edl-src
  python3.12 -m venv tools/edl-venv
  tools/edl-venv/bin/pip install -r tools/edl-src/requirements.txt
  tools/edl-venv/bin/pip install tools/edl-src
  export EDL="$PWD/tools/edl-venv/bin/edl"
  ```

## 3. 验证环境（纯只读）
```bash
./scripts/00_check_env.sh
```
看到 `edl`、`adb`、`fastboot` 均显示 `✅` 后，即可按根 `README.md` 继续执行 9008 只读探测与全量备份。
