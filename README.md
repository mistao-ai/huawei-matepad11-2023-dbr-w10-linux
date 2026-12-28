# 华为 MatePad 11 2023 柔光版（DBR-W10）刷 Linux — Mainline Linux 6.12 & Ubuntu 26.04 LTS

> 华为 MatePad 11 2023 柔光版（`DBR-W10` / 高通骁龙 870 · `SM8250` 平台家族）运行 **主线 Linux 6.12 + Ubuntu 26.04.1 LTS (ARM64 / GNOME Wayland)** 的完整适配方案、核心驱动源码、设备树修复与刷机/救砖指南。

![Device](https://img.shields.io/badge/Device-HUAWEI%20MatePad%2011%202023%20(DBR--W10)-red)
![SoC](https://img.shields.io/badge/SoC-Snapdragon%20870%20%2F%20SM8250%20Family-blue)
![Kernel](https://img.shields.io/badge/Kernel-Mainline%20Linux%206.12-brightgreen)
![OS](https://img.shields.io/badge/OS-Ubuntu%2026.04.1%20LTS%20ARM64-orange)
![License](https://img.shields.io/badge/Drivers%20License-GPL--2.0--only-lightgrey)

---

## 核心亮点

本项目在社区 `dbr-w00` 主线移植基础上，针对 **2023 款柔光版（`DBR-W10`）** 完成了多项关键底层攻关，实现了接近日常主力机级别的桌面 Linux 体验：

1. **根治 SM8250 随机硬死机（XPU 内存黑洞 Bug）**：定位并修复设备树中重复 `/memory` 节点重新暴露 `0xbbb00000..0xc0000000`（69 MB 固件黑洞）以及 `0x80000000..0x90500000` 区间 4 处漏标 `no-map`（6.3 MB）的致命缺陷，彻底消除大文件写入、解包、浏览器多开时的单核 AXI 总线硬锁死。
2. **前置摄像头（SK Hynix `HI846` 8MP）主线 Linux 点亮**：攻克社区长期卡点——定位到 `gpio153`（`CAM_FRONT_VDIG` 1.2V）属于 SM8250 **EGPIO** 引脚（主线 `pinctrl-sm8250.c` 漏配 `BIT(11)/BIT(12)`），从原厂 CamX 逆向还原 24 MHz 4-lane 初始化序列并实现完整出图。
3. **后置摄像头（`S5K3L6` 13MP + `FP5510` VCM）可用**：修复 `/dev/dma_heap/system` 权限与 VCM 上电默认超焦距（`default_focus=260`），GNOME Snapshot / PipeWire / libcamera 双摄切换流畅出图。
4. **华为 M-Pencil 2 代完整体验**：实现 240 Hz 压感与倾角输入、Wayland/Mutter 精准坐标系对齐、`ILITEK_TDDI` 触控防掉帧守护，以及基于 `CPS8601`（`i2c-3 0x41`）的**磁吸无线充电**。
5. **四扬声器、USB-C OTG 与桌面细节打磨**：自编译四颗 `TFA9874` 功放驱动与 WirePlumber `S16LE` 调优、修复 USB Type-C Host OTG、移除不稳定的 670 MHz GPU 超频档、隐藏内置 UFS 原厂小分区、集成顶栏手动虚拟键盘开关。

---

## 重要警告与机型确认（刷机前必读）

> [!CAUTION]
> **1. 风险自担，务必先做 9008 全量备份！**
> 解锁 Bootloader 与刷写底层分区存在变砖、丢失保修及数据清空风险。操作前**必须**使用高通 9008 工程线完整备份全部 LUN 分区并生成 `SHA256SUMS.txt`，切勿在未备份原厂 `abl` / `boot` / `oeminfo` / `modem` 的情况下操作。

> [!WARNING]
> **2. 切勿盲目套用 2021 款 MatePad 11 的 ABL 教程！**
> 2023 款（`DBR-W10` / `DBR-W00`）刷入 2021 款解锁 ABL 后**无法直接启动原厂鸿蒙系统**（会卡华为 Logo，仅能进 Fastboot / 引导第三方 U-Boot）。本项目是通过 **9008 备份 → 解锁 ABL → `recovery` 分区部署 U-Boot（`misc` 置 `boot-recovery`）→ `reserved3` 分区引导主线 Linux FIT 镜像** 的完整链路运行 Ubuntu。

> [!NOTE]
> **物理按键与进入 Fastboot 实测行为（DBR-W10）**
> - **强制关机 / 重启**：同时长按 **`开机键 + 音量-`**。
> - **进入底层 Fastboot 刷机模式**：**插入 USB 数据线**后，同时按住 **`开机键 + 音量-`** 即可进入 ABL Fastboot。
> - **未插数据线时**：即使同时按住 **`开机键 + 音量-`**，设备仍会进入 **U-Boot** 启动流程（不会进入底层 Fastboot）。

> [!IMPORTANT]
> **3. 处理器平台与硬件版本说明**
> 华为官方规格中，2023 款 MatePad 11 柔光版（`DBR-W10`）搭载 **高通骁龙 870（`SM8250-AC`）**（2023 款标准版 `DBR-W00` 为骁龙 865 `SM8250`）。两者同属高通 `Kona`（`SM8250`）芯片家族，在主线 Linux 6.12 中共用 `qcom,sm8250` 平台驱动与 `soc_id=356` 兼容标识；本仓库设备树为兼顾稳定性，当前 CPU 超大核运行在 2.84 GHz 档位、GPU 封顶原厂 587 MHz。刷机前请核对自身机器的触控芯片型号（本机为 `ILITEK_TDDI`，若为联咏等其他触控批次需对应调整驱动）。

> [!CAUTION]
> **4. 分区红线：日常更新 Linux 内核只刷 `reserved3`，绝不要覆写 `boot`！**
> 本方案中 `recovery` 分区存放封装后的 **U-Boot**（原版无美化，`DBR-W10` 型号修正 + `noabort` 防误触），`/dev/disk/by-partlabel/reserved3`（`sda13`，上限 24 MiB = `25,165,824` 字节）存放 Linux FIT 镜像（`.itb`）。日常更新内核切勿覆写 `boot`、`abl` 或 `xbl`！

---

## 硬件适配状态（Hardware Support Matrix）

| 硬件模块 | 型号 / 控制器 | 状态 | 说明 |
| :--- | :--- | :---: | :--- |
| **SoC / CPU** | Qualcomm Snapdragon 870 / `SM8250` 家族 (8 核) | ✅ 正常 | 8 核全开（主线 `qcom,sm8250` 兼容层，CPU7 稳定运行 2.84 GHz），内存黑洞修复后高负载零死机 |
| **GPU** | Adreno 650 (`freedreno`) | ✅ 正常 | DTB 已移除社区 670 MHz 超频档，稳定封顶原厂 587 MHz |
| **显示屏幕** | 1600×2560 120Hz DSI 柔光屏 | ✅ 正常 | GNOME Wayland 流畅运行，背光调节正常 |
| **手指触控** | `ILITEK_TDDI` (SPI) | ✅ 正常 | `dbr_pen_probe.ko` (v4) 过滤 `0xFFFF` 异常帧 + 修复锁屏唤醒 AB-BA 死锁 + DPMS 看门狗防掉触控 |
| **手写笔输入** | 华为 M-Pencil 2 代 | ✅ 正常 | 240 Hz 坐标、压感、倾角正常，横竖屏坐标精准对齐 |
| **手写笔充电** | `CPS8601` (`i2c-3 0x41`) | ✅ 正常 | `dbr-pen-charger.py` 守护进程支持磁吸无线充电 |
| **前置摄像头** | SK Hynix `HI846` (8MP) | ✅ 正常 | 首发适配：`gpio153` EGPIO 使能 + `CSIPHY2` 4-lane，支持最高 3200×2400 |
| **后置摄像头** | Samsung `S5K3L6` (13MP) + `FP5510` | ⚠️ 基本正常 | 1080p 30fps 清晰出图；`fp5510.ko` 默认写入超焦距 `260`（暂未做连续自动对焦） |
| **四扬声器** | 4× NXP `TFA9874` (`i2c-3 0x34..37`) | ✅ 正常 | `snd-soc-dbr-tfa9874.ko` + UCM + WirePlumber `S16LE` 调优 |
| **麦克风** | `ES7243E` | ⚠️ 可用 | 系统底层录音正常；部分第三方应用（如微信）对采样格式/增益较敏感，持续优化中 |
| **Wi-Fi 6** | Qualcomm `QCA6390/6391` (`ath11k_pci`) | ✅ 正常 | 已持久化关闭 Wi-Fi Power Save 提升稳定性 |
| **蓝牙** | WCN685x / QCA6390 BT | ✅ 正常 | 支持音频与键鼠/配件配对（附 `bt-pair-accessory.sh`、`pen-link-keepalive.py`） |
| **USB Type-C OTG** | `dwc3` / `qcom-pmic-tcpm` | ✅ 正常 | 支持外接 U 盘、移动硬盘、键鼠、扩展坞 |
| **电池与充电** | `dby_chg` / `dby_fg_readonly` | ✅ 正常 | 支持电量读取与 PD 充电管理 |
| **虚拟键盘** | GNOME Shell 扩展 | ✅ 正常 | 顶栏 `osk-button@dbr-w10` 一键强行唤起/收起屏幕键盘 |
| **内置分区防护** | udev 规则 | ✅ 正常 | `99-hide-internal-ufs.rules` 隐藏原厂 UFS 小卷，避免误挂载（不影响外接 OTG） |
| **深度休眠 (S3/Suspend)** | `systemd-logind` | ❌ 不稳定 | 深度休眠唤醒易触发 DPU 超时/断网，建议仅熄屏锁屏并禁用自动休眠 |

---

## 五大核心技术攻关实录

### 1. 根治随机单核硬死机：双 `/memory` 节点内存黑洞修复

**现象**：日常在浏览器下载大文件、解压大型 `.deb`（如 1.6 GB 飞书）、或打开多个重负载页面时，随机一颗 CPU 核心（CPU 2/3/4/5/6）会在无任何内核报错的情况下永久卡死（日志仅能看到 `rcu_preempt detected stalls` 且 `Sending NMI` 无回显）。

**根因定位**：
1. 社区原版设备树中同时存在**两个**内存节点：
   - `memory@80000000`：U-Boot 启动时通过 `fdt_fixup_memory_banks()` 正确将其修正为华为/高通真实的 3 段物理内存，专门避开了 **`0xbbb00000..0xc0000000`（69 MB XPU 保护固件黑洞）**；
   - 尾部残留了一个未带 unit-address 的占位节点 `memory { device_type = "memory"; reg = <0x00 0x80000000 0x00 0x80000000>; };`。
   - U-Boot 只修正了第一个节点，导致 Linux 启动时把两个节点做并集，**把这 69 MB 黑洞重新放回了 `Zone DMA` 空闲内存池**！
2. 对照原厂 `xbl.bin` 的 `uefiplat.cfg`，`0x80000000..0x90500000` 区间内还存在 **4 处共 6.3 MB** 漏标 `no-map` 的原厂固件缝隙（`MPSS EFS`、`devcfg`、`secdata.bin` 等），且 `memory@b0400000` 长度 `0x800` 未按 4 KB 页对齐。
3. 当大内存写盘或 SMMU 页表从 `Zone DMA` 分配到上述 XPU 保护区时，CPU 发起的内存读写会被高通 XPU 在 AXI 总线上直接挂死。

**核心 DTS 修复（`dts_memfix/fcam-memfix.dts`）**：
```diff
--- a/fcam.dts
+++ b/fcam-memfix.dts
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
修复后，反复 100% 必现死机的 1.7 GB 连续解包/写盘与高负载多任务压测全部一次通过。

---

### 2. 前置摄像头（`HI846` 8MP）主线 Linux 点亮：`gpio153` EGPIO 破局

**卡点分析**：社区此前长期无法探测到前置摄像头（`CCI1 0x21` 始终无 ACK）。经从原厂 `super.bin`（`odm` 分区）逆向分析 CamX 模组配置（`c417uvo_m0a0`）并排查 TLMM 寄存器后发现：
- 前摄 1.2V 数字供电控制引脚 **`gpio153`（`CAM_FRONT_VDIG`）** 是 SM8250 的 **EGPIO** 引脚（物理地址 `TLMM_WEST + 153 * 0x1000 = 0x0f199000`）。
- 硬件寄存器状态为 `BIT(11) = egpio_present = 1`，但 `BIT(12) = egpio_enable = 0`（默认未把控制权切给 Apps/TLMM）。
- 主线 Linux 6.12 的 `drivers/pinctrl/qcom/pinctrl-sm8250.c` 漏写了 `.egpio_present = 11, .egpio_enable = 12`，导致普通 GPIO 拉高完全无效、传感器始终未通电。

**解决方案**：
- 在自编驱动 `drivers/front-cam/hi846.c` 中上电前将 `0x0f199000` 的 `BIT(12)` 置 1 接管 `gpio153`，传感器立即响应（Chip ID `0x0846`）。
- 从原厂 CamX 还原 24 MHz MCLK、4-lane 完整寄存器序列（`hi846_dbr_regs.h`，支持 `3264×2448` / `3264×1840` / `1632×1224`，`MEDIA_BUS_FMT_SGBRG10_1X10`，360/180 MHz link-freq）。
- 在设备树中补充 `CCI1 @ 400kHz` 下的 `camera@21`、`camss port@2`（`CSIPHY2` 4-lane）、`regulator-cam-front-vdig` 与 `cam2-default-state`。

---

### 3. 后置摄像头（`S5K3L6` + `FP5510`）与 DMA-Heap 修复
- **问题 1**：非 root 用户的 PipeWire/libcamera 无法访问 `/dev/dma_heap/system`，导致 GNOME Snapshot 报无法连接相机（而 root 直接运行会误抢 32 MB `reserved` CMA 池导致分配失败）。通过 `etc/udev/rules.d/99-dbr-dma-heap.rules` 放开 `/dev/dma_heap/system` 权限至 `video` 组彻底解决。
- **问题 2**：`fp5510` 音圈马达（VCM）默认焦距处于极近距离导致远景模糊。修改 `drivers/front-cam/fp5510.c`，在 VCM `power_on()` 时自动写入 `default_focus = 260`（超焦距），日常拍摄远近均清晰。

---

### 4. 华为 M-Pencil 2 代（240 Hz 压感/倾角 + 磁吸无线充）与触控修复
- **`dbr_pen_probe.ko`（v4）**：接管 `ILITEK_TDDI` SPI 中断，增加 `0xFFFF` 异常帧过滤，并引入外层 `cmd_lock` 统一锁序（`cmd_lock → mask_irq() → fix_lock`）与 `mutex_lock_interruptible` / 安全卸载流程，彻底根治锁屏唤醒或手写笔靠近时 `fix_lock` 与 `disable_irq()` 互锁导致的手指触控永久失效与系统卡死。
- **`dbr-mpencil.py` + `80-dbr-mpencil.rules`**：以 240 Hz 实时解析笔坐标、压感与倾角并通过 `uinput` 注入；保持物理尺寸 `146×234`（`ABS_X_MAX=15999, ABS_Y_MAX=25599`）避免 Mutter 额外旋转，并内建 DPMS 屏幕唤醒自动重载触摸固件看门狗。
- **`dbr-pen-charger.py`**：通过 `i2c-3 (0x41)` 驱动 `CPS8601` 无线充芯片，实现 M-Pencil 2 代吸附即充。

---

### 5. 四扬声器 `TFA9874`、USB OTG 与桌面实用配置
- **四扬声器**：使用基于 ODM 音频配置生成的 `drivers/tfa9874-fix/snd-soc-dbr-tfa9874.ko`，搭配 `usr/share/alsa/ucm2/Qualcomm/sm8250/DBR-W00/` 与 `51-dbr-speaker-s16.conf` 解决音量过小与采样格式兼容问题。
- **GPU & 无线稳定性**：DTB 移除 670 MHz 超频点；`dbr-cpu7-stability.service` 禁用异常的 `cpuidle/state1`、UFS/PCIe 激进节能；NetworkManager 配置 `zz-dbr-wifi-no-ps.conf` 覆盖 Ubuntu 默认 `default-wifi-powersave-on.conf`。
- **顶栏虚拟键盘开关**：GNOME 50 扩展 `osk-button@dbr-w10`，在 Chrome/Wayland 应用未自动弹出输入法时可随时手动唤起。

---

## 推荐仓库目录结构

```text
.
├── README.md                         # 本说明文档
├── AGENTS.md                         # 给 AI 助手（Antigravity / Claude Code / Codex）的自动化操作与安全规范
├── LICENSE                           # GPL-2.0-only（内核模块/DTS）+ MIT（脚本/文档）
├── docs/                             # 详细操作手册与排障记录
│   ├── DBR-W10_刷机与备份操作手册.md
│   └── DBR-W10_Ubuntu刷机与排障交接记录.md
├── dts/                              # 最终修复版设备树源码与 FIT 描述
│   ├── fcam-memfix.dts
│   └── dbr-w00-fcam-memfix.its
├── drivers/                          # 自编译内核模块源码（GPL-2.0）
│   ├── pen-probe/                    # dbr_pen_probe.c (ILITEK 防掉触控 + 手写笔原始帧)
│   ├── front-cam/                    # hi846.c + hi846_dbr_regs.h + fp5510.c
│   └── tfa9874-fix/                  # dbr-tfa9874.c + dbr-tfa9874-tables.h
├── firmware/
│   └── README.txt                    # 9008 Loader / ABL 放置说明（仓库不含闭源二进制）
├── scripts/                          # 9008 备份/解锁/还原脚本（不含闭源固件）
│   ├── 00_check_env.sh
│   ├── 01_edl_probe_and_backup.sh
│   ├── 02_prepare_unlock_abl.sh
│   └── 99_edl_restore_harmonyos.sh
└── rootfs-overlay/                   # 平板 Ubuntu 端自定义配置、服务与扩展
    ├── etc/
    │   ├── modules-load.d/
    │   ├── modprobe.d/
    │   ├── NetworkManager/
    │   ├── systemd/system/
    │   ├── udev/rules.d/
    │   └── wireplumber/wireplumber.conf.d/
    ├── usr/
    │   ├── local/bin/                # dbr-mpencil.py, dbr-pen-charger.py, bt-pair-accessory.sh 等
    │   └── share/alsa/ucm2/
    └── gnome-extensions/
        └── osk-button@dbr-w10/
```

> 预编译二进制产物（`dbr-w10-fcam-memfix.itb`、`u-boot.bin`、`modules-6.12.0.tar.gz`、已编译 `.ko`）建议发布在 **GitHub Releases**，不在 Git 代码库中直接提交大文件或原厂专有镜像。

---

## 快速上手指南

> [!TIP]
> **给 AI 编程助手用户**：如果你打算用 Antigravity / Claude Code / Codex / Cursor 等 AI 工具辅助刷机，Clone 本仓库并下载对应 Release 附件后，直接让 AI 先阅读根目录的 **`AGENTS.md`** 即可按安全红线与固定流程操作，免去重踩所有历史驱动与黑洞死机坑。

### 一、9008 完整分区备份（刷机前强制步骤）
1. 准备高通 9008 工程线（Type-C 带短接按键），安装 `bkerler/edl`。
2. 自行准备适配 SM8250 华为平板的 Firehose Loader 并放入 `firmware/` 目录，配置 `edl_config.json`。
3. 平板关机状态下按住工程线按键接入电脑进入 Qualcomm HS-USB QDLoader 9008 模式，执行：
   ```bash
   ./scripts/00_check_env.sh
   ./scripts/01_edl_probe_and_backup.sh
   ```
4. 确认备份目录内 `SHA256SUMS.txt` 校验全部通过，并将备份妥善保存到外置硬盘与云盘。

### 二、安装 U-Boot 与 Ubuntu 26.04 ARM64
1. 刷入解锁 ABL（请先确认已备份原厂 `abl`），用本机原厂 `recovery.img` 封装 Release 中的原版型号修正 **`u-boot.bin`**（`Huawei MatePad 11 (DBR-W10)`，`noabort` 防误触），在**插着 USB 数据线 + 同时按住 `开机键 + 音量-`** 进入底层 Fastboot 后刷入 `recovery` 与 `recovery_vbmeta` 分区（详见 `docs/DBR-W10_刷机与备份操作手册.md`）。
2. 将最终稳定版 FIT 镜像 `dbr-w10-fcam-memfix.itb`（SHA256：`4e00b270e66e274f658b334795af6df6fe417934ece59bcd1a950dd640ba9370`）刷入 **`reserved3`** 分区。
3. 格式化并部署 Ubuntu 26.04 LTS ARM64 根文件系统到 `userdata` 分区，解压内核模块 `modules-6.12.0.tar.gz` 到 `/usr/lib/modules/6.12.0/`。

### 三、部署本仓库自定义驱动与服务（在平板 root 下执行）
1. 将编译好的内核模块（`dbr_pen_probe.ko`、`hi846.ko`、`fp5510.ko`、`snd-soc-dbr-tfa9874.ko`、`s5k3l6.ko`）放入 `/usr/lib/modules/6.12.0/extra/` 并运行：
   ```bash
   depmod -a 6.12.0
   ```
2. 将 `rootfs-overlay/` 下的 `etc/`、`usr/` 对应文件复制到平板根目录，赋予 `/usr/local/bin/*.py` 与 `*.sh` 可执行权限，并启用服务：
   ```bash
   udevadm control --reload-rules && udevadm trigger
   systemctl daemon-reload
   systemctl enable --now dbr-cpu7-stability.service dbr-mpencil.service dbr-pen-charger.service
   ```

### 四、日常更新 Linux FIT 内核（仅写 `reserved3`）
```bash
# 1. 核对镜像大小 <= 25,165,824 字节，并验证 SHA256
sha256sum dbr-w10-fcam-memfix.itb
# 期望值：4e00b270e66e274f658b334795af6df6fe417934ece59bcd1a950dd640ba9370

# 2. 写入 reserved3 分区（切勿写 boot！）
sudo dd if=dbr-w10-fcam-memfix.itb of=/dev/disk/by-partlabel/reserved3 bs=4096 conv=fsync

# 3. 回读校验完全一致后再重启
SZ=$(stat -c%s dbr-w10-fcam-memfix.itb)
sudo head -c "$SZ" /dev/disk/by-partlabel/reserved3 | sha256sum
sudo sync && sudo reboot
```

### 五、一键还原原厂 HarmonyOS
进入 9008 模式后，使用预先完整备份的原厂分区目录执行还原脚本：
```bash
./scripts/99_edl_restore_harmonyos.sh /path/to/20261227_211143_dbr_w10_backup
```

---

## 已知问题与后续计划（Roadmap）

- [ ] **深度休眠（Suspend/Resume）**：当前 S3 深度休眠唤醒存在 DPU 帧超时及断网问题，建议在 GNOME 电源设置与 `/etc/systemd/logind.conf` 中关闭自动挂起，仅保留熄屏锁屏。
- [ ] **后置摄像头连续自动对焦（CAF）**：目前 `fp5510.ko` 采用固定超焦距 `260` 方案，待与 libcamera 3A 算法联动完善连续对焦。
- [ ] **微信/第三方应用麦克风格式兼容**：为 `ES7243E` 麦克风补充 WirePlumber `S16LE` 格式与增益配置文件。
- [ ] **向上游提交补丁**：向主线 Linux 提交 `pinctrl-sm8250.c` 的 `egpio_present/egpio_enable` 补丁及 `DBR-W10` 设备树内存黑洞修复。

---

## 致谢与版权声明

- 感谢上游主线社区项目 [yuuko-1410/dbr-w00-drivers](https://github.com/yuuko-1410/dbr-w00-drivers)、[CoWave-Fall/linux-on-arm-matepad11](https://github.com/CoWave-Fall/linux-on-arm-matepad11)、Linux Kernel Mainline、U-Boot、Freedreno/Mesa、libcamera 以及 [bkerler/edl](https://github.com/bkerler/edl) 开发者们的奠基工作。
- 本仓库中的自研 Linux 内核模块源码遵循 **GPL-2.0-only** 协议；脚本与文档遵循 **MIT** 协议。
- **合规声明**：本仓库仅提供开源驱动源码、设备树补丁、配置与教程，**不包含**任何华为/高通专有原厂系统镜像（`super.bin`）、基带/安全分区、Firehose Loader 或闭源固件，请使用者自行从自有设备合法提取备份。
