# 华为 MatePad 11 2023 柔光版（DBR-W10）Ubuntu 26.04 刷机与排障交接记录（历史归档）

> [!NOTE]
> **历史归档快照（2026-12-28 03:50）**：本文档仅保留早期排障过程与崩溃日志作为技术参考。文中所列「#1 随机单核硬死锁」已通过修复双 `/memory` 节点与 4 处 `no-map` 保留区彻底根治（`dbr-w10-fcam-memfix.itb`，详见根 [`README.md`](../README.md) 与 [`AGENTS.md`](../AGENTS.md)）；此外，早期正文曾误写 U-Boot 位于 `boot`，现已按实机核实结果更正为 **`recovery` 分区**（`boot` 全程保持原厂 HarmonyOS 未动）。

> **文档用途**：完整记录本轮从 9008 备份、刷入主线 Linux/Ubuntu 26.04、逐项驱动适配到当前“随机卡死”排查的全部上下文，方便在新对话窗口中**零成本无缝续接**，重点攻克随机单核死锁/卡死问题。
> **整理时间**：2026-12-28 03:50 (CST)

---

## 1. 设备信息、连接方式与操作红线

### 1.1 硬件与系统环境
- **机型**：华为 MatePad 11 2023 柔光版（`DBR-W10`，SoC 为 **SM8250-AC / 骁龙 870**，屏幕为 1600×2560 120Hz，触控为 `ILITEK_TDDI`）。
- **当前系统**：Ubuntu 26.04.1 LTS ARM64 + GNOME Shell 50.1 (Wayland) + 主线 Linux `6.12.0 #177 SMP PREEMPT`（基于社区 `dbr-w00` 补丁构建）。
- **启动链路**：
  - `recovery`（`sda19`）分区存放封装后的 **U-Boot**（`misc` 置 `boot-recovery`；`boot` 全程保留原厂 HarmonyOS 未改动）。
  - **`/dev/disk/by-partlabel/reserved3`（`sda13`）** 存放实际引导的 Linux FIT 镜像（`.itb`）。
- **当前内核命令行**：
  ```text
  console=tty0 loglevel=7 panic=10 clk_ignore_unused pd_ignore_unused
  ```

### 1.2 平板 SSH 与账号
- **SSH 命令（免密 root）**：
  ```bash
  ssh -o StrictHostKeyChecking=no -i build/matepad_id_ed25519 root@<tablet-ip>
  ```
- **桌面用户**：`<user>`（UID `1000`，密码 `<your-password>`，已配置自动登录）。

### 1.3 必须遵守的操作红线
1. **绝对不要修改或覆写 `boot` 分区**（保留原厂 HarmonyOS 内核；U-Boot 位于 `recovery` 分区，Linux FIT 仅刷入 `reserved3`）。
2. **绝对不要修改或删除只读备份目录** `backups/20261227_211143_dbr_w10_backup/`（含完整 9008 备份及原厂 HarmonyOS `super.bin`）。
3. **所有新的 Linux FIT 镜像（`.itb`）只能刷入 `/dev/disk/by-partlabel/reserved3`**，刷入前必须核对当前分区 SHA256 与上一版镜像一致，刷入后必须回读校验 SHA256，且**刷机前需先征得用户同意**。
4. 任何改动都不要破坏已正常工作的：**手指触控、M-Pencil 2 代手写笔与磁吸充电、USB OTG、前后摄像头、虚拟键盘按钮**。
5. 调试摄像头时产生的测试照片（如实拍 JPEG）必须在核验后立即删除，保护用户隐私。

---

## 2. 已完成并经实机验证的功能清单

