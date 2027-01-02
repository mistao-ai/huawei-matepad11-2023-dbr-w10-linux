# 华为 MatePad 11 2023 柔光版（DBR-W10）全流程刷机步骤手册（人机双读版 · v1.1.2）

> **文档定位**：本手册同时面向 **① 全程手动操作的机主** 与 **② 辅助执行的 AI 编程助手（Antigravity / Claude Code / Codex / Cursor 等）**。  
> - **手动用户**：直接按「阶段 0 → 阶段 7」顺序操作，每一步均给出明确手法、命令与预期现象。  
> - **AI 助手**：每个阶段均标注 **`[AI 门禁]`**——只读探测、哈希校验和脚本生成可由 AI 执行；**凡涉及物理按键操作、9008/Fastboot 分区写入、格式化 `userdata`、重登或重启平板，AI 必须暂停并向人类明确说明风险、取得确认后再执行！**
>
> **版本同步**：已对齐 **[Release `v1.1.2`](https://github.com/mistao-ai/huawei-matepad11-2023-dbr-w10-linux/releases/tag/v1.1.2)**（阶段 3c 真 `s2idle` + 相机原生 CDAF/变焦 + M-Pencil HPP3 自动纠频 + GJS OSK GNOME 50 稳定性全量整合版）及根 [`README.md`](../README.md) / [`AGENTS.md`](../AGENTS.md)。

---

## 一、设备档案、分区地图与绝对安全红线（动手前必读）

### 1.1 实机核实硬件档案与批次边界
- **机型与主板**：华为 MatePad 11 2023 柔光版（`DBR-W10` / `HWDBR-H`，主板代号 `DBR` / `SH1DBRLM`，`boardid=8440`）。
- **处理器批次**：存在 **骁龙 865（`SM8250`，本机 `/sys/devices/soc0/` 实测 `soc_id=356` rev `2.1`、CPU 2.84 GHz、GPU `305–587 MHz` 6 档）** 与 **骁龙 870（`SM8250-AC`）** 批次，共用同一套 `qcom,sm8250` 主线驱动与固件。
- **屏幕与触控批次（必核对！）**：本仓库预编译 FIT 内核与 `dts/fcam-memfix.dts` 针对 **`190` 面板批次（`huawei,dbr-w00-190` / `novatek,nt36523`）+ `ILITEK_TDDI` 触控（PID `0x98821d03`）**。若你的设备是 **`110` 面板批次**，本仓库已整理实验性变体 [`dts/fcam-memfix-110.dts`](../dts/fcam-memfix-110.dts)（**注：未经 110 实机验证，不保证 100% 可用**）；若同时属于 **Novatek 联咏触控批次**，仍需参照 [yuuko-1410/dbr-w00-drivers](https://github.com/yuuko-1410/dbr-w00-drivers) 切换触控节点并重编 FIT，否则开机可能黑屏或无触控。
- **其余关键外设**：背光 `RT4539`（`/sys/class/backlight/rt4539-backlight`）、前摄 `HI846`（8MP，`gpio153` EGPIO）、后摄 `S5K3L6`（13MP）+ `FP5510` 对焦马达、4×`TFA9874` 扬声器 + `ES7243E` 麦克风（`gpio159` EGPIO）、Wi-Fi `QCA6390/6391`、电源/充电 `PM8150B`（`dby-chg` / `dby-fg-readonly`）、磁吸笔充 `CPS8601`、SLPI 传感器 `LIS2DW12` + `TCS3408`。

### 1.2 UFS 关键分区地图（单槽动态分区，实机核实）

| LUN | 分区名 | 节点 | 本方案用途与红线 |
| :---: | :--- | :--- | :--- |
| LUN4 | `abl` | `sde6` | 阶段 3 刷入解锁版 4 MB ABL（**必须先 9008 备份原厂 `abl.img`**） |
| LUN4 | `boot` | `sde9` | **红线禁止修改！全程保留原厂 HarmonyOS 内核未动** |
| LUN4 | `xbl` / `xbl_config` / `cdt` / `ddr` | — | **绝对红线禁止写入！写坏会永久硬砖** |
| LUN0 | `persist` | `sda2` | **红线禁止写入！** 仅可只读提取本机 SLPI 传感器校准表 |
| LUN0 | `misc` | `sda4` | 置 `boot-recovery` 以引导 `recovery` 中的 U-Boot（回滚时写回原厂 `misc.img`） |
| LUN0 | `reserved3` | `sda13` | **Linux FIT 内核专用分区（上限 24 MiB = `25,165,824` 字节）** |
| LUN0 | `recovery` | `sda19` | 存放**用本机原厂 `recovery.img` 封装后的 U-Boot** |
| LUN0 | `recovery_vbmeta` | `sda24` | 刷入禁用 AVB 校验的 `recovery_vbmeta` |
| LUN0 | `userdata` | `sda40` | 格式化为 `ext4`，存放 Ubuntu 26.04 LTS ARM64 根文件系统（约 220 GB） |

### 1.3 9 条绝对安全红线（人机共守）
1. **先备份再写入**：未通过 `./scripts/01_edl_probe_and_backup.sh backup` 完成 9008 全量备份并校验 `SHA256SUMS.txt` 前，**严禁向平板写入任何分区**。
2. **绝不覆写 `boot` / `xbl` / `GPT` / `oeminfo` / `persist` / `modem`**：Linux FIT 内核只能写 **`reserved3`**，刷入后必须回读前 `$SIZE` 字节比对 SHA-256 完全一致。
3. **刷解锁 ABL 后原厂鸿蒙无法启动属于预期现象**：不要慌张误以为变砖，随时可通过阶段 7 的 9008 回滚脚本恢复原厂鸿蒙。
4. **切勿混刷 DBY-W09（2021 款）的 `boot` / `super` / `vendor` 或他机 `recovery.img`**；仅借用其解锁版 `abl`，封装 U-Boot 必须基于**本机**备份的 `recovery.img`。
5. **严禁刷入不含内存黑洞修复的旧版 FIT（如 `dbr-w00-audio20.itb`）**：必须使用本仓库最新 Release `v1.1.0` 的 **`dbr-w10-phase3c-s2idle.itb`**（含内存黑洞修复、前摄 HI846、阶段 2d 真 DPMS 与阶段 3c 真 `s2idle` 全套补丁）。
6. **严禁读取或 `hexdump` `/sys/bus/nvmem/devices/qfprom0/nvmem`**：会触碰 SM8250 TrustZone XPU 安全熔丝区导致**立即硬重启**（查芯片信息只读 `/sys/devices/soc0/*`）。
7. **严禁在运行中的 GNOME Wayland 会话内执行 `systemctl restart systemd-logind`**：会导致桌面永久失联黑屏；修改 `logind.conf.d` 后留待正常重启生效。
8. **修改 PM8150B 充电/旁路驱动前必须走六阶段验证路径**：详见 [`DBR-W10_PM8150B旁路充电验证与开发记录.md`](DBR-W10_PM8150B旁路充电验证与开发记录.md)，严禁盲写 PMIC 寄存器。
9. **刷写内核 / 安装驱动 / 测试休眠前务必取下磁吸位上的华为 M-Pencil**：在刷机、安装/替换驱动模块（尤其是 `s2idle`、`fastrpc`、`dbr_pen_probe`、`dbr-pen-charger` / `CPS8601` 磁吸充相关驱动）或测试休眠/强重启期间，**请提前把手写笔从平板侧边磁吸充电位拿下来放一边**，待重启稳定后再吸回，避免驱动/供电状态突变导致 M-Pencil 笔端失灵损坏。

---

## 二、阶段 0：宿主环境准备与材料核对（电脑端）

> **`[AI 门禁]`**：AI 可自动执行环境检测、校验哈希与下载 Release；但 Firehose Loader 与解锁 ABL 属专有签名文件，必须由人类自行准备放入 `firmware/`。

1. **硬件准备**：
   - 一台 macOS 或 Linux 电脑（Windows 用户建议在 Linux 虚拟机/USB 直通环境或已装好 9008 驱动的环境操作；本仓库 `scripts/*.sh` 原生支持 macOS 与 Linux）；
   - 一根**高通 Type-C 9008 工程线（带按键短接开关）** + 一根可靠的普通 USB-C 数据线（Fastboot / UMS 用）。
2. **安装宿主工具**：按 [`tools/README.md`](../tools/README.md) 安装 `bkerler/edl` 与 Android `platform-tools`（`adb` / `fastboot`）。
3. **克隆本仓库并下载 Release `v1.1.2` 全部 7 个文件**放入 `./release-v1.1.2/`：
   ```bash
   git clone https://github.com/mistao-ai/huawei-matepad11-2023-dbr-w10-linux.git
   cd huawei-matepad11-2023-dbr-w10-linux
   # 从 GitHub Releases v1.1.2 下载全部 7 个文件到 ./release-v1.1.2/ 后校验：
   (cd release-v1.1.2 && sha256sum -c SHA256SUMS-v1.1.2.txt)
   ```
4. **放置并校验 9008 引导材料（详见 [`firmware/README.txt`](../firmware/README.txt)）**：

   | 文件路径 | 大小 | 期望 SHA-256 | 用途 |
   | :--- | ---: | :--- | :--- |
   | `firmware/dbyprog_emmc_firehose` | `697,648 B` | `a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d` | 阶段 2 只读探测与全量备份 |
   | `firmware/abl_hw865870unlock.elf` | `602,112 B` | `552e96d2565627563b7f2b072f720efd048abdf11fa050959aec55e7d3f0b79d` | 阶段 3 生成解锁 ABL |

5. **执行只读环境自检**：
   ```bash
   ./scripts/00_check_env.sh
   ```

---

## 三、阶段 1：进入高通 9008 工程模式（鸿蒙 4.3 实测最稳手法）

> **`[AI 门禁]`**：本阶段由**人类物理操作**，完成后由 AI 运行 `./scripts/00_check_env.sh` 核验电脑是否已识别到 `05c6:9008`。

HarmonyOS 4.2 / 4.3 已封堵 `adb reboot edl`，请优先使用以下 **HarmonyOS 4.3 实机亲测最稳手法**：

### 方式 A（首选无损 · 鸿蒙 4.3 实测精确手法）
1. 将**高通 9008 工程线**一端连好电脑、另一端插上处于开机状态的平板；
2. 在鸿蒙 4.3 系统中正常长按电源键并点击**「重启」**；
3. 点完「重启」后马上看住屏幕，在**屏幕熄灭变黑的那一瞬间**，立刻按下并**持续按住工程线上的 9008 短接按钮保持 6–10 秒**；
4. 按住 6–10 秒期间，平板一直保持黑屏、**不会再亮起华为 Logo**，就说明已经成功进入 9008，此时即可松手；
5. 在电脑端执行 `./scripts/00_check_env.sh`，看到 `✅ 检测到 Qualcomm EDL 9008 设备 (05c6:9008)` 即确认连接成功！

### 方式 B（备选：完全关机盲插）
- 平板彻底关机 → 先按住工程线 9008 按钮不放 → 插入平板 Type-C 口并持续按住 6–10 秒确认不亮屏后再松手 → 检查 `05c6:9008`。

### 方式 C（仅工程线实在无法触发时：拆后盖短接主板 Testpoint）
- 加热软化后盖背胶 → 缓拆后盖并**先断开电池排线** → 用绝缘镊子短接主板 9008 测试点与 GND 同时插 USB 线 → 电脑识别到 `05c6:9008` 后松开镊子。

> **随时安全退出 9008（零伤害）**：拔掉工程线（若拆机请接回电池排线），同时长按 **`开机键 + 音量-`**（或长按电源键 15–40 秒）强制重启即可回到原厂鸿蒙。

---

## 四、阶段 2：9008 只读握手 + 全量备份（安全总闸门，零写入）

> **`[AI 门禁]`**：本阶段 100% 只读，AI 可直接协助执行。**未看到 `✅ 备份与 SHA-256 完整性校验全部通过！` 并确认备份已异地保存前，AI 严禁进入阶段 3！**

1. **先做 5 秒只读握手验证（零写入）**：
   ```bash
   ./scripts/01_edl_probe_and_backup.sh probe
   ```
   - **预期输出**：完整打印 UFS 各 LUN 分区表（可见 `abl`、`boot`、`recovery`、`oeminfo`、`persist`、`super` 等）。若握手失败，直接拔线强启回鸿蒙，设备毫发无损。
2. **执行全量备份（务必带 `backup` 参数，切勿省略！）**：
   ```bash
   ./scripts/01_edl_probe_and_backup.sh backup
   ```
   - 备份全部 GPT + `priority/`（`abl`、`boot`、`dtbo`、`vbmeta`、`recovery`、`recovery_ramdisk`、`recovery_vbmeta`、`oeminfo`、`misc`、`persist`）+ 其余系统分区（默认跳过 `userdata`，约 12–16 GB，需预留 ≥ 20 GB 磁盘空间），并自动校验 `SHA256SUMS.txt`；如需连同鸿蒙用户数据一起备份可改用 `full`。
3. **异地冷备**：将 `backups/<时间戳>/priority/`、`gpt/` 与 `SHA256SUMS.txt` 额外复制到移动硬盘或网盘。

---

## 五、阶段 3：刷入解锁 ABL 并进入底层 Fastboot

> **`[AI 门禁]`**：⚠️ **首次真实写入分区！** AI 必须先复核阶段 2 的 `SHA256SUMS.txt` 校验日志，并明确提示用户「写完后原厂鸿蒙将无法启动，需回滚才可恢复」，获得人类明确同意后再执行 `edl w abl`。

1. **本地生成 4 MB 零填充解锁 ABL（不接触平板）**：
   ```bash
   ./scripts/02_prepare_unlock_abl.sh
   ```
   - 核对输出 `SHA-256: b39de91b88ef13db83892cd2e8dc4b914f7f9ed86954039fb1f64fbbf8460011`、大小 `4,194,304` 字节。
2. **9008 写入 LUN4 的 `abl` 分区并重启**（将 `edl` 替换为你的实际 `EDL` 路径）：
   ```bash
   edl w abl firmware/abl-unlock-4m.img \
     --memory=ufs --lun=4 --loader="$PWD/firmware/dbyprog_emmc_firehose"
   edl reset --memory=ufs --loader="$PWD/firmware/dbyprog_emmc_firehose"
   ```
3. **进入底层 Fastboot（实机按键规律，必记！）**：
   - 换回普通 USB-C 数据线并**保持插着电脑**；
   - 同时按住 **`开机键 + 音量-`** 即可进入底层 ABL Fastboot；
   - *(重要实测规律：未插 USB 数据线时，即使同时按住 `开机键 + 音量-`，设备仍会直接走 U-Boot 启动流程，不会进底层 Fastboot；另同时长按 `开机键 + 音量-` 也是随时强制关机/重启组合键。)*
   - 电脑端核验：
     ```bash
     fastboot devices
     fastboot getvar is-userspace   # 应返回 no
     ```

---

## 六、阶段 4：部署 U-Boot、`reserved3` Linux FIT 与 Ubuntu 26.04 基础系统

> **`[AI 门禁]`**：每次 `fastboot flash` 前，AI 必须打印目标分区名、镜像大小（`reserved3` 必须 `≤ 25,165,824` B）与 SHA-256 并取得确认；**严禁出现 `fastboot flash boot`！**

1. **用本机原厂 `recovery.img` 封装 `u-boot.bin`**：
   - 拆解阶段 2 备份的 `backups/<时间戳>/priority/recovery.img`（保留原厂 `ramdisk`、`cmdline`、`pagesize`、`os_version` 与地址偏移），仅把 `kernel` 替换为 `gzip -9 -c release-v1.1.2/u-boot.bin`，重新打包为 `recovery-uboot.img`；
   - 生成禁用校验的 `recovery_vbmeta-disabled.img`（`avbtool make_vbmeta_image --flags 2`）；
   - 准备写入 `misc` 分区的 `boot-recovery` 标志（让 ABL 每次开机自动跳转 `recovery` 里的 U-Boot）。
2. **在底层 Fastboot 刷入 U-Boot Recovery**：
   ```bash
   fastboot flash recovery recovery-uboot.img
   fastboot flash recovery_vbmeta recovery_vbmeta-disabled.img
   # 若尚未置位 misc 的 boot-recovery，按上游指引写入 misc 后重启：
   fastboot reboot
   ```
3. **刷入 `v1.1.2` 阶段 3c 深度睡眠版 Linux 6.12 FIT 内核到 `reserved3`**：
   - 重启后平板将进入 **U-Boot**，使用音量键/电源键选择进入 U-Boot 的 **Fastboot** 模式；
   - 确认 `release-v1.1.2/dbr-w10-phase3c-s2idle.itb` 大小为 `22,714,667` B（`< 24 MiB`）、SHA-256 为 `0187dab2a4c796db99d1b1a6ae11e876e7b61e921920fe9e8e34fe9febb06561`，随后执行：
     ```bash
     fastboot flash reserved3 release-v1.1.2/dbr-w10-phase3c-s2idle.itb
     ```
4. **在 `userdata` 部署 Ubuntu 26.04 LTS ARM64 根文件系统**：
   - 在 U-Boot 菜单选择 **USB Mass Storage (UMS)**，此时平板整个 UFS 会作为外置磁盘挂载到电脑；
   - **极其谨慎核对磁盘路径**，仅对 **`userdata`（`sda40` / ~220 GB）** 格式化为 `ext4`（卷标建议 `ubuntu` / 与 U-Boot `bootcmd` 对齐），**绝对不要动其他任何小分区！**
   - 解压干净的 **Ubuntu 26.04 LTS ARM64** 根文件系统到 `userdata`（或解压小群/网盘分享的脱敏整合镜像，直接跳过后续大部分等待时间）；
   - 若为官方基础 rootfs，在卸载 UMS 前预先配置好：`/etc/fstab`、创建桌面用户、安装或预置网络/SSH/桌面环境，并将本仓库与 `release-v1.1.2/` 拷贝到用户主目录；
   - 安全 `sync` 并弹出 UMS 后，在 U-Boot 选择正常启动，平板将首次进入 **Mainline Linux 6.12 + Ubuntu 26.04 ARM64**！

---

## 七、阶段 5：平板端一键全自动适配（Release `v1.1.2`）

> **`[AI 门禁]`**：操作前先确认已**取下磁吸充电位上的华为 M-Pencil**；必须以**普通桌面用户（禁止 root）**在平板终端或 SSH 内运行一键脚本；先跑 `--dry-run` 预览，确认内核为 `6.12.0`、`aarch64` 后再正式执行。**绝不在桌面会话内重启 `systemd-logind`！**

1. **一条命令完成全部硬件驱动、服务、扩展与桌面调优**：
   ```bash
   cd ~/huawei-matepad11-2023-dbr-w10-linux
   # 第 1 步：先预览（零改动）
   ./scripts/install-all-on-tablet.sh --release-dir ./release-v1.1.2 --dry-run
   # 第 2 步：正式一键部署（如暂不需要 PM8150B 旁路充电驱动可追加 --skip-bypass）
   ./scripts/install-all-on-tablet.sh --release-dir ./release-v1.1.2
   ```
   该脚本将自动依次完成：
   - `SHA256SUMS-v1.1.2.txt` 完整性校验；
   - 安装全部运行与轻量编译依赖，将用户加入 `video,input,plugdev` 组；
   - 解压 `modules-6.12.0.tar.gz` → **自动备份原版 `dby-chg.ko` 至 `/usr/lib/modules/6.12.0/backup-orig/dby-chg.ko`** → 解压全部 **17 个**修复模块（含 `dbr_pen_probe` v5、`es7243e` 麦克风、旁路 `dby-chg`、`fastrpc TASK_FREEZABLE`、`camcc-sm8250` 与 5 个 LPASS/ADSP 休眠模块）→ `depmod -a 6.12.0` 零重复验证；
   - 安装 Ubuntu 26.04 `libcamera 0.7.0` SoftISP 增强包（含偏色修复 + 原生后置 CDAF 自动对焦 + 全局 `1x–4x` 实时数字变焦）与开源补丁版 `dbr-hexagonrpcd`；
   - 本机秒编安装 `libdbr-no-dpms.so`（防 `gsd-power` 竞态拆链）与 `libdbr-stylus-cursor.so`（v4.3 消手写笔幽灵箭头）；
   - 合并 `rootfs-overlay/`（udev、systemd、`system-sleep` 钩子、WirePlumber 扬声器/麦克风、UCM2、双摄调色表、工具脚本）；
   - 安装并启用 `dbr-sysmon@dbr-w10`（含旁路控制与紧凑「相机助手」）和 `osk-button@dbr-w10`（若装了上游 GJS OSK 则自动汉化 + 注入 68 键布局），并修复 DING Wayland 旋转截断；
   - 启用阶段 3c 真 `s2idle` 挂起与两段式平板休眠（拔电锁屏 10 分钟深睡、插电不断网；保持禁用休眠到磁盘），并启用全部系统与用户服务（自动停用重复的独立托盘 `dbr-camera-tray.service`）。
2. **（可选）激活 SLPI 自动旋转、无极自动亮度与指关节双击截屏**：
   - 因每台平板传感器校准参数唯一且属原厂专有文件，需从**本机 `persist`（`/dev/disk/by-partlabel/persist`，务必 `-o ro` 只读挂载！）**及本机原厂 `vendor`/`odm` 提取 DSP 骨架与 123 份传感器注册表到 `/var/lib/dbr-sensors/`，再将目录属主设为 `fastrpc:fastrpc` 并重跑一次 `./scripts/install-all-on-tablet.sh --skip-apt --skip-modules`，脚本检测到 `/var/lib/dbr-sensors/sensors/registry` 后会自动屏蔽 `iio-sensor-proxy` 并拉起 `dbr-hexagonrpcd` / `dbr-sensor-proxy` / `dbr-knuckle-screenshot`。
3. **正常重启一次**（使新用户组 `video/input/plugdev`、`logind.conf.d`、防看门狗 drop-in 与全部内核模块完全生效）：
   ```bash
   sudo reboot
   ```

---

## 八、阶段 6：全功能验收检查清单（重启后执行）

> **`[AI 门禁]`**：AI 逐项运行以下只读命令核对；测试摄像头请切普通用户（禁止 root），若生成测试照片核验后必须立即删除。

```bash
# 1. 设备型号与全部 17 个内核模块零重复
cat /proc/device-tree/model
# 期望：HUAWEI MatePad 11 (2023) DBR-W10
depmod -nv 6.12.0 2>&1 | grep -i -E 'duplicate|warning' || echo "depmod clean"
for m in hi846 s5k3l6 fp5510 dbr_pen_probe v4l2loopback snd-soc-dbr-tfa9874 es7243e qcom-camss i2c-qcom-cci dby-chg fastrpc camcc-sm8250 pinctrl-lpass-lpi pinctrl-sm8250-lpass-lpi snd-soc-lpass-tx-macro snd-soc-lpass-va-macro q6afe; do
  printf "%-26s -> %s\n" "$m" "$(modinfo -n "$m")"
done

# 2. 阶段 3c s2idle 两段式休眠、UFS spm_lvl=5 与拦截库生效
systemctl is-enabled suspend.target hibernate.target              # 期望：static / masked
cat /sys/devices/platform/soc@0/1d84000.ufshc/spm_lvl             # 期望：5
dbr-powerkey-lock --status                                        # 期望：mode=s2idle, s2idle_delay_sec=600, s2idle_on_ac=False
systemctl --user is-active dbr-powerkey-lock.service dbr-vcam-relay.service
grep libdbr-no-dpms.so /proc/$(pgrep -x gsd-power)/maps | head -n 1
grep libdbr-stylus-cursor.so /proc/$(pgrep -x gnome-shell)/maps | head -n 1

# 3. 硬件旁路直供状态、权限与原版备份
cat /sys/module/dby_chg/parameters/bypass_status                  # 期望：ready=1 ... stopped=0x0
ls -la /sys/module/dby_chg/parameters/{bypass_enable,charge_limit_pct}
# 期望：-rw-rw-r-- root plugdev
ls -la /usr/lib/modules/6.12.0/backup-orig/dby-chg.ko

# 4. Wi-Fi 防休眠、虚拟摄像头与桌面扩展
iw dev wlp1s0 get power_save                                      # 期望：Power save: off
v4l2-ctl --list-devices                                           # 期望见 /dev/video20 前摄 & /dev/video21 后摄
gnome-extensions info dbr-sysmon@dbr-w10 | grep -E 'State|状态'
gnome-extensions info osk-button@dbr-w10 | grep -E 'State|状态'
```

- **人工体感复核**：短按电源键秒锁屏灭屏 / 秒亮零花屏；长按 ≥ 1.2s 弹出关机菜单；`开机键 + 音量-` 短按截屏；顶栏 `dbr-sysmon` 面板可热切前/后摄与旁路直供/限充；四扬声器外放与麦克风录音正常；M-Pencil 2 代书写无残留幽灵箭头且磁吸浮窗正常。
- **如需随时回滚原版充电驱动**：执行 `~/.local/share/dbr-bypass/rollback_bypass.sh` 即可 3 秒热还原，无需重启。

---

## 九、阶段 7：紧急回滚 — 一键还原原厂 HarmonyOS

> **`[AI 门禁]`**：仅在用户明确要求退回原厂鸿蒙时执行，且必须确认使用的是**本机** 9008 备份目录。

只要未破坏 `GPT` 和 `xbl`（本方案全程未改动原厂 `boot`），按阶段 1 手法进入 9008 后运行：

```bash
./scripts/99_edl_restore_harmonyos.sh backups/<你的备份目录>
```

脚本会逐一校验原厂备份 SHA-256，并在手动输入大写 `YES` 后写回 `abl`（LUN4）、`recovery`（LUN0）、`recovery_vbmeta`（LUN0）和 `misc`（LUN0，清除 `boot-recovery`）。如果 `userdata` 之前已被格式化为 Ubuntu，回滚后进入原厂 Recovery 执行一次恢复出厂设置即可恢复完整 HarmonyOS。
