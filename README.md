# 华为 MatePad 11 2023 柔光版（DBR-W10）刷 Linux — Mainline Linux 6.12 & Ubuntu 26.04 LTS

> 华为 MatePad 11 2023 柔光版（`DBR-W10` / 高通骁龙 865·870 `SM8250` 平台家族）运行 **主线 Linux 6.12 + Ubuntu 26.04.1 LTS (ARM64 / GNOME Wayland)** 的完整适配方案、核心驱动源码、设备树修复与刷机/救砖指南。

![Device](https://img.shields.io/badge/Device-HUAWEI%20MatePad%2011%202023%20(DBR--W10)-red)
![SoC](https://img.shields.io/badge/SoC-Snapdragon%20865%20%2F%20870%20SM8250-blue)
![Kernel](https://img.shields.io/badge/Kernel-Mainline%20Linux%206.12-brightgreen)
![OS](https://img.shields.io/badge/OS-Ubuntu%2026.04.1%20LTS%20ARM64-orange)
![License](https://img.shields.io/badge/Drivers%20License-GPL--2.0--only-lightgrey)

---

## 核心亮点

本项目在社区 `dbr-w00` 主线移植基础上，针对 **2023 款柔光版（`DBR-W10`）** 完成了多项关键底层攻关，实现了接近日常主力机级别的桌面 Linux 体验：

1. **根治 SM8250 随机硬死机（XPU 内存黑洞 Bug）**：定位并修复设备树中重复 `/memory` 节点重新暴露 `0xbbb00000..0xc0000000`（69 MB 固件黑洞）以及 `0x80000000..0x90500000` 区间 4 处漏标 `no-map`（6.3 MB）的致命缺陷，彻底消除大文件写入、解包、浏览器多开时的单核 AXI 总线硬锁死。
2. **前置摄像头（SK Hynix `HI846` 8MP）与后置摄像头（`S5K3L6` 13MP + `FP5510`）全面打通**：攻克 `gpio153` EGPIO 前摄供电、修复 SM8250 `i2c-qcom-cci` 休眠后切换超时与 `qcom-camss` 停流卡死、修正横屏方向与后置 180° 倒置；基于原厂 5 色温 CCM + `libcamera 0.7.0` SoftISP 补丁根治暗部偏紫/强光偏粉/逆光偏绿。
3. **后置原生自动对焦（CAF）+ 全局实时数字变焦（`1.0x–4.0x`）+ 通用虚拟摄像头与「相机助手」**：在 `libcamera 0.7.0` SoftISP 底层补齐 `CameraLens`（`fp5510`）对比度自动对焦（CDAF / CAF）与 `DebayerCpu` 全局无重启数字变焦，打开系统自带 **GNOME 相机**、浏览器或视频通话均可自动合焦并实时缩放；配合 `v4l2loopback` + 零空闲占用接力服务 `dbr-vcam-relay` v2.0（后置 `1920×1080` / 前置 `1600×900` 采集下采样至 `1280×720`，`1.5x` 变焦接近无损，且与原生 SoftISP 零冲突协同并支持自动兜底），「相机助手」浮窗（`dbr-camera-panel` v2.0）与顶栏硬件监控面板 `dbr-sysmon@dbr-w10` 均提供一键前/后摄热切、`1x–4x` 实时变焦、连续自动对焦（CAF）/ 一键对焦与四档手动微调。
4. **华为 M-Pencil 2 代完整体验（HPP3 协议初始化/自动纠频 + 四向自动旋转 + 低延迟 + 休眠优雅断连 + 鸿蒙风格悬停准星 + 浮动通知）**：实现 240 Hz 压感与倾角输入、Wayland/Mutter 精准坐标系对齐；**`dbr-mpencil.py` v3.4** 内置 BlueZ 动态自动发现、**`0xfe41` HPP3 完整初始化握手与自动纠频**（连接、亮屏或摘笔时自动下发时间戳、多屏能力、磁吸/摘笔态、亮灭屏态、`W358AX1300/1100` Incell 同步时序及本机频点 `205/174 [0xcd, 0xae]`，并在收到 `0x55`/`0x58` 错频报文时自动拉回，彻底根治休眠/断电/重配后失频无光标问题）、`0.15s` 离屏抬笔看门狗、`systemd-logind PrepareForSleep` 延迟休眠锁（进 `s2idle` 前同步放笔、下发息屏态 + `a6 00` 并优雅断开 BLE；已信任笔默认静默等待 BlueZ 被动回连、仅在磁吸吸附时单次主动连接以消除亮屏盲连刷屏）、实时监听 Mutter `DisplayConfig.MonitorsChanged` 的四向自动旋转（`0/1/2/3`）以及 `select.poll()` + `os.pread` 事件唤醒（配合 `dbr_pen_probe.ko` v5 与 `Nice=-10` + BlueZ LE `7.5–15ms` 显著压低 GIMP 3.2 绘画延迟）；**`libdbr-stylus-cursor.so` v4.3**（Pre-Wayland 事件分流 + 物理 `/dev/input/event*` 鼠标白名单 + 封死 `MetaCursorRendererNative` 硬件 `Plane 77` 与 `MetaCursorRenderer` 软件 Overlay 双渲染器）彻底根治 360° 旋转残留黑箭头，并让 **`osk-button@dbr-w10` v4.1** 的白/蓝圆环准星在桌面、GIMP、浏览器全局可见且落笔自动隐藏不挡笔尖；配套 `scripts/fix_ding_rotation.sh` 修复 Ubuntu 26.04 DING 桌面图标在 Wayland 竖屏转横屏时的截断与短名幽灵提示；另有 **`dbr-pen-charger.py` v2** 驱动 `CPS8601` 磁吸无线充（`0.65s` 快速吸附检测 + 休眠前强制断电防带载）与鸿蒙风格顶部浮动通知胶囊。
5. **阶段 3c 真 `s2idle` 深度睡眠 + `bi_tcxo=0`（待机功耗降耗 16.7 倍至 `~0.315 W`，理论待机 ~3.75 天）+ 电源键平板手感**：在阶段 2d 双 DSI + DPU 真 DPMS 断电（`0007-phase2d-dpms-dpu-perf.patch`，`-0.877 W`、7/7 零花屏）基础上，合入 **8 个阶段 3 主线 6.12 休眠补丁 `kernel/patches/0008..0015`**（修复 DPU/CCI 唤醒、LPASS ADSP 100% 休眠、`camcc`/`fp5510` 释放 `mmcx`、DTS 互连 `state_synced=1`、`fastrpc TASK_FREEZABLE` 根治 SLPI 唤醒崩溃、USB HS-PHY 断时钟、UFS `spm_lvl=5`、以及 PCIe 主机 `deinit→reinit` 唤醒 `100 ms` 恢复 QCA6390 Wi-Fi 6），配合 **`dbr-powerkey-lock` v4.1**（两段式平板休眠：按电源键先立刻真 DPMS 息屏不断网秒唤醒，拔电息屏满 `/etc/dbr-w10/s2idle-delay-sec` 默认 10 分钟自动转入真 `s2idle` 挂起，插电充电默认 `/etc/dbr-w10/s2idle-on-ac=0` 不断网；通过 `/etc/dbr-w10/screenoff-mode` 支持 `s2idle`/`dpms`/`backlight` 一键免重启切换，保留 `开机键 + 音量-` 短按截屏与唤醒后 `1.5s` 防误触去抖，并完整恢复 GNOME 原生「挂起」）、**`dbr-sensor-proxy` v2.1** + **`dbr-knuckle-screenshot` v2.1**（`PrepareForSleep` + `SIGUSR1/SIGUSR2` 让 SLPI 100% 休眠）及可随时开关的 `dbr-wifi-pcie-pm`（`/etc/dbr-w10/wifi-pcie-sleep`），实测不插电纯 `s2idle` 稳定在 **`~81 mA` / `~0.315 W`**（相比原版 `5.3 W` 降耗 **16.7 倍**，详见 [`docs/DBR-W10_待机功耗优化与深度睡眠研究记录.md`](docs/DBR-W10_待机功耗优化与深度睡眠研究记录.md)）。
6. **SLPI 自动旋转、无极丝滑自动亮度与指关节双击截屏**：纯 Python `dbr-sensor-proxy`（`net.hadess.SensorProxy`）补偿 `rotation=90` 屏幕偏移实现四向精准自动旋转，外接蓝牙鼠标时自动保持横屏/当前方向不回跳竖屏；控制中心亮度条左侧太阳图标一键切换 60 fps 无极平滑自动亮度；新增 **`dbr-knuckle-screenshot`**（融合 400 Hz LIS2DW12 Z 轴冲击与本地 `32×50` 电容触摸矩阵）实现鸿蒙同款**指关节双击截屏**（附校准工具 `dbr-knuckle-calibrate`）。
7. **顶栏硬件监控扩展（`dbr-sysmon@dbr-w10`）、麦克风完整修复与虚拟键盘深度优化**：自研自适应浅/深色毛玻璃硬件监控面板（SM8250 大小核频率/温度折线、8 GB 内存分布、`wlp1s0` 实时网速折线、`dby-fg` 电池与 PD/PPS 实时功率、硬件旁路直供/限充快捷控制、集成紧凑版「相机助手」、Adreno 650 频率/温度、360° 刷新动画、两步防误触重启到 U-Boot/Fastboot，同时统一收紧顶栏右侧图标间距）；完成四扬声器 `TFA9874` + `ES7243E` 麦克风（`MultiMedia3` + `52-dbr-mic-s16.conf`）全链路调优；`scripts/patch_gjsosk.py` 为 GJS 屏幕键盘提供全量简体中文汉化、新增 **`68键紧凑布局 (65%)`**、修复自由拖动、长按连发定时器泄漏及 GNOME 50 空对象/设置按钮防抖/重载竞态等稳定性问题。
8. **PM8150B 硬件旁路直供（Bypass Charging）与充电上限保护**：基于 `dby-chg` 扩展硬件充电路径关断能力（[`drivers/bypass-chg/`](drivers/bypass-chg/)），在全流程 **968 组只读遥测实锤** 基础上（详见完整验证路径与开发记录 [`docs/DBR-W10_PM8150B旁路充电验证与开发记录.md`](docs/DBR-W10_PM8150B旁路充电验证与开发记录.md)），通过 `bypass_enable` 与 `charge_limit_pct`（`50%–95%` 含 `5%` 迟滞与 `≤20% / <3.70V` 低电兜底）在不掉 PD 9V 握手的前提下将 PM8150B 切换为系统直供（实测高负载下电池电流稳定在 `≈ -2.4 mA`、充电芯片降温 `18–22°C`）；配套 `71-dbr-bypass-chg.rules`（`plugdev` 组免 sudo 切换）、9 项宿主 C 单元测试、`install_bypass.sh` 自动原版备份与 `rollback_bypass.sh` 一键回滚。

---

## 重要警告与机型确认（刷机前必读）

> [!CAUTION]
> **1. 风险自担，务必先做 9008 全量备份并校验 `SHA256SUMS.txt`！**
> 解锁 Bootloader 与刷写底层分区存在变砖、丢失保修及数据清空风险。操作前**必须**使用高通 9008 工程线先运行 `./scripts/01_edl_probe_and_backup.sh probe` 验证握手，再运行 **`./scripts/01_edl_probe_and_backup.sh backup`** 完成全量备份并确认 SHA-256 校验通过，切勿在未备份原厂 `abl` / `boot` / `recovery` / `recovery_vbmeta` / `misc` / `oeminfo` / `modem` 的情况下写入任何分区。

> [!WARNING]
> **2. 切勿盲目套用 2021 款 MatePad 11 的 ABL 教程！**
> 2023 款（`DBR-W10` / `DBR-W00`）刷入 2021 款解锁 ABL 后**无法直接启动原厂鸿蒙系统**（仅能进 Fastboot / 引导第三方 U-Boot）。本项目是通过 **9008 备份 → 解锁 ABL → `recovery` 分区部署 U-Boot（`misc` 置 `boot-recovery`，`boot` 保持原厂未动）→ `reserved3` 分区引导主线 Linux FIT 镜像** 的完整链路运行 Ubuntu。

> [!NOTE]
> **物理按键与进入 9008 / Fastboot 实测手法（DBR-W10 · HarmonyOS 4.3 亲测）**
> - **进入高通 9008 工程模式（首选无损手法）**：插好高通 9008 工程线 → 在原厂鸿蒙 4.3 系统点击**「重启」** → 在**屏幕熄灭的那一瞬间**按住工程线上的 **9008 短接按钮持续 6–10 秒** → 确认平板**保持黑屏不再亮屏**后再松手，即稳进 `05c6:9008`（详见 [`docs/DBR-W10_刷机与备份操作手册.md`](docs/DBR-W10_刷机与备份操作手册.md)）。
> - **强制关机 / 重启**：同时长按 **`开机键 + 音量-`**。
> - **进入底层 Fastboot 刷机模式**：**插入 USB 数据线**后，同时按住 **`开机键 + 音量-`** 即可进入 ABL Fastboot。
> - **未插数据线时**：即使同时按住 **`开机键 + 音量-`**，设备仍会进入 **U-Boot** 启动流程（不会进入底层 Fastboot）。

> [!IMPORTANT]
> **3. 处理器平台与屏幕/触控批次确认**
> - 华为 2023 款 MatePad 11 柔光版（`DBR-W10`）同时存在 **骁龙 865（`SM8250`，本机实测 `soc_id=356` rev `2.1`、CPU 2.84 GHz、原厂 `dtbo.img` GPU `pwrlevels-0` 6 档封顶 `587 MHz`）** 与 **骁龙 870（`SM8250-AC`）** 批次，共用同一套 `qcom,sm8250` 主线驱动与原厂固件；当前 CPU 超大核运行在 2.84 GHz、GPU 稳定对齐原厂 587 MHz 6 档调频。
> - **面板与触控批次**：本仓库预编译 FIT 与 `dts/fcam-memfix.dts` 针对 **`190` 面板批次（`huawei,dbr-w00-190` / `novatek,nt36523`）+ `ILITEK_TDDI` 触控芯片（Chip PID `0x98821d03`，鸿蒙料号 `W358AX1100/1300`）**。本仓库另按上游 `110/190` 差异整理了实验性 **`110` 面板变体 [`dts/fcam-memfix-110.dts`](dts/fcam-memfix-110.dts)**（仅切换 `panel@0` `compatible` 为 `"huawei,dbr-w00-110", "novatek,nt36523"`，完整保留内存黑洞等修复），**但作者无 `110` 实机，未经实机验证、不保证 100% 可用**；若你的设备同时属于 **Novatek 联咏触控批次**，仍需参照上游 [yuuko-1410/dbr-w00-drivers](https://github.com/yuuko-1410/dbr-w00-drivers) 调整触控节点与驱动后自行编译 DTS 与 FIT。

> [!CAUTION]
> **4. 分区红线：日常更新 Linux 内核只刷 `reserved3`，绝不要覆写 `boot`！**
> 经实机核实：`recovery`（`sda19`）存放封装后的 **U-Boot**，`misc`（`sda4`）置 `boot-recovery`，`boot`（`sde9`）全程保留原厂 HarmonyOS 内核未动；`/dev/disk/by-partlabel/reserved3`（`sda13`，上限 24 MiB = `25,165,824` 字节）存放 Linux FIT 镜像（`.itb`）。日常更新内核切勿覆写 `boot`、`abl` 或 `xbl`！

> [!CAUTION]
> **5. 手写笔硬件红线：刷写内核、安装/替换驱动或测试休眠前，务必将华为 M-Pencil 从磁吸充电位取下！**
> **实机踩坑警示**：在刷写 FIT 内核、安装/更新或热重载任何驱动与服务（尤其是 `s2idle` 深度睡眠、`fastrpc`、`dbr_pen_probe`、`dbr-pen-charger` / `CPS8601` 磁吸充电或蓝牙服务）、以及进行休眠/挂起/强制重启测试期间，**请务必提前把华为 M-Pencil 从平板侧边磁吸充电位拿下来放在一旁，等全部刷写与重启稳定后再吸回**！实机开发过程中曾出现带笔测试驱动与深睡切换后，M-Pencil 笔端失灵无法恢复光标/压感的情况，切勿带笔操作以免把手写笔干废！

---

## 硬件适配状态（Hardware Support Matrix）

| 硬件模块 | 型号 / 控制器 | 状态 | 说明 |
| :--- | :--- | :---: | :--- |
| **SoC / CPU** | Qualcomm Snapdragon 865 / 870 (`SM8250` 家族 8 核) | ✅ 正常 | 8 核全开（本机 `soc_id=356` 2.84 GHz），内存黑洞修复后高负载零死机 |
| **GPU** | Adreno 650 (`freedreno`) | ✅ 正常 | 6 档频率（`305–587 MHz`）与原厂 `dtbo.img` `pwrlevels-0` 完全一致 |
| **显示屏幕** | 1600×2560 120Hz DSI 柔光屏（`190` 批次） | ✅ 正常 | GNOME Wayland 流畅运行，`RT4539` 背光正常；阶段 2d 已攻克双 DSI + DPU 真 DPMS 零花屏开关 |
| **手指触控** | `ILITEK_TDDI` (SPI) | ✅ 正常 | `dbr_pen_probe.ko` (v5) 接入 `drm_panel_follower` + 过滤 `0xFFFF` 异常帧 + `poll()` 低延迟唤醒 |
| **手写笔输入与光标** | 华为 M-Pencil 2 代 + `libdbr-stylus-cursor.so` v4.3 | ✅ 正常 | 240 Hz 压感/倾角 + 四向自动旋转 + 低延迟；Pre-Wayland 专属悬停准星（落笔隐藏）+ 封死旋转残留黑箭头 |
| **手写笔充电与浮动通知** | `CPS8601` (`i2c-3 0x41`) + `osk-button@dbr-w10` | ✅ 正常 | `0.65s` 快速磁吸检测 + 鸿蒙风格顶部悬浮充电胶囊（同时覆盖平板 USB-C PD 快充与蓝牙外设电量通知） |
| **重力 / 光线传感器** | SLPI FastRPC (`dbr-sensor-proxy`) | ✅ 正常 | 90° 偏移补偿四向自动旋转 + 蓝牙鼠标保横屏 + 亮度条左侧一键 60 fps 丝滑自动亮度 |
| **指关节与快捷键截屏** | LIS2DW12 + 电容矩阵 / `pm8941` | ✅ 正常 | `dbr-knuckle-screenshot` 指关节双击截屏（含校准工具）+ `开机键 + 音量-` 短按截屏 |
| **前置摄像头** | SK Hynix `HI846` (8MP) | ✅ 正常 | `gpio153` EGPIO + 5 色温原厂 CCM & SoftISP 色彩校准 + 全局 `1x–4x` 实时数字变焦 + 横屏正立 + 微信/会议默认调用 |
| **后置摄像头** | Samsung `S5K3L6` (13MP) + `FP5510` | ✅ 正常 | 5 色温原厂 CCM & SoftISP 色彩校准 + **原生 CDAF 连续自动对焦（CAF）** + **全局 `1x–4x` 实时数字变焦** + 横屏 180° 正立；支持「相机助手」一键对焦/手动滑块与通话中热切换 |
| **四扬声器** | 4× NXP `TFA9874` (`i2c-3 0x34..37`) | ✅ 正常 | `snd-soc-dbr-tfa9874.ko` + UCM + WirePlumber `S16LE` 48kHz 调优 |
| **麦克风** | `ES7243E` | ✅ 正常 | UCM2 `MultiMedia3 Mixer QUAT_MI2S_TX` + `52-dbr-mic-s16.conf` 调优，录音与语音通话人声正常 |
| **Wi-Fi 6** | Qualcomm `QCA6390/6391` (`ath11k_pci`) | ✅ 正常 | 亮屏关闭 Wi-Fi Power Save 保证低延迟，息屏由 `dbr-screenoff-powersave` 自动切换省电 |
| **蓝牙** | WCN685x / QCA6390 BT | ✅ 正常 | 支持音频、键鼠与 M-Pencil 2/3 保活，蓝牙耳机/键鼠连接时自动弹窗显示电量 |
| **USB Type-C OTG** | `dwc3` / `qcom-pmic-tcpm` | ✅ 正常 | 支持外接 U 盘、移动硬盘、键鼠、扩展坞与 USB CDC-NCM 网卡（`dbr-usb-ncm.sh`） |
| **电池与充电** | `dby_chg` / `dby_fg_readonly` | ✅ 正常 | 电量/功率读取、PD/PPS 快充、PM8150B **硬件旁路直供与 50%–95% 充电上限**（实测电芯 `≈ -2.4 mA`）及浮动提示 |
| **锁屏息屏 / 电源键** | `pm8941_pwrkey` + `dbr-powerkey-lock` v4.1 | ✅ 正常 | `dts` 已补 `wakeup-source;`；默认两段式休眠（先真 DPMS 秒亮不断网 → 拔电 10 分钟自动挂起 `s2idle`，充电不断网），支持 `/etc/dbr-w10/{screenoff-mode,s2idle-delay-sec,s2idle-on-ac}` 免重启调节与原生 GNOME 挂起 |
| **顶栏状态监控与虚拟键盘** | `dbr-sysmon@dbr-w10` + `patch_gjsosk.py` + `fix_ding_rotation.sh` | ✅ 正常 | 顶栏紧凑单胶囊硬件监控弹窗（集成旁路直供/限充、相机助手）；GJS OSK 全量中文 + 68 键；修复 DING Wayland 旋转截断 |
| **内置分区防护** | udev 规则 | ✅ 正常 | `99-hide-internal-ufs.rules` 隐藏原厂 UFS 小卷，避免误挂载（不影响外接 OTG） |
| **真 DPMS & 深度睡眠 (`s2idle`)** | `0007..0015` 补丁集 + 全套 `system-sleep` 钩子 | ✅ 阶段 3c 已完成 | 阶段 3c 真 `s2idle` + `bi_tcxo=0` + ADSP/SLPI 100% 休眠 + UFS `spm_lvl=5` + PCIe `deinit→reinit`（`100 ms` 恢复 Wi-Fi 6），实测待机 **`~0.315 W`（`~81 mA`，较 5.3 W 降耗 16.7×、理论约 3.75 天）**，详见 `docs/DBR-W10_待机功耗优化与深度睡眠研究记录.md` |
| **底部磁吸键盘触点** | 底部 3-Pin Pogo Pin 接口 | ⏳ 未适配 | 仅标准蓝牙模式打字免驱（可配合 `bt-pair-accessory.sh` 配对）；**底部 3 触点供电及私有 Pogo Pin 通信协议尚未在设备树与内核中适配** |
| **合盖自动息屏（霍尔）** | `gpio113` (`lid-switch`) | ⚠️ 主动屏蔽 | 因 `gpio113` 存在极性反相/幽灵误触风险且会与 `dbr-powerkey-lock` 两段式休眠抢控制权，现由 `dbr-unbind-lid.service` 主动解绑防误黑屏；默认不支持合盖自动息屏 |

---

## 六大核心技术攻关实录

### 1. 根治随机单核硬死机：双 `/memory` 节点内存黑洞修复

**现象**：日常在浏览器下载大文件、解压大型 `.deb`（如 1.6 GB 飞书）、或打开多个重负载页面时，随机一颗 CPU 核心会在无任何内核报错的情况下永久卡死（`rcu_preempt detected stalls` 且 `Sending NMI` 无回显）。

**根因定位**：
1. 社区原版设备树中同时存在 `memory@80000000`（U-Boot 会修正避开 `0xbbb00000..0xc0000000` 69 MB XPU 固件黑洞）与尾部未带 unit-address 的重复占位节点 `memory { reg = <0x00 0x80000000 0x00 0x80000000>; };`，Linux 取并集把 69 MB 黑洞重新放回了 `Zone DMA`。
2. 对照原厂 `xbl.bin` 的 `uefiplat.cfg`，`0x80000000..0x90500000` 区间还漏标了 4 处共 6.3 MB `no-map` 保留区，且 `memory@b0400000` 长度 `0x800` 未按 4 KB 对齐。

**核心 DTS 修复（[`dts/fcam-memfix.dts`](dts/fcam-memfix.dts)）**：
```diff
--- a/fcam.dts
+++ b/dts/fcam-memfix.dts
@@ -4,7 +4,7 @@
-	model = "HUAWEI MatePad 11 (2023) DBR-W00";
+	model = "HUAWEI MatePad 11 (2023) DBR-W10";
@@ -917,11 +917,31 @@
 		memory@b0000000 {
 			reg = <0x00 0xb0000000 0x00 0x400000>;
+			no-map;
+		};
+		memory@80600000 {
+			reg = <0x00 0x80600000 0x00 0x100000>;
+			no-map;
+		};
+		memory@80894000 {
+			reg = <0x00 0x80894000 0x00 0x6c000>;
 			no-map;
 		};
+		memory@85e00000 {
+			reg = <0x00 0x85e00000 0x00 0x400000>;
+			no-map;
+		};
+		memory@8681e000 {
+			reg = <0x00 0x8681e000 0x00 0xe2000>;
+			no-map;
+		};
 		memory@b0400000 {
-			reg = <0x00 0xb0400000 0x00 0x800>;
+			reg = <0x00 0xb0400000 0x00 0x1000>;
 			no-map;
 		};
@@ -7510,11 +7530,6 @@
-	memory {
-		device_type = "memory";
-		reg = <0x00 0x80000000 0x00 0x80000000>;
-	};
```

---

### 2. 前置摄像头（`HI846` 8MP）点亮：`gpio153` EGPIO 破局
- 定位前摄 1.2V 数字供电控制引脚 **`gpio153`（`CAM_FRONT_VDIG`，物理地址 `0x0f199000`）** 属于 SM8250 **EGPIO**，主线 `pinctrl-sm8250.c` 漏配 `egpio_present/egpio_enable`。
- 在 `drivers/front-cam/hi846.c` 上电前将 `0x0f199000` 的 `BIT(12)` 置 1 接管引脚，配合原厂 24 MHz 4-lane 序列（`hi846_dbr_regs.h`）完整出图。

---

### 3. 双摄切换、色彩校准、原生自动对焦（CAF）、全局数字变焦与通用虚拟摄像头
- **切换黑屏与横屏方向**：修复 `i2c-qcom-cci` runtime PM 唤醒后队列 FSM 卡死（`-110`）与 `qcom-camss` 停流/启流回滚缺陷；为 `hi846` / `s5k3l6` 增加 `rotation` 参数（`99-dbr-camera-rotation.conf`：前 `0°` / 后 `180°`）。
- **偏色根治 + 原生 CDAF 自动对焦 + 全局数字变焦**：提取双摄 5 色温 CCM + 黑电平 `3584`（`hi846.yaml` / `s5k3l6.yaml`）；[`fix-softisp-blc-and-init.patch`](drivers/camera-fixes/libcamera-patch/fix-softisp-blc-and-init.patch) 修复 `libcamera 0.7.0` SoftISP 偏色与首帧崩溃；新增 [`add-softisp-cdaf-and-zoom.patch`](drivers/camera-fixes/libcamera-patch/add-softisp-cdaf-and-zoom.patch) 在 `SwStatsCpu` 增加每帧中心 ROI 多尺度 Brenner 清晰度统计、在 `SimplePipeline`/`SoftwareIsp` 打通 `CameraLens`（`fp5510`）并新增 `src/ipa/simple/algorithms/af.cpp` 实现连续自动对焦（CAF / 单次 / 手动），同时在 `DebayerCpu` 内置 `1.0x–4.0x` 全局实时双线性数字变焦，**系统自带 GNOME 相机、浏览器与视频会议全部原生生效**。
- **微信 / QQ / 飞书 / 腾讯会议通用摄像头 +「相机助手」v2.0**：`v4l2loopback`（`/dev/video20` 默认前置、`/dev/video21` 后置）+ 零空闲占用接力 `dbr-vcam-relay` v2.0（后置 `1920×1080` / 前置 `1600×900` 采集下采样至 `1280×720`，`1.5x` 变焦接近无损，自动识别原生 SoftISP 心跳避免双重变焦/抢马达，并在 Ubuntu 覆盖 `libcamera` 时自动无感兜底）+ GTK4 浮窗 `dbr-camera-panel` v2.0 & 顶栏 `dbr-sysmon@dbr-w10`（实时 `1x–4x` 变焦、CAF/一键对焦、四档预设与 `0..1023` 滑块及通话热切换）。

---

### 4. 华为 M-Pencil 2 代（240 Hz 压感/倾角 + 四向自动旋转 + 低延迟 + 磁吸无线充）与触控修复
- **`dbr_pen_probe.ko`（v5）**：接入 `drm_panel_follower`、`ILITEK_TDDI` 异常帧过滤、事件驱动 `poll()` 低延迟唤醒，以及 `cmd_lock → mask_irq() → fix_lock` 锁序修复锁屏唤醒死锁。
- **`dbr-mpencil.py`（v3.4）**：通过 BlueZ `ObjectManager` 自动识别已配对的华为 M-Pencil（按 `0000fe40` / `v12d1p10a5` / `M-Pencil` 匹配，同时支持 `DBR_PEN_MAC` 环境变量覆盖），不再硬编码蓝牙 MAC；内置完整的 **HPP3（`0xfe41`）初始化与自动纠频握手**（连接/亮屏/摘笔自动同步 `W358AX1300/1100` Incell 参数与 `205/174 [0xcd, 0xae]` 工作频点，并在 `0x55`/`0x58` 报出非本机频点时自动拉回，杜绝休眠或复位后“压感正常但无光标”的错频失联）、Mutter `DisplayConfig` 四向自动旋转、`0.15s` 离屏抬笔看门狗与 `PrepareForSleep` 休眠前优雅断连（已信任笔依赖 BlueZ 被动回连，仅磁吸吸附时单次主动连接，可选 `DBR_PEN_ACTIVE_RECONNECT=1` 恢复旧策略）；配套 `pen-link-keepalive.py`（兼容 M-Pencil 2/3 代）保持 GATT 0xfe42 保活订阅。
- **`dbr-pen-charger.py`（v2）**：驱动 `CPS8601`（`i2c-3 0x41`）实现 `0.65s` 快速吸附检测与磁吸无线充电，并带 `PrepareForSleep` 延迟休眠锁（进深睡前主动断电防带载）。

---

### 5. 双 DSI 开屏零花屏、阶段 2d 真 DPMS 与阶段 3c 真 `s2idle` 两段式休眠（`v1.1.0`）
- **开屏花屏 / 半屏黑屏根因**：
  1. `gnome-shell` 默认启用高通 UBWC 压缩扫描（`modifier=0x500000000000001`）在双 Layer Mixer 上半屏引发彩色马赛克；通过 `/etc/environment.d/91-dbr-mutter-noubwc.conf`（`MUTTER_DEBUG_USE_KMS_MODIFIERS=0` + `FD_MESA_DEBUG=noubwc`）切回线性扫描输出（保留完整 `FD650` 硬件加速）彻底消除。
  2. 主线 6.12 `msm_dpu` + `NT36523` 双 DSI 在反复 `DPMS OFF → ON` 通道重建时易发生两路错相或下半屏黑屏；阶段 2d 补丁 [`0007-phase2d-dpms-dpu-perf.patch`](kernel/patches/0007-phase2d-dpms-dpu-perf.patch) 根治双 DSI 同步后，配合 `libdbr-no-dpms.so` 避免 `gsd-power` 与用户态竞态，实现 7/7 零花屏真 DPMS 开关。
- **阶段 3c 真 `s2idle` 与两段式平板休眠**：
  - 合入 8 个阶段 3 补丁 [`0008..0015`](kernel/patches/)（修复 DPU/CCI 唤醒、LPASS ADSP / SLPI 双 100% 休眠、`fastrpc TASK_FREEZABLE` 根治唤醒崩溃、USB HS-PHY、UFS `spm_lvl=5` 与 PCIe `deinit→reinit` `100 ms` 恢复 Wi-Fi 6），彻底解除 `v1.0.x` 时代的 `s2idle` 禁用限制（移除旧 `99-dbr-disable-suspend.conf`，改用 `99-dbr-s2idle.conf` 并恢复 GNOME 原生「挂起」）；
  - 用户服务 **`dbr-powerkey-lock` v4.1** 接管 `pm8941_pwrkey`：**短按（< 1.2s）**立刻锁屏并进入真 DPMS（秒亮、不断网），**拔电息屏满 10 分钟**（`/etc/dbr-w10/s2idle-delay-sec`）自动转入真 `s2idle` 深睡（实测 `~0.315 W` / `~81 mA`），**插电充电默认不断网**（`/etc/dbr-w10/s2idle-on-ac=0`），**长按（≥ 1.2s）**唤出原生关机弹窗，唤醒自动 armed `1.5s` 电源键去抖，并支持 `/etc/dbr-w10/screenoff-mode` 免重启在 `s2idle` / `dpms` / `backlight` 间一键切换。

---

### 6. 四扬声器 `TFA9874`、USB OTG/NCM 与桌面调优
- 四扬声器 `snd-soc-dbr-tfa9874.ko` + UCM + WirePlumber `S16LE`；
- `dbr-usb-ncm.service`（`/usr/local/sbin/dbr-usb-ncm.sh`）保留串口并将 USB Gadget 切换为跨平台兼容的 CDC-NCM 网卡；
- `dbr-cpu7-stability.service` + `99-dbr-stability.conf` + `zz-dbr-wifi-no-ps.conf` + 顶栏虚拟键盘扩展 `osk-button@dbr-w10`。

---

## 仓库目录结构

```text
.
├── README.md                         # 本说明文档
├── AGENTS.md                         # 给 AI 助手的自动化刷机与适配操作规范
├── LICENSE                           # GPL-2.0-only（内核模块/DTS）+ MIT（脚本/文档）
├── docs/                             # 详细操作手册、硬件验证规范与历史排障归档
│   ├── DBR-W10_刷机与备份操作手册.md            # 全流程人机双读刷机步骤手册（含鸿蒙 4.3 进 9008 手法与 AI 门禁）
│   ├── DBR-W10_PM8150B旁路充电验证与开发记录.md  # PM8150B 只读遥测实锤数据 + 六阶段强制验证路径
│   ├── DBR-W10_待机功耗优化与深度睡眠研究记录.md # 阶段 1 → 阶段 3c 真 s2idle (~0.315W) 完整攻关与硅片实证记录
│   └── DBR-W10_Ubuntu刷机与排障交接记录.md
├── tools/
│   ├── README.md                     # macOS / Linux 安装 bkerler/edl 与 platform-tools 指引
│   └── README_Windows.md             # Windows 驱动（9008 / Fastboot）与工具一键安装指引
├── dts/                              # 最终修复版设备树源码（含内存黑洞修复与 pm8941-pwrkey wakeup-source）与 FIT 描述
│   ├── fcam-memfix.dts               # 190 面板批次（已实机验证）
│   ├── fcam-memfix-110.dts           # 110 面板批次实验性变体（未经 110 实机验证，不保证 100% 可用）
│   └── dbr-w00-fcam-memfix.its
├── kernel/
│   └── patches/
│       ├── 0007-phase2d-dpms-dpu-perf.patch               # 阶段 2d 真 DPMS / 双 DSI / DPU 防花屏核心补丁
│       ├── 0008-phase3a-s2idle-resume-fixes.patch         # 阶段 3a s2idle 唤醒修复（DPU/CCI）
│       ├── 0009-phase3d-lpass-adsp-sleep-pm.patch         # 阶段 3d LPASS 音频休眠释放 ADSP
│       ├── 0010-phase3e-camcc-mmcx-pm.patch               # 阶段 3e camcc 休眠释放 mmcx
│       ├── 0011-phase3b-dts-icc-active-only-disable-tz-nodes.patch # 阶段 3b DTS 互连 sync_state 与 TZ 节点清理
│       ├── 0012-phase3-fastrpc-freezable-wait-slpi-s2idle.patch    # 阶段 3 FastRPC TASK_FREEZABLE 根治 SLPI 唤醒崩溃
│       ├── 0013-phase3c-snps-femto-v2-clk-suspend.patch   # 阶段 3c USB HS-PHY 休眠释放 bi_tcxo
│       ├── 0014-phase3c-ufs-qcom-fix-phy-power-count-spm5.patch    # 阶段 3c UFS spm_lvl=5 PHY 计数修复
│       └── 0015-phase3c-pcie-qcom-suspend-deinit-resume-reinit.patch # 阶段 3c PCIe 休眠反初始化与 100ms 链路重建
├── drivers/                          # 自编译内核模块源码、补丁与用户态拦截库
│   ├── bypass-chg/                   # PM8150B 硬件旁路直供与充电上限驱动（README / dby-chg.c / 单测 / 安装与回滚脚本）
│   ├── pen-probe/                    # dbr_pen_probe.c (v5: drm_panel_follower + poll 低延迟唤醒)
│   ├── front-cam/                    # hi846.c + hi846_dbr_regs.h + fp5510.c
│   ├── camera-fixes/                 # CAMSS/CCI/S5K3L6 内核补丁 + libcamera 0.7.0 SoftISP 补丁
│   ├── no-dpms/                      # dbr-no-dpms.c + Makefile (可选：背光模式下拦截 gsd-power DPMS 关屏)
│   ├── stylus-cursor/                # dbr-stylus-cursor.c (v4.3: Pre-Wayland 事件分流 + 双渲染器封死旋转残留黑箭头) + Makefile
│   ├── es7243e-fix/                  # es7243e.c + Makefile (SM8250 gpio159 EGPIO 麦克风认领与 ALSA 增益修复)
│   └── tfa9874-fix/                  # dbr-tfa9874.c + dbr-tfa9874-tables.h
├── firmware/
│   └── README.txt                    # 9008 Loader / ABL 放置说明（仓库不含闭源二进制）
├── scripts/                          # 跨平台（Windows PowerShell / macOS / Linux）9008 备份、解锁、回滚与桌面补丁脚本
│   ├── windows/                      # Windows 原生 PowerShell 5.1/7+ 脚本（00/01/02/03/99）
│   ├── 00_check_env.sh
│   ├── 01_edl_probe_and_backup.sh
│   ├── 02_prepare_unlock_abl.sh
│   ├── 99_edl_restore_harmonyos.sh
│   ├── fix_ding_rotation.sh          # Ubuntu 26.04 DING 桌面图标 Wayland 旋转截断 + 短文件名幽灵提示修复脚本
│   ├── install-all-on-tablet.sh      # 平板端一键全自动部署脚本（支持 --dry-run / --skip-bypass）
│   └── patch_gjsosk.py               # GJS 屏幕键盘全量简体中文汉化 + 68 键布局 + GNOME 50 稳定性与防连发泄漏补丁
└── rootfs-overlay/                   # 平板 Ubuntu 端自定义配置、服务与扩展
    ├── etc/
    │   ├── dbr-w10/                  # screenoff-mode, s2idle-delay-sec (600), s2idle-on-ac (0), wifi-pcie-sleep (1)
    │   ├── environment.d/            # 90-dbr-libcamera-softisp.conf, 91-dbr-mutter-noubwc.conf
    │   ├── modules-load.d/           # dbr-hardware.conf, dbr-camera.conf, dbr-pen-probe.conf, 99-dbr-v4l2loopback.conf
    │   ├── modprobe.d/               # 99-dbr-stability.conf, 99-dbr-camera-rotation.conf, 99-dbr-v4l2loopback.conf
    │   ├── NetworkManager/
    │   ├── systemd/
    │   │   ├── logind.conf.d/        # 99-dbr-powerkey.conf
    │   │   ├── sleep.conf.d/         # 99-dbr-s2idle.conf (AllowSuspend=yes, SuspendState=freeze)
    │   │   ├── system/               # 10 个硬件/息屏省电/传感器/指关节系统服务 + logind/udevd/oomd 防看门狗误杀 drop-in
    │   │   └── user/                 # dbr-vcam-relay, dbr-camera-tray, dbr-powerkey-lock + gsd-power / gnome-shell / pipewire drop-in
    │   ├── udev/rules.d/             # 70-dbr-powerkey.rules (含音量减与 uinput), 71-dbr-bypass-chg.rules, 80-dbr-mpencil.rules, 99-dbr-dma-heap.rules 等
    │   └── wireplumber/wireplumber.conf.d/ # 51-dbr-speaker-s16.conf, 52-dbr-mic-s16.conf, 99-dbr-ignore-v4l2loopback.conf
    ├── usr/
    │   ├── lib/systemd/system-sleep/ # dbr-slpi-sensors-sleep, dbr-usb-pm-sleep, dbr-wifi-pcie-pm, dbr-pen-charger-sleep, dbr-ilitek-resume
    │   ├── local/bin/                # dbr-mpencil.py (v3.4), dbr-pen-charger.py (v2), dbr-sensor-proxy (v2.1), dbr-knuckle-screenshot (v2.1), dbr-powerkey-lock (v4.1) 等
    │   ├── local/sbin/               # dbr-usb-ncm.sh, dbr-screenoff-powersave
    │   └── share/
    │       ├── alsa/ucm2/
    │       ├── applications/         # dbr-camera-panel.desktop
    │       └── libcamera/ipa/simple/ # hi846.yaml, s5k3l6.yaml
    └── gnome-extensions/
        ├── osk-button@dbr-w10/       # 自动旋转保横屏 + 丝滑自动亮度 + 专属笔光标 + 快充/旁路直供/蓝牙浮动通知
        └── dbr-sysmon@dbr-w10/       # 顶部状态栏硬件监控胶囊 + 旁路直供/限充控制 + 集成相机助手 + 顶栏间距统一
```

---

## Release 产物下载总表（推荐直接下载最新整合版 `v1.1.2`）

所有预编译二进制均已整合进 **[Release `v1.1.2`](https://github.com/mistao-ai/huawei-matepad11-2023-dbr-w10-linux/releases/tag/v1.1.2)**（全量自包含、已去重、目录层级统一，使用独立文件名 `SHA256SUMS-v1.1.2.txt` 校验）：

| 文件名 | 用途 | 解压 / 刷入目标 | SHA-256 |
| :--- | :--- | :--- | :--- |
| `dbr-w10-phase3c-s2idle.itb` | Linux 6.12.0 阶段 3c 深度睡眠版 FIT 内核（含内存黑洞修复、前摄、阶段 2d 真 DPMS 与 `0008..0015` 真 `s2idle` 全套补丁） | 刷入 `reserved3`（`sda13`） | `0187dab2a4c796db99d1b1a6ae11e876e7b61e921920fe9e8e34fe9febb06561` |
| `u-boot.bin` | 原版无美化 U-Boot v2026.10（修正型号 `DBR-W10`） | 用原厂 `recovery.img` 封装后刷入 `recovery` | `50ac10b6850fe4ec0e6d1e9b6db9b0df492d6cdbc30032a7cf1c858c8e4fe92c` |
| `modules-6.12.0.tar.gz` | 主线 6.12.0 基础内核模块（顶层含 `6.12.0/`） | `tar -xzf ... -C /usr/lib/modules/` | `a65a0f50b3c29ca8d001a580ec7295f2f02833de81e70fc2b17a2f97cb87573e` |
| `dbr-w10-all-extra-modules-6.12.0-v1.1.0.tar.gz` | 全部 **17 个**自编译/修复模块整合去重包（升级 `dbr_pen_probe` v5、`fp5510`、`i2c-qcom-cci`，新增 `fastrpc TASK_FREEZABLE`、`camcc-sm8250` 与 5 个 LPASS/ADSP 休眠模块 + 旁路 `dby-chg.ko`） | `tar -xzf ... -C /usr/lib/modules/6.12.0/` | `1dd23a95a81c020c927efa0f155176f9c7e50e25f28cd3f1fd0a05bc7c2684ab` |
| `dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz` | Ubuntu 26.04 `libcamera 0.7.0` 已签名 SoftISP 补丁包（含**偏色修复 + 原生后置 CDAF 自动对焦 + 全局 `1x–4x` 实时数字变焦**与双摄调色表） | `tar -xzf ... -C /` | `47db913b1b36b183667944a5b8cd60ffe2338dd655db95aa433e9b94333b5e83` |
| `dbr-w10-hexagonrpcd-slpi-arm64.tar.gz` | 开源补丁版 `dbr-hexagonrpcd` + `libhexagonrpc.so.0.5`（支持可写 overlay；不含闭源 `persist` 校准） | `tar -xzf ... -C /` | `13262b0378f415a5d45789f6a88b45b087e4ac63bbab6093768b9bb2096a903b` |
| `SHA256SUMS-v1.1.2.txt` | 以上 6 个文件的统一 SHA-256 校验清单 | `sha256sum -c SHA256SUMS-v1.1.2.txt` | — |

---

## 快速上手指南

> [!TIP]
> **给 AI 编程助手用户**：Clone 本仓库并下载 Release `v1.1.2` 后，直接让 AI 先阅读根目录的 **`AGENTS.md`** 即可按安全红线与固定流程操作。

### 一、准备宿主环境并完成 9008 全量备份（支持 Windows / macOS / Linux，刷机前强制步骤）
1. 按 [`tools/README.md`](tools/README.md)（macOS / Linux）或 [`tools/README_Windows.md`](tools/README_Windows.md)（Windows）安装 `bkerler/edl` 与 `adb` / `fastboot`；自行准备 SM8250 签名 Firehose Loader 并放入 `firmware/` 目录（详见 [`firmware/README.txt`](firmware/README.txt)）。
2. 平板按「鸿蒙 4.3 点重启 → 灭屏瞬间按住 9008 工程线按钮 6–10 秒确认不亮屏再松手」进入 Qualcomm HS-USB QDLoader 9008 模式，先执行环境检查与只读握手，再执行**全量备份**（切勿省略 `backup` 参数！）：
   ```bash
   # macOS / Linux：
   ./scripts/00_check_env.sh
   ./scripts/01_edl_probe_and_backup.sh probe    # 第 1 步：只读探测（约 5 秒，零写入）
   ./scripts/01_edl_probe_and_backup.sh backup   # 第 2 步：全量备份并自动校验 SHA256SUMS.txt

   # Windows (PowerShell 5.1 / 7+)：
   powershell -ExecutionPolicy Bypass -File .\scripts\windows\00_check_env.ps1
   powershell -ExecutionPolicy Bypass -File .\scripts\windows\01_edl_probe_and_backup.ps1 -Mode probe
   powershell -ExecutionPolicy Bypass -File .\scripts\windows\01_edl_probe_and_backup.ps1 -Mode backup
   ```
3. 确认屏幕输出 `✅ 备份与 SHA-256 完整性校验全部通过！` 后，将 `backups/<时间戳>/priority/` 与 `gpt/` 额外备份到外置硬盘或云盘，再进入后续写入步骤。

### 二、安装 U-Boot、稳定版 FIT 与 Ubuntu 26.04 ARM64
1. 按 [`docs/DBR-W10_刷机与备份操作手册.md`](docs/DBR-W10_刷机与备份操作手册.md) 刷入解锁 ABL → 用本机原厂 `recovery.img` 封装 `u-boot.bin` 后在**插线 + `开机键 + 音量-`** 底层 Fastboot 下刷入 `recovery` 与 `recovery_vbmeta`。
2. 将校验通过的 `dbr-w10-phase3c-s2idle.itb` 刷入 **`reserved3`** 分区。
3. 在 `userdata` 分区格式化并部署 Ubuntu 26.04 LTS ARM64 根文件系统。

### 三、目标系统依赖、内核模块与服务部署（在平板上执行）

> [!WARNING]
> **部署前提醒**：如果你的华为 M-Pencil 正吸附在平板侧边磁吸充电位上，请**先取下放到一边**再执行驱动安装与重启，避免驱动/充电服务切换期间带载损伤手写笔！

> [!TIP]
> **推荐：一条命令全自动一键部署（对齐 Release `v1.1.2`）**  
> 在平板 Ubuntu 26.04 桌面终端里，将 Release `v1.1.2` 下载到 `./release-v1.1.2/` 后，以**普通桌面用户（勿加 `sudo`）**运行：
> ```bash
> # 可先 --dry-run 预览全部动作，确认无误后去掉 --dry-run 正式执行：
> ./scripts/install-all-on-tablet.sh --release-dir ./release-v1.1.2 --dry-run
> ./scripts/install-all-on-tablet.sh --release-dir ./release-v1.1.2
> ```
> 该脚本会自动校验 `SHA256SUMS-v1.1.2.txt`、安装依赖并加入 `video/input/plugdev` 组、**先自动备份原版 `dby-chg.ko` 至 `/usr/lib/modules/6.12.0/backup-orig/`** 再解压全部 17 个修复模块（如需暂不启用旁路驱动可加 `--skip-bypass`）、安装含原生 CDAF 自动对焦与全局变焦的 SoftISP 包和 `dbr-hexagonrpcd`、编译两个轻量 `.so` 拦截库、合并 `rootfs-overlay/`、启用阶段 3c `s2idle` 挂起与两段式平板休眠（拔电锁屏 10 分钟深睡、充电不断网），最后自动打印验收清单。如需手动逐步执行，可参考下方分步命令：

1. 安装 Ubuntu 26.04 运行依赖并将桌面用户加入 `video`、`input`、`plugdev` 组（`plugdev` 用于免 sudo 切换旁路直供/限充，加组后需重新登录生效）：
   ```bash
   sudo apt update
   sudo apt install -y build-essential gettext iw i2c-tools v4l-utils \
     python3-dbus python3-gi gir1.2-gtk-4.0 gir1.2-adw-1 \
     gir1.2-dbusmenu-glib-0.4 gir1.2-gstreamer-1.0 \
     gstreamer1.0-pipewire gstreamer1.0-plugins-good
   sudo usermod -aG video,input,plugdev "$USER"
   ```
2. 按顺序解压 `v1.1.2` 内核模块与 `libcamera` SoftISP 补丁包（**先备份原版 `dby-chg.ko` 再覆盖整合修复包**，精确覆盖无重复）：
   ```bash
   sha256sum -c SHA256SUMS-v1.1.2.txt
   sudo tar -xzf modules-6.12.0.tar.gz -C /usr/lib/modules/
   sudo install -d /usr/lib/modules/6.12.0/backup-orig
   sudo cp -a /usr/lib/modules/6.12.0/kernel/drivers/power/supply/dby-chg.ko /usr/lib/modules/6.12.0/backup-orig/dby-chg.ko
   sudo tar -xzf dbr-w10-all-extra-modules-6.12.0-v1.1.0.tar.gz -C /usr/lib/modules/6.12.0/
   sudo depmod -a 6.12.0
   # 检查确认无重复模块警告：
   depmod -nv 6.12.0 2>&1 | grep -i -E 'duplicate|warning' || echo "depmod clean"

   # Ubuntu 26.04 (libcamera 0.7.0-1ubuntu2) 直接安装偏色补丁与调色表：
   sudo tar -xzf dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz -C /
   # 可选：安装开源补丁版 dbr-hexagonrpcd（需另从本机 persist 只读提取传感器校准表至 /var/lib/dbr-sensors）
   sudo tar -xzf dbr-w10-hexagonrpcd-slpi-arm64.tar.gz -C / && sudo ldconfig
   ```
3. 合并 `rootfs-overlay/`、安装 GNOME 扩展、启用阶段 3c `s2idle` 两段式休眠与全部服务：
   ```bash
   sudo cp -a rootfs-overlay/etc/. /etc/
   sudo cp -a rootfs-overlay/usr/. /usr/
   sudo rm -f /etc/systemd/sleep.conf.d/99-dbr-disable-suspend.conf
   sudo chmod 755 /usr/local/bin/dbr-* /usr/local/bin/bt-pair-accessory.sh \
     /usr/local/bin/pen-link-keepalive.py /usr/local/sbin/dbr-usb-ncm.sh \
     /usr/local/sbin/dbr-screenoff-powersave /usr/lib/systemd/system-sleep/dbr-*

   # 本机编译安装 2 个轻量用户态拦截库（耗时各 < 1 秒）：
   # 1) libdbr-no-dpms.so：防止 gsd-power 与 dbr-powerkey-lock 竞态拆链
   # 2) libdbr-stylus-cursor.so：消除 Mutter 50 手写笔残留鼠标光标
   make -C drivers/no-dpms && sudo make -C drivers/no-dpms install
   make -C drivers/stylus-cursor && sudo make -C drivers/stylus-cursor install

   # 安装自研 GNOME 扩展（平板控制中心/通知/手写笔光标 + 顶栏硬件监控）并统一顶栏右侧间距
   mkdir -p ~/.local/share/gnome-shell/extensions
   cp -a rootfs-overlay/gnome-extensions/osk-button@dbr-w10 ~/.local/share/gnome-shell/extensions/
   cp -a rootfs-overlay/gnome-extensions/dbr-sysmon@dbr-w10 ~/.local/share/gnome-shell/extensions/
   gnome-extensions enable osk-button@dbr-w10 || true
   gnome-extensions enable dbr-sysmon@dbr-w10 || true
   gsettings set org.gnome.shell.extensions.appindicator compact-mode-enabled false || true

   # 可选：若已安装上游 GJS OSK（gjsosk@vishram1123.com），一键注入简体中文汉化、68键布局与防连发泄漏修复
   [ -d ~/.local/share/gnome-shell/extensions/gjsosk@vishram1123.com ] && python3 scripts/patch_gjsosk.py

   # 启用阶段 3c s2idle 挂起（保持禁用休眠到磁盘），电池自动挂起 + 充电不断网
   sudo systemctl unmask sleep.target suspend.target
   sudo systemctl mask hibernate.target hybrid-sleep.target
   gsettings set org.gnome.settings-daemon.plugins.power power-button-action 'nothing'
   gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type 'nothing'
   gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-battery-type 'suspend'

   # 刷新 udev / 桌面数据库，启用系统服务与桌面用户服务
   # 注：若已部署 SLPI 传感器环境（/usr/local/bin/dbr-hexagonrpcd 与 /var/lib/dbr-sensors），同时屏蔽 iio-sensor-proxy 并启用传感器/指关节服务
   sudo udevadm control --reload-rules && sudo udevadm trigger
   sudo update-desktop-database /usr/share/applications
   sudo systemctl daemon-reload
   sudo systemctl enable --now \
     dbr-cpu7-stability.service dbr-screenoff-powersave.service dbr-mpencil.service dbr-pen-charger.service \
     dbr-unbind-lid.service dbr-usb-ncm.service pen-link-keepalive.service
   if [ -x /usr/local/bin/dbr-hexagonrpcd ]; then
     sudo systemctl mask iio-sensor-proxy.service
     sudo systemctl enable --now \
       dbr-hexagonrpcd.service dbr-sensor-proxy.service dbr-knuckle-screenshot.service
   fi

   systemctl --user daemon-reload
   # 注：dbr-sysmon@dbr-w10 已内置紧凑「相机助手」（前/后摄切换 + 后置四档对焦），默认无需再启用独立托盘 dbr-camera-tray.service
   systemctl --user enable --now \
     dbr-vcam-relay.service dbr-powerkey-lock.service

   # 可选：安装 PM8150B 硬件旁路直供与充电上限驱动（支持热替换、原版 dby-chg.ko 自动备份与一键回滚，严禁动 reserved3 分区）
   # 动手修改或跨批次移植前请先阅读 docs/DBR-W10_PM8150B旁路充电验证与开发记录.md 与 drivers/bypass-chg/README.md
   # 仅需单模块编译 drivers/bypass-chg/dby-chg.ko（主机可执行 make -C drivers/bypass-chg test 跑 9 项状态机单测），随后运行：
   # ./drivers/bypass-chg/install_bypass.sh
   # 如需还原原版充电模块，随时执行：./drivers/bypass-chg/rollback_bypass.sh
   ```
   > **提示**：切勿在已登录的 GNOME Wayland 桌面内执行 `systemctl restart systemd-logind`（会导致桌面断联）；`logind.conf.d` 和看门狗 drop-in 会在下次正常重启时自动生效。

### 四、日常更新 Linux FIT 内核（仅写 `reserved3`）
```bash
# 1. 核对镜像大小 <= 25,165,824 字节，并验证 SHA-256
sha256sum dbr-w10-phase3c-s2idle.itb
# 期望值：0187dab2a4c796db99d1b1a6ae11e876e7b61e921920fe9e8e34fe9febb06561

# 2. 写入 reserved3 分区（切勿写 boot！）
sudo dd if=dbr-w10-phase3c-s2idle.itb of=/dev/disk/by-partlabel/reserved3 bs=4096 conv=fsync

# 3. 回读校验完全一致后再重启
SZ=$(stat -c%s dbr-w10-phase3c-s2idle.itb)
sudo head -c "$SZ" /dev/disk/by-partlabel/reserved3 | sha256sum
sudo sync && sudo reboot
```

### 五、一键还原原厂 HarmonyOS
进入 9008 模式后，使用预先完整备份的原厂分区目录执行还原脚本（会写回 `abl`、`recovery`、`recovery_vbmeta` 及 `misc`，原厂 `boot` 全程未改动）：
```bash
./scripts/99_edl_restore_harmonyos.sh backups/<你的备份目录>
```

---

## 已知问题与后续计划（Roadmap）

- [x] **息屏待机软件层深度省电（阶段 1 + 1.5 + `qcom-camss` PM 修复）**：释放 8 核 `cpuidle/state1` 与 UFS 休眠降频、新增 `dbr-screenoff-powersave` 息屏动态省电并消除 `dwc3` `230 次/秒` 中断风暴（USB 100% 挂起）、反向移植 `qcom-camss` 上游 `prepare_streaming` 补丁实现相机 ISP 闲置 100% 挂起，假息屏待机功耗实测从 `-2.92 W` 降至 `-1.916 W`（稳态 `-1.823 W`）。
- [x] **阶段 2d 双 DSI + DPU 真 DPMS 断电息屏 & M-Pencil / 旋转光标体验打磨**：合入 `kernel/patches/0007-phase2d-dpms-dpu-perf.patch`、`pm8941-pwrkey` `wakeup-source;`、`dbr_pen_probe.c` v5（`drm_panel_follower` + 低延迟 `poll()`）、`dbr-powerkey-lock` v3.1、`dbr-mpencil.py` v3.1（四向自动旋转 + 低延迟）、`scripts/fix_ding_rotation.sh`、`libdbr-stylus-cursor.so` v4.3 与 `osk-button@dbr-w10` v4.1，息屏待机实测降至 **均值 `-0.877 W` / 底噪 `-0.748 W`（较原版净降 70%–74%）**，7/7 手动锁屏 DPMS 开关 0 花屏/0 黑屏/0 红闪，详见 [`docs/DBR-W10_待机功耗优化与深度睡眠研究记录.md`](docs/DBR-W10_待机功耗优化与深度睡眠研究记录.md)。
- [x] **阶段 3（3a/3b/3c/3d/3e）真 `s2idle` 与 `bi_tcxo=0` 全链路落地**：合入 `kernel/patches/0008..0015`、`fp5510.c` 延迟恢复、`dbr-powerkey-lock` v4.1、`dbr-mpencil.py` v3.2、`dbr-pen-charger.py` v2、`dbr-sensor-proxy` v2.1、`dbr-knuckle-screenshot` v2.1 及全套 `system-sleep` 钩子；实现 `bi_tcxo=0`、`xo/cx/mx/mmcx=0`、`ADSP/SLPI` 双 100% 休眠（0 崩溃）、UFS `spm_lvl=5`、PCIe `deinit→reinit`（`100 ms` 恢复 Wi-Fi 6），实测不插电纯 `s2idle` 待机降至 **`~0.315 W`（`~81 mA`，较原版 `5.3 W` 降耗 16.7 倍，理论纯待机约 3.75 天）**，并完成 22 项遗留资源硅片级扫雷边界实证，详见 [`docs/DBR-W10_待机功耗优化与深度睡眠研究记录.md`](docs/DBR-W10_待机功耗优化与深度睡眠研究记录.md)。
- [x] **后置摄像头自动对焦（CAF）与数字变焦（Zoom）**：已完成方案 A + B 全栈落地（[`add-softisp-cdaf-and-zoom.patch`](drivers/camera-fixes/libcamera-patch/add-softisp-cdaf-and-zoom.patch) + `s5k3l6.yaml` `- Af:` + `dbr-vcam-relay` v2.0 + `dbr-camera-panel` v2.0 + 顶栏 `dbr-sysmon@dbr-w10`），实现系统自带 GNOME 相机与微信/会议通用的**后置原生 CDAF 连续自动对焦（CAF）/ 一键对焦**及**全局 `1.0x–4.0x` 无重启实时数字变焦**（后置 `1920×1080` 采集使 `1.5x` 接近无损，已实机验证通过）。
- [x] **微信/第三方应用麦克风格式兼容**：已完成 UCM2 `MultiMedia3 Mixer QUAT_MI2S_TX` + `52-dbr-mic-s16.conf` 48 kHz `S16LE` 调优，人声录音与通话恢复正常。
- [x] **SLPI 自动旋转、自动亮度、指关节双击截屏与顶栏硬件监控**：已完成全链路适配与桌面体验打磨。
- [x] **PM8150B 硬件旁路直供与充电上限保护**：新增 `drivers/bypass-chg/`（`bypass_enable` / `charge_limit_pct` / `bypass_status`）、`71-dbr-bypass-chg.rules` 以及 `dbr-sysmon@dbr-w10`（含内置「相机助手」与旁路控制）和 `osk-button@dbr-w10` 联动浮动提示，支持自动备份与一键回滚。
- [x] **110 面板批次说明与上游现状核查（仅本仓库维护）**：
  - 已在本仓库整理实验性 `110` 面板变体 [`dts/fcam-memfix-110.dts`](dts/fcam-memfix-110.dts)（基于 `dts/fcam-memfix.dts` 保留全部 `DBR-W10` 内存黑洞与相机/按键修复，仅按上游差异将 `panel@0` 切换为 `huawei,dbr-w00-110`，且已验证 `dtc` 编译与 `0011` 阶段 3b 补丁兼容）；**声明：作者无 `110` 实机，未经实机验证、不保证 100% 可用**（且部分 `110` 批次可能搭载联咏 Novatek 触控，需自行替换触控节点与驱动）。
  - **上游核查**：Linux 主线（`torvalds/linux`）已通过提交 `b39e9199fb`（`pinctrl: qcom: sm8250: Add egpio support`）与 `0c77a239ed` 合入 SM8250 EGPIO 支持，无需再向内核主线重复提交（仅 `6.12` LTS 缺失）；`DBR-W10` 内存黑洞与 `110` 变体说明统一在本仓库公开维护，暂不向上游仓库提交未经多批次验证的 PR。
- [ ] **底部 3-Pin 磁吸键盘触点（Pogo Pin）供电与协议适配**：当前设备树仅实现了顶边给 M-Pencil 无线充电的 `CPS8601` 驱动，**未适配平板底部的 3 金属磁吸触点**。华为官方磁吸键盘若走标准蓝牙 HID 模式打字免驱（可借 `bt-pair-accessory.sh` 配对），但通过底部 3 触点供电/充电或走触点私有通信协议（`hw_pogopin`）目前均不可用，后续需结合实物键盘与原厂 `dtbo` 定位供电 GPIO 与触点通信协议。
- [ ] **磁吸皮套合盖自动息屏（`gpio113` 霍尔开关）**：由于 `gpio113`（`lid-switch`）存在极性反相/幽灵误报风险，且 `systemd-logind` 默认 `HandleLidSwitch=suspend` 会绕过 `dbr-powerkey-lock` 的两段式休眠，当前通过 `dbr-unbind-lid.service` 主动解绑以避免无盖或皮套反折时随机黑屏/误挂起。后续若有磁吸翻盖皮套需求，须先实测开盖/合盖/反折三种姿态下的 `gpio113` 真实电平，再在 `logind` 中屏蔽 `HandleLidSwitch` 并交由 `dbr-powerkey-lock` 统一接管。

---

## 致谢与版权声明

- 感谢上游主线社区项目 [yuuko-1410/dbr-w00-drivers](https://github.com/yuuko-1410/dbr-w00-drivers)、[CoWave-Fall/linux-on-arm-matepad11](https://github.com/CoWave-Fall/linux-on-arm-matepad11)、Linux Kernel Mainline、U-Boot、Freedreno/Mesa、libcamera、`v4l2loopback` 以及 [bkerler/edl](https://github.com/bkerler/edl) 开发者们的奠基工作。
- 本仓库中的自研 Linux 内核模块源码遵循 **GPL-2.0-only** 协议；脚本与文档遵循 **MIT** 协议。
- **合规声明**：本仓库仅提供开源驱动源码、设备树补丁、配置与教程，**不包含**任何华为/高通专有原厂系统镜像（`super.bin`）、基带/安全分区、Firehose Loader 或闭源固件，请使用者自行从自有设备合法提取备份。