| 模块 | 状态 | 关键实现与验证结果 |
| :--- | :--- | :--- |
| **9008 备份与 U-Boot / Ubuntu 全盘安装** | ✅ 完成 | 完整 EDL 备份位于 `backups/20261227_211143_dbr_w10_backup/`；Ubuntu 26.04.1 LTS ARM64 正常启动进桌面。 |
| **USB Type-C OTG Host** | ✅ 已验证 | 已修复 C 口外接移动硬盘、键鼠无响应问题（原 `dbr-w00-otg.itb`，变更已合并进最新 `dbr-w00-fcam.itb`）。 |
| **手指触控 (`ILITEK_TDDI`)** | ✅ 用户确认正常 | 自编译 `build/pen-probe/dbr_pen_probe.ko`（v3，含 `0xFFFF` 帧过滤）+ `/usr/local/bin/dbr-mpencil.py` 的 DPMS 唤醒看门狗，已解决休眠/异常掉触摸。 |
| **华为 M-Pencil 2 代手写笔** | ✅ 用户确认方向正常 | 240Hz 压感与倾角可用；通过保持 `146×234`（`ABS_X_MAX=15999, ABS_Y_MAX=25599`，`80-dbr-mpencil.rules`）避免 Mutter 自动旋转，由 `dbr-mpencil.py` 做坐标映射：`raw_x = ((py + 0.5)/50)*ABS_X_MAX`，`raw_y = ((31.5 - px)/32)*ABS_Y_MAX`，`tilt_x = ty, tilt_y = -tx`。 |
| **手写笔磁吸无线充电 (`CPS8601`)** | ✅ 已验证充电 | `dbr-pen-charger.service` + `/usr/local/bin/dbr-pen-charger.py` 通过 `i2c-3 (0x41)` 驱动 `CPS8601`，实测可给 M-Pencil 2 充电。 |
| **顶栏虚拟键盘开关 & 软件生态** | ✅ 已验证 | 已安装 GNOME 扩展 `osk-button@dbr-w10`（手动强行唤起虚拟键盘）、`gdebi`、Google Chrome、微信、FlClash、网易 UU 远程、GNOME Snapshot 相机等。 |
| **后置摄像头 (`s5k3l6` 13MP + `fp5510` VCM)** | ✅ 已验证出图 | 修复 `/dev/dma_heap/system` 权限（`99-dbr-dma-heap.rules`），1080p 30fps（`4.64 ms/frame`）正常出图；自编译 `build/front-cam/fp5510.ko` 在上电时写入超焦距 `default_focus=260` 改善默认对焦（原驱动备份在 `/usr/local/share/fp5510.ko.orig`）。 |
| **前置摄像头 (`HI846` 8MP, `c417uvo_m0a0`)** | ✅ 实拍通过（待用户界面自测） | 从原厂 `super.bin`（`odm` EROFS，LBA `16875520`）逆向提取 CamX 寄存器序列；定位并攻克社区卡点——**`gpio153` (`CAM_FRONT_VDIG`, 1.2V DVDD) 为 SM8250 EGPIO（`0x0f199000`），主线 `pinctrl-sm8250.c` 漏写 `.egpio_present=11, .egpio_enable=12`**。自编译 `build/front-cam/hi846.ko` 并在 `fcam.dts` 中添加 `camera@21` (`CCI1 @ 400kHz`)、`CSIPHY2` 4-lane、电源与 pinctrl；实拍验证清晰、白平衡/肤色正确（`MEDIA_BUS_FMT_SGBRG10_1X10`），PipeWire/libcamera 已同时枚举 `内置前摄像头` 与 `内置后摄像头`。 |

---

## 3. 关键文件、构建环境与平板改动清单

### 3.1 Mac 本地工作区（`<workspace>`）
- **工具链与内核头文件**：
  - GNU Make 4+：`tools/uboot-env/bin/make`
  - DTC：`tools/uboot-env/bin/dtc`
  - mkimage：`build/uboot-out/tools/mkimage`
  - ARM64 交叉编译器：`tools/aarch64-gcc/bin/aarch64-none-elf-*`
  - 内核头文件/源码稀疏镜像：`build/kbuild-headers.sparseimage`（挂载到 `/Volumes/kheaders612`，源码位于 `/Volumes/kheaders612/src`；若重启 Mac 后未挂载，可用 `hdiutil attach build/kbuild-headers.sparseimage` 重新挂载）
  - 运行内核配置副本：`build/out/running.config`
  - 社区原始内核补丁参考：`refs/dbr-w00-drivers/kernel/patches/`（`0001`–`0005`）
- **当前在平板 `reserved3` 运行的 FIT 镜像**：
  - `build/out/dbr-w00-fcam.itb`（SHA256: `4df0224174859482205644c33fffa8c2ec040d2db04608a15236fe7491f990ea`）
  - 对应 DTS/ITS 源码：`build/fit-fcam/fcam.dts`、`build/fit-fcam/dbr-w00-fcam.its`
  - 上一版仅 OTG 镜像：`build/out/dbr-w00-otg.itb`
- **自研内核模块源码**：
  - 触控/手写笔拦截驱动：`build/pen-probe/dbr_pen_probe.c` → `dbr_pen_probe.ko`
  - 前置摄像头与后置 VCM 驱动：`build/front-cam/hi846.c`、`hi846_dbr_regs.h`、`fp5510.c` → `hi846.ko`、`fp5510.ko`
- **原厂提取固件/设备树参考（Artifact scratch 目录）**：
  - `<agent-scratch>/scratch/`（含 `stock_kernel.img`、`dtbo_dump/dt_05.dts`、`cam_vendor/*`）

### 3.2 平板端所有自定义文件清单
- **内核模块**（`/usr/lib/modules/6.12.0/extra/`）：
  - `dbr_pen_probe.ko`、`hi846.ko`、`fp5510.ko`、`s5k3l6.ko`
- **开机自动加载**（`/etc/modules-load.d/`）：
  - `dbr-hardware.conf`、`dbr-pen-probe.conf`、`dbr-camera.conf`
- **Systemd 服务**（`/etc/systemd/system/`）：
  - `dbr-cpu7-stability.service`（当前稳定性缓解脚本，详情见 4.3 节）
  - `dbr-mpencil.service`（运行 `/usr/local/bin/dbr-mpencil.py`）
  - `dbr-pen-charger.service`（运行 `/usr/local/bin/dbr-pen-charger.py`）
  - `dbr-usb-ncm.service`、`dbr-unbind-lid.service`
- **udev 规则**（`/etc/udev/rules.d/`）：
  - `80-dbr-mpencil.rules`（声明手写笔尺寸与属性）
  - `99-dbr-dma-heap.rules`（放开 `/dev/dma_heap/system` 给 `video`/`<user>`；注：以 `root` 跑 GStreamer/libcamera 会误抢 32MB `reserved` CMA，测试相机请一律用 `su - <user>`）
- **网络与浏览器配置**：
  - `/etc/NetworkManager/conf.d/zz-dbr-wifi-no-ps.conf` + `/etc/NetworkManager/dispatcher.d/99-dbr-wifi-no-ps`（覆盖 Ubuntu 默认 `default-wifi-powersave-on.conf`，已验证 `iw dev wlp1s0 get power_save` 为 `off`）
  - `/home/<user>/.config/chrome-flags.conf`：
    ```text
    --ozone-platform-hint=auto
    --enable-wayland-ime
    --wayland-text-input-version=3
    --enable-features=TouchpadOverscrollHistoryNavigation,AcceleratedVideoDecodeLinuxGL
    ```
- **GNOME 扩展**：
  - `/home/<user>/.local/share/gnome-shell/extensions/osk-button@dbr-w10`

---

## 4. [已解决 · 历史排障实录] 随机单核硬死锁 / 系统卡死

### 4.1 故障现象与完整崩溃记录
平板在使用过程中（尤其是 **Chrome 浏览多网页、下载文件、播放在线视频、登录微信** 等桌面交互+网络+GPU 负载场景下）会突然画面冻住、触控无响应，只能长按电源键强制重启。

通过 `journalctl -b <idx> -k` 提取到的历次卡死核心日志如下（每次时间均在 2026-12-28）：

| 发生时间 | 触发场景 | 锁死 CPU | 关键内核特征 |
| :--- | :--- | :--- | :--- |
| `00:51` | Chrome 播放在线视频 | **CPU 3** | `rcu_preempt detected stalls`：`3-...0 softirq=69739/69740`，`Sending NMI from CPU 5 to CPUs 3:` **无响应** |
| `01:04` | 登录微信（Electron） | **CPU 5** | `rcu_preempt detected stalls`：`5-...0 softirq=20975/20977` & `expedited stalls { 2-.... 5-...D }`，`Sending NMI` 到 CPU 5 **无响应** |
| `01:12` | 桌面使用中 | 未达 21s 已被重启 | `[drm:dpu_crtc_frame_event_cb] *ERROR* crtc89 event 1 overflow` 刷屏 |
| `02:27` | 桌面 / Nautilus / Chrome | **CPU 3** | `rcu_preempt detected stalls`：`3-...0 softirq=36420/36421` & `expedited stalls { 2-.... 3-...D }`，`Sending NMI` 到 CPU 3 **无响应** |
| `02:59:56` | Chrome 下载 `codex` + 打开多个网页（**已应用 4.3 全部缓解措施后仍复现！**） | **CPU 6** | **卡死 1 秒内（`02:59:57`）立刻爆发** `[drm:dpu_crtc_frame_event_cb] *ERROR* crtc89 event 1 overflow`（累计抑制 375+ 条）；21 秒后（`03:00:17`）报 `6-...0: idle=4274/1/0x4000000000000000 softirq=11827/11828`，`Sending NMI` 到 CPU 6 **无响应** |
| `03:07:09` | 桌面使用中（最新一次已采集日志） | **CPU 3** | `3-...0: (1 GPs behind) idle=add4/1/0x4000000000000000 softirq=16258/16259`，`Sending NMI` 到 CPU 3 **无响应**；同时伴随 `geni_i2c 98c000.i2c: Timeout abort_m_cmd` |

> 注：`03:07` 到 `03:49` 之间平板又经历了几次重启（`BOOT -4` 到 `BOOT -1`），新窗口可直接 `journalctl --list-boots` 补查这几次启动的尾部日志。

### 4.2 已核实的底层关键事实（避免新窗口走弯路）
1. **精确解读 `6-...0: idle=4274/1/0x4000000000000000 softirq=11827/11828`**（已核对 `/Volumes/kheaders612/src/kernel/rcu/tree_stall.h`）：
   - `idle=4274/1/0x4000000000000000` 表示该核不在 idle、也不在硬中断/NMI 中，处于普通内核态或软中断态。
   - `softirq=11827/11828` **不是**“总软中断卡死”，而是 `rdp->softirq_snap / kstat_softirqs_cpu(RCU_SOFTIRQ, cpu)`——即 GP 启动后仅多跑了 1 次 `RCU_SOFTIRQ`，随后该核彻底停摆。
   - **`Sending NMI from CPU X to CPUs Y:` 没有任何回显**，而对其他健康核心发 `Sending NMI` 能立刻打出堆栈。因为预编译内核 **`# CONFIG_ARM64_PSEUDO_NMI is not set`**，ARM64 下的 `Sending NMI` 实际走普通 GIC `IPI6`。一个核心 21 秒以上完全不响应 GIC IRQ，只可能是：
     - **(A) 该核关中断（`DAIF.I=1`）死循环 / 等死锁**（例如 `spin_lock_irqsave` 死锁或关中断轮询）；或
     - **(B) 该核在硬件层面卡死**（AXI/MMIO/SMMU 总线事务无应答、电源域/时钟门控塌陷、或 SM8250-AC 电压/频率 OPP 不稳导致硅片挂死）。
2. **`/proc/interrupts` 证明所有外设硬中断都在 CPU 0**：
   - 实测 `ufshcd`（151）、`gpu-irq`（158）、`dsi_isr`（156/157）、`mhi`/`ath11k_pci`（174/175）、`880000.spi`（142）、`98c000.i2c`（143）、`a8c000.i2c`（145）、`ilitek_dbr_fix`（170）**全部仅在 CPU 0 触发**。
   - CPU 1–7 上仅存在 `arch_timer`、IPI（`IPI0/1/4/5`），以及进程上下文/远程完成触发的软中断（其中 `BLOCK` 软中断大量分布在 CPU 0 和大核 CPU 4/5/6/7；`TIMER`/`SCHED`/`RCU` 分布在 CPU 0–7）。
   - 这意味着：**锁死 CPU 3 / 5 / 6 的几乎不可能是某个外设硬中断 handler 本身**，而是**运行在 CPU 3/5/6 上的内核线程、用户态系统调用（ioctl/syscall）、软中断、或某个总线/电源域/时钟/SMMU/锁竞争**！
3. **`dpu_crtc_frame_event_cb: crtc89 event 1 overflow` 的关联**：
   - 源码在 `/Volumes/kheaders612/src/drivers/gpu/drm/msm/disp/dpu1/dpu_crtc.c`（L683–705）：硬中断把帧事件入队给 `priv->event_thread[crtc_id].worker`（`crtc_event` kthread）。
   - `02:59:56` CPU 6 锁死的 **1 秒内（`02:59:57`）** 就立刻发生 `crtc89 event 1 overflow`，说明要么 **`crtc_event` 恰好调度在 CPU 6 上被卡住**，要么 **CPU 6 本身就卡死在 `msm_drm` / `dpu` / `adreno` 的持锁或硬件寄存器访问中**（导致整个显示/GPU 管线卡死）。
4. **已排除 `dbr_pen_probe.ko` 和内存不足**：
   - `00:51` 和 `01:04` 两次同款 `rcu_preempt` 单核死锁发生在加载 `dbr_pen_probe.ko` v2/v3 **之前**。
   - 内存充裕（7.5 GiB RAM 可用 4.2 GiB + 4 GiB `/swapfile` 使用 0B，PSI memory pressure 全 0）。

### 4.3 已部署但未能根治的缓解措施（当前仍在运行）
1. **DTB 层面（`dbr-w00-fcam.itb`）**：移除社区超频的 GPU `opp-670000000`，恢复原厂上限 `587 MHz`。
2. **`/etc/systemd/system/dbr-cpu7-stability.service`**：
   - 禁用 CPU 0–7 的 `cpuidle/state1`（仅留 WFI `state0`）；
   - UFS (`1d84000.ufshc`) 设置 `power/control=on`、`clkgate_enable=0`、`auto_hibern8=0`、`min_freq=300000000`；
   - GPU (`3d00000.gpu`) 设置 `max_freq=587000000`、`autosuspend_delay_ms=5000`（**注意：尚未将 GPU `power/control` 设为 `on`，目前仍为 `auto`！**）；
   - PCIe Host/RootPort/Endpoint (`1c00000.pcie`, `0000:00:00.0`, `0000:01:00.0`) 均设为 `power/control=on`，`pcie_aspm/policy=performance`；
   - 关闭 Wi-Fi Power Save（并通过 `zz-dbr-wifi-no-ps.conf` + dispatcher 持久化，实测生效）。

---

## 5. 新窗口推荐排查路线（按优先级直接执行）

### 优先级 1：最直接的“真相捕获”与二分隔离
由于目前缺失“锁死核的精确 PC / 函数名”，建议先用最短路径做 **隔离测试 + 抓真凶**：
1. **先补看最近未检查的启动日志**：检查当前平板 `journalctl --list-boots` 中 `03:07` 之后的 `BOOT -4..-1` 是否有新的 `rcu_preempt` / `Call trace` / `adreno` / `ath11k` / `geni_i2c` 线索。
2. **检查 GPU Runtime PM & Chrome 硬件解码（最快验证的头号嫌疑）**：
   - 当前 `/sys/devices/platform/soc@0/3d00000.gpu/power/control` 仍是 `auto`，且开机日志显示 `adreno 3d00000.gpu: supply vdd/vddcx not found, using dummy regulator`。
   - `/home/<user>/.config/chrome-flags.conf` 开着 `AcceleratedVideoDecodeLinuxGL`（会同时触发 `qcom-venus` / `adreno` / `msm_drm` DMA-BUF 路径）。
   - **立即可试**：
     - 把 `3d00000.gpu/power/control` 改为 `on`（并查 `ae01000.display-controller`、`aa00000.video-codec` 的 `power/control`）；
     - 对比测试去掉 `AcceleratedVideoDecodeLinuxGL` 甚至临时测试 `--disable-gpu`，看 Chrome 下载 + 开多标签是否不再卡死。
3. **检查 `ath11k_pci` (`QCA6390 hw2.0`) 固件与 6.12 已知 RCU Stall 漏洞（二号嫌疑）**：
   - 当前运行 2021-11-04 的旧固件 `fw_version 0x10121492`（`/lib/firmware/ath11k/QCA6390/hw2.0/`）。
   - Linux 6.12 上 `ath11k` 存在已知 RCU stall 漏洞（如 **CVE-2024-58097**: `wifi: ath11k: fix RCU stall while reaping monitor destination ring` 等）；可核对 `/Volumes/kheaders612/src/drivers/net/wireless/ath/ath11k/` 源码，并对比原厂 `backups/.../super.bin`（`vendor/firmware`）或上游 `linux-firmware` 是否有新版 QCA6390 固件。
   - **隔离实验**：不开 Chrome/GUI，纯 SSH 用 `curl` 连续高速下载大文件到 `/dev/null`（压满 `ath11k_pci` + `NET_RX`），观察是否能复现单核死锁。
4. **核对 SM8250-AC（骁龙 870）与 SM8250（骁龙 865）的 DTB / OPP / 供电差异（三号嫌疑）**：
   - `DBR-W10` 是 **SM8250-AC**，目前借用社区 `DBR-W00`（SM8250）DTB；核对 `scratch/dtbo_dump/` 与 `build/fit-fcam/fcam.dts` 中 CPU cluster0/4/7 OPP、L3/LLCC/DDR `bwmon`、`arm-smmu`、`rpmh` 电源域定义是否一致。
   - **隔离实验**：测试给 CPU0–7 适当降频上限或切 `performance` governor（排除 `schedutil` 频繁切换 OPP/电压导致的单核挂死），以及运行 `stress-ng` 纯 CPU / 纯内存 / 纯磁盘压测，确认是否单靠 CPU/IO 就能触发死锁。
5. **如果纯软件隔离仍难锁定：开启真正的 ARM64 硬件诊断（终极一击）**：
   - 从源码重编一版调试内核（或者先查 `CONFIG_PSTORE` / `ramoops` / `qcom_wdt` / `kdump`），打开 **`CONFIG_ARM64_PSEUDO_NMI=y`**（配合 `irqchip.gicv3_pseudo_nmi=1`）、**`CONFIG_HARDLOCKUP_DETECTOR=y`**、**`CONFIG_DETECT_HUNG_TASK=y`**、**`CONFIG_PROVE_LOCKING=y`**（或 `CONFIG_DEBUG_SPINLOCK=y`）。
   - 一旦开启 Pseudo-NMI，下一次 `Sending NMI` 会**100% 直接打印出锁死核心的精确 PC、寄存器与完整 Call Trace**，一锤定音定位到具体某一行内核代码！

### 优先级 2：两个顺手可修的体验问题
1. **短按电源键误触发系统休眠挂死**：
   - 在 `03:00:17` 日志中，用户短按了一下电源键，`systemd-logind` 立刻执行 `The system will suspend now!`，触发 NetworkManager 断开 Wi-Fi、`dpu_crtc_disable` 超时（`frame_pending=401`），导致机器彻底失联。
   - 建议修改 `/etc/systemd/logind.conf` 禁用不稳定的深度休眠或改短按电源键为锁屏/熄屏（先与用户确认偏好）。
2. **`fp5510` 开机第 6 秒无害报错**：
   - 开机早期 WirePlumber 探测 `fp5510` 时后置传感器 `vreg_l5c_1p8` 尚未上电，会打两条 `fp5510 power-on focus set(260) failed: -110`（实际打开相机时正常生效）；后续可优化驱动静默或检测供电后再写。
3. **前置摄像头用户自测**：
   - 等卡死问题稳定后，提醒用户在系统的 GNOME 相机（Snapshot）里切换前后摄像头实测一下刚修好的 `HI846` 前摄。

---

## 6. 新窗口开场可直接粘贴的续接指令

> 你可以在新对话窗口直接发送下面这段话：
>
> **“请先阅读工作区里的 `DBR-W10_Ubuntu刷机与排障交接记录.md`，我们继续排查华为 MatePad 11 2023（DBR-W10）Ubuntu 26.04 随机单核死锁/卡死（`rcu_preempt detected stalls` + `Sending NMI` 无响应）的问题。请先 SSH 连上平板核查最近几次启动日志，并按文档第 5 节的路线开始定位与修复。”**
