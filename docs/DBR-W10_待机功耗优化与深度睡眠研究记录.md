# 华为 MatePad 11 2023（DBR-W10）待机功耗优化与深度睡眠研究记录

> 本文记录 DBR-W10（高通 SM8250 + 主线 Linux `6.12.0` + Ubuntu `26.04.1 LTS`）从原版高耗电假息屏逐步推进至真 `s2idle` 深度睡眠的完整实测闭环：
> - **阶段 1 + 阶段 1.5（软件与 Runtime PM 优化）**：息屏待机从 `-2.92 W`（早先峰值 `~5.3 W`）降至 **`-1.916 W`（稳态 `-1.823 W`）**；
> - **阶段 2d（双 DSI + DPU 真 DPMS 断电与零花屏亮屏）**：息屏待机压低至 **均值 `-0.877 W` / 底噪 `-0.748 W`**，连续 7/7 手动锁屏 DPMS 开关 0 花屏 / 0 半屏黑 / 0 红闪；
> - **阶段 3（3a / 3b / 3c / 3d / 3e 真 `s2idle` + `bi_tcxo=0` 全链路落地，已完成实机验收）**：打通 8 个主线 6.12 休眠补丁（`0008..0015`）+ 5 个休眠钩子 + 全守护进程 `PrepareForSleep` 延迟休眠锁，彻底清零 `bi_tcxo`（`xo.lvl=0`）与全部 HLOS RPMh 投票，实测不插电纯 `s2idle` 待机功耗降至 **`~0.315 W`（`-80.6 ~ -81.1 mA` @ `3.89–3.94 V`，相比最初 `5.3 W` 降耗 16.7 倍，7250 mAh 电池理论纯待机约 3.75 天）**，并完成了 `APPS_RSC` / `DDR_STATS` / `cmd-db` 硅片级投票闭环验证。

---

## 一、背景：为什么原版“假息屏”待机功耗高达 `-2.92 W`（~5 小时耗尽）？

DBR-W10（高通 SM8250）主线 Linux `6.12.0` 原本出于稳定性考量全面禁用了 `s2idle` 与双 DSI DPMS 断电，息屏时仅关闭 `RT4539` 背光 LED（`bl_power=4`）。同时，早期用于排查 XPU 内存黑洞死锁的 `dbr-cpu7-stability.service` 遗留了一整套“永久关闭硬件省电”的开关：

1. **8 核 CPU `cpuidle/state1` (`rail-power-collapse`) 被全部写 `disable=1`** → 8 颗核心只能停留在最浅的 `ARM WFI`，大核/超大核深睡率 `0%`。
2. **UFS 闪存（`1d84000.ufshc`）锁死高频且禁休眠** → `power/control=on`、`clkgate_enable=0`、`auto_hibern8=0`、`min_freq=300 MHz`。
3. **PCIe ASPM 强制 `performance`，Wi-Fi 6（`QCA6390`）永久关闭 Power Save**。
4. **USB 控制器（`dwc3` / `a600000.usb`）常驻 `230.0 次/秒` 中断风暴**：即使未插电脑（`udc/state = not attached`），因 `usb_gadget/g1` 持续绑定 UDC 且 `88e3000.phy` / `a6f8800.usb` / `a600000.usb` 的 `power/control=on`，导致 USB 子系统 0% 休眠并持续拉住 `CPU0/CPU6`。
5. **用户态高频轮询、相机 ISP 常亮与 GPU 持续唤醒**：
   - `dbr-mpencil.py` 息屏后仍在以 `166 Hz` 轮询 `/proc/dbr_pen_frame`；
   - `pen-link-keepalive.py` 每 `1.0s` 无条件发起 BlueZ `GetManagedObjects` + `StartNotify`；
   - `dbr-sysmon@dbr-w10` 顶栏扩展每 `2.0s` 强制重绘，持续重置 Adreno 650 的 `5000ms` 自动挂起计时器；
   - PipeWire 常驻打开 `/dev/video0` 导致 `ac6a000.camss` 与 `titan_top_gdsc` 24 小时不休眠。
6. **双 DSI 120 Hz 显示链路与 `ILITEK_TDDI` 触控持续通电（最大物理硬墙，约 `~1.1–1.5 W`）**：`880000.spi` + `ilitek_dbr_fix` 共 `240 次/秒` 持续中断，屏幕 IC、`msm_dpu` 及 ±5.5 V 偏置供电在假息屏下全时通电。

---

## 二、阶段 1 + 阶段 1.5 优化方案（零内核改动、即时生效、一键可回滚）

| 组件 | 改动内容 | 效果 |
| :--- | :--- | :--- |
| **`dbr-cpu7-stability.service`** | 释放 `cpuidle/state1` (`disable=0`)；恢复 UFS `power/control=auto`、`clkgate_enable=1`、`auto_hibern8=150000`、`min_freq=37.5 MHz`；恢复 `pcie_aspm/policy=default`（保持 PCIe `power/control=on` 不进 D3cold，保证 Wi-Fi 6 零掉线） | CPU 8 核可进 `rail-power-collapse`，UFS 降频 8× 并自动休眠 |
| **`dbr-screenoff-powersave` + `.service`** | 零 fork 监听 `RT4539 bl_power`：息屏自动开启 Wi-Fi `power_save on`、大核/超大核限频至 `1.056 / 1.075 GHz`、GPU `autosuspend_delay_ms=200`；若未连电脑传数据（`udc/state != configured`），自动解绑 `usb_gadget/g1/UDC` 并将 USB 控制器与 HS-PHY 切为 `power/control=auto`；亮屏毫秒级恢复原样（全程不影响 Type-C PD/QC 充电与旁路直供） | 彻底消灭 `dwc3` `230 次/秒` 中断风暴，USB 三件套达到 `100.0%` 休眠 |
| **`dbr-mpencil.py`** | 息屏（`bl_power != 0`）时暂停 SPI 帧轮询与 BlueZ 扫描；亮屏秒恢复 | 消除息屏高频用户态唤醒 |
| **`pen-link-keepalive.py`** | 先查 BlueZ `Notifying` 属性避免重复调用 `StartNotify`，息屏或已稳定订阅时轮询拉长至 `5s` | 大幅降低 `bluetoothd`/D-Bus 唤醒 |
| **`dbr-sysmon@dbr-w10/extension.js`** | 息屏且弹窗收起时暂停 2 秒定时重绘（亮屏或展开弹窗立即刷新） | 停止重置 Adreno 650 自动挂起计时器，GPU 休眠率从 ~3% 升至 `97.6%` |
| **`qcom-camss.ko`**（[`drivers/camera-fixes/kernel-patches/camss-video-runtime-pm-prepare-streaming.patch`](../drivers/camera-fixes/kernel-patches/camss-video-runtime-pm-prepare-streaming.patch)） | 反向移植上游 `vb2_ops.prepare_streaming` / `unprepare_streaming`，将 `v4l2_pipeline_pm_get/put` 从 `video_open/release` 移至真正取流阶段 | `ac6a000.camss` + `cci0/1` 闲置 `100.0% suspended`、开流秒醒、停流秒睡（扫清阶段 3 `CXSD/AOSD` 拦路虎） |

---

## 三、阶段 2d 突破：双 DSI + DPU 真 DPMS 断电与零花屏亮屏（已实机验收）

> 对应完整 8 文件内核补丁见 [`kernel/patches/0007-phase2d-dpms-dpu-perf.patch`](../kernel/patches/0007-phase2d-dpms-dpu-perf.patch)，配套设备树见 [`dts/fcam-memfix.dts`](../dts/fcam-memfix.dts)（已为 `pm8941-pwrkey` 补齐 `wakeup-source;`），配套触控驱动见 [`drivers/pen-probe/dbr_pen_probe.c`](../drivers/pen-probe/dbr_pen_probe.c)（v5），配套电源键守护见 [`rootfs-overlay/usr/local/bin/dbr-powerkey-lock`](../rootfs-overlay/usr/local/bin/dbr-powerkey-lock)（v3.1）。

### 1. 攻克的四大底层花屏/黑屏根因

在双 DSI C-PHY 120 Hz 级联双 ILI9882 TDDI（`huawei,dbr-w00-190` / `panel-novatek-nt36523.c`）上逐轮压测排查并视频逐帧分析后，定位并一次性根治了 4 个叠加缺陷：

1. **7nm DSI PHY PLL 偏置计数失衡与热启重锁（`dsi_phy_7nm.c`）**：
   - 补齐 `pll_enable_lock` + `pll_enable_cnt` 与 `boot_pll_held` 记账，在 `set_rate` / `enable` / `disable` 路径精准配平 `REG_DSI_7nm_PHY_CMN_CTRL_0` 偏置电源开关，避免反复 DPMS OFF↔ON 时主/从 PHY 锁相环失锁或双路相位漂移。
2. **双 DSI 主/从主机与面板上/下电时序配平（`dsi_host.c`、`dsi_manager.c`、`panel-novatek-nt36523.c`）**：
   - 修正 `msm_dsi_manager` 在双链路（bonded DSI）tear-down 与 bring-up 阶段主从 PHY/Host 时钟与命令通道开启/关闭顺序，并在 `panel-novatek-nt36523.c` 下电/上电时序中补足复位与偏置稳定窗口，彻底消除“下半屏黑/半屏条纹/开机残留脏帧”。
3. **`RT4539` 背光同步门控消除亮屏红闪与脏帧露出（`rt4539-bl.c`）**：
   - 关屏时先拉黑背光再断 DSI；亮屏时在双 DSI 视频流与首帧稳定扫描输出之后再点亮 `RT4539` 背光，彻底消除亮屏瞬间可见的 1 帧花屏/红闪。
4. **DPU 唤醒首帧欠频欠带宽导致的瞬时花屏与黑屏卡帧（`dpu_plane.c`、`dpu_core_perf.c`、`dpu_kms.c`）**：
   - 视频逐帧分析发现，此前仅在手工锁屏后随机触发、轻触屏幕即恢复的“黑屏/局部花屏”源自 `msm_dpu` 从 DPMS OFF 唤醒进入首个原子提交时，核心时钟/总线带宽计算偏低引发 DPU underrun（丢帧/错行），轻触触发下一帧提交后带宽抬升才恢复。
   - 阶段 2d 在 `dpu_core_perf.c` / `dpu_plane.c` / `dpu_kms.c` 补齐 DPMS 恢复阶段性能底线与平面状态同步，实测 **手动锁屏 7/7 轮 0 花屏、0 半屏黑、0 红闪**（且无需触屏唤醒画面）。

### 2. 配套触控、电源键与手写笔协同升级

- **`dbr_pen_probe.ko`（v5）**：在 `spi14.0`（`tchip,ilitek`）上注册原生 `drm_panel_follower` + 幂等 IRQ 屏蔽：
  - `panel_unpreparing`：在面板供电跌落前取消工作队列、屏蔽 SPI IRQ、释放全部触控槽位并静默 SPI 总线（息屏时 `880000.spi` 与 `ilitek_dbr_fix` 中断彻底归零）；
  - `panel_prepared`：面板重新上电后立即解除 IRQ 屏蔽实现秒级触控响应，120 ms 后自动校验帧流并在需要时自动重载 TDDI IRAM 固件与 `0xA6` 240 Hz 手写笔模式。
  - 同时新增 `poll()`/`wait_queue` 事件唤醒，配合 `dbr-mpencil.py` v3.1 的 `select.poll()` + `os.pread()` + `Nice=-10` + BlueZ LE `7.5–15 ms` 连接间隔，大幅降低 GIMP 3.2 绘画延迟。
- **`dbr-powerkey-lock`（v3.1）**：
  - 默认采用真 DPMS 模式（通过 `/etc/dbr-w10/screenoff-mode` 支持 `dpms` / `backlight` 一键热切回退）；
  - `EVIOCGRAB` 独占监听 `event0`（`pm8941_pwrkey`）与 `event1`（`pm8941_resin`），亮屏发送 `KEY_WAKEUP` (`143`) 精准唤起 GNOME/Mutter 输出并保持 **`开机键 + 音量-` 短按截屏**。
- **同步打磨完成的桌面与手写笔体验**：
  - **`dbr-mpencil.py`（v3.1）**：内置监听 Mutter `DisplayConfig.MonitorsChanged`，自动四向同步旋转（`0/1/2/3`），移除会触发 Mutter 50.1 竖屏缩放 Bug（MR !4898）的 `libwacom` 覆盖文件；
  - **`scripts/fix_ding_rotation.sh`**：修复 Ubuntu 26.04 DING 桌面图标扩展在 Wayland 下竖屏转横屏被 GTK3 `resizeWindow()` 截断至 `1600 px` 的问题（改为 `_createGridWindows()` 重建满屏网格）及短文件名幽灵悬浮提示；
  - **`libdbr-stylus-cursor.so`（v4.3）+ `osk-button@dbr-w10`（v4.1）**：Pre-Wayland 事件分流让自定义白/蓝圆环准星在桌面、GIMP、浏览器全局可见（落笔即时隐藏不挡笔尖、离屏 0ms 隐藏）；同时通过物理 `/dev/input/event*` 鼠标白名单 + 双渲染器总闸（`MetaCursorRendererNativeClass` 硬件 `Plane 77` + `MetaCursorRendererClass` 手写笔软件 Overlay）彻底封死 360° 旋转后的残留黑箭头（外接实体蓝牙/USB 鼠标仍可正常出指针）。

---

## 四、实机硬件测量数据与阶段演进对比

> **测量踩坑提醒（给后续开发者与 AI 助手）**：测试息屏待机功耗前务必检查 `/run/dbr-pen-charger/status`！若磁吸 M-Pencil 恰好处于无线充电状态（`CPS8601` 升压输出 `1.3–2.2 W`，折合电池端约 `1.5 W`），会导致整机息屏读数虚高约 `1.5 W` 且 `98c000.i2c` 出现 `65 次/秒` 中断。确认 `state=FULL` 或 `IDLE`（未充电）后再采样方可得到准确的平板自身功耗。

### 全阶段不插电息屏待机功耗对比（同口径 `dby-fg`、`online=0`、无磁吸笔无线充）

| 指标 | 优化前基线（假息屏） | 阶段 1.5（软件 + `camss` PM） | 阶段 2d（真 DPMS 断电） | **阶段 3c（真 `s2idle` + `bi_tcxo=0`，当前实机）** |
| :--- | :---: | :---: | :---: | :---: |
| **息屏待机功耗（`dby-fg`）** | `-2.92 W`（早先峰值 `~5.3 W`） | `-1.916 W`（稳态 `-1.823 W`） | `-0.877 W`（底噪 `-0.748 W`） | **`~-0.315 W`（`-80.6 ~ -81.1 mA`）** |
| **理论纯待机续航（7250 mAh）** | ~5 ~ 9 小时 | ~14 ~ 15 小时 | ~30 ~ 36 小时 | **~90 小时（~3.75 天，较 5.3 W 降耗 16.7×）** |
| **屏幕双 DSI + `ILITEK_TDDI`** | 120 Hz 常亮，`240 次/秒` 中断 | 120 Hz 常亮，`240 次/秒` 中断 | 真 DPMS 断电 + 静默 | **真 `s2idle` + `drm_panel_follower` 断电** |
| **ADSP / SLPI DSP 睡眠** | 活跃 | 活跃 | 活跃 | **`ADSP` 100% 休眠 + `SLPI` 100% 休眠（0 崩溃）** |
| **时钟与电源域（`bi_tcxo` / `cx/mx/mmcx`）** | 全亮 | 全亮 | `mdss` 下电 | **`bi_tcxo en=0 prep=0`，`xo/cx/mx/mmcx = 0`，14/14 genpd OFF** |
| **USB (`dwc3`) / UFS / PCIe Wi-Fi** | USB 风暴 `230/s` | USB `100%` 挂起 | USB `100%` 挂起 | **USB PHY 断时钟 + UFS `spm_lvl=5` + PCIe `deinit→reinit`（100 ms 恢复）** |
| **CPU 核与群集状态** | `state1=0%` | `c4..c7 > 92%` | 全核深度空闲 | **全 8 核冻结 + `CLUSTER_SLEEP_0` (`0x4100c244`) + `SLEEP_TCS` 执行** |

### 阶段 1 `dwc3` 230 次/秒中断风暴 A/B 实测（亮屏插电 `udc_state=not attached`）

| 测试条件 | `dwc3` 中断速率（2 秒窗口） | 结论 |
| :--- | :---: | :--- |
| 基线（`g1/UDC=a600000.usb`，`power/control=on`） | `460 次 / 2s`（**`230.0 次/秒`**） | 未连电脑也在持续风暴 |
| 仅设 `88e3000.phy` / `a6f8800.usb` / `a600000.usb` 为 `power/control=auto`（保持 UDC 绑定） | `460 次 / 2s`（**`230.0 次/秒`**） | 单开 `auto` 无法止血 |
| 解绑 `g1/UDC` + 设 `power/control=auto` | **`0 次 / 2s`（`0.0 次/秒`）** | 彻底归零；回绑后串口/充电/旁路全正常 |

---

## 五、阶段 3（3a / 3b / 3c / 3d / 3e）全链路 `s2idle` 与 `bi_tcxo=0` 攻关实录（已实机验收）

### 1. 8 个主线 6.12 内核休眠补丁（`kernel/patches/0008..0015`）与外置驱动修复

| 补丁 / 驱动 | 攻克的硬件问题 | 实机验证效果 |
| :--- | :--- | :--- |
| **`0008-phase3a-s2idle-resume-fixes.patch`** | 修复 `msm_dpu` writeback 路径、`i2c-qcom-cci` 及核心 `s2idle` 唤醒卡死 | 首次跑通真实 `echo freeze > /sys/power/state` + `pm8941_pwrkey` 按键秒醒 |
| **`0009-phase3d-lpass-adsp-sleep-pm.patch`** | 修复 LPASS 音频子系统在 `s2idle` 中持续拉住 ADSP 的问题 | `qcom_stats/adsp` 在休眠期间达到 **100% 深度睡眠驻留** |
| **`0010-phase3e-camcc-mmcx-pm.patch`** + **`fp5510.c`** | 修复 `camcc` 休眠后拉住 `mmcx` 电源域；`fp5510` 音圈马达改为互斥保护 + 延迟异步恢复 | `mmcx` 电源域 100% OFF，休眠唤醒后前/后摄与对焦 0 回归 |
| **`0011-phase3b-dts-icc-active-only-disable-tz-nodes.patch`** | 修正 DTS 互连 `ACTIVE_ONLY` 标记并禁用生产 TZ 拦截的节点，确保 14/14 互连与电源控制器 `state_synced=1` | 消除 bootloader 互连锁死，唤醒与正常使用零卡顿 |
| **`0012-phase3-fastrpc-freezable-wait-slpi-s2idle.patch`** | 根治 `fastrpc.ko` 在 `s2idle` 冻结用户态时向 `wait_for_completion_interruptible` 注入虚假信号导致 `dbr-hexagonrpcd` 异常退出 / SLPI 崩溃的问题（改用 `wait_for_completion_freezable`） | 连续多轮 `s2idle` 下 **SLPI 0 崩溃（`MainPID` 全程不变）**；注意：切勿用 `modprobe -r` 热卸载 `fastrpc.ko`（`qcom_glink` 重载会触发 `-EEXIST` UAF） |
| **`0013-phase3c-snps-femto-v2-clk-suspend.patch`** | `phy-qcom-snps-femto-v2` 在挂起时显式关闭 USB HS-PHY `bi_tcxo` 时钟引用 | 解除第 1 个 `bi_tcxo` 钉子户，USB 唤醒热插拔正常 |
| **`0014-phase3c-ufs-qcom-fix-phy-power-count-spm5.patch`** | 修复 `ufs-qcom` 在 `spm_lvl=5` 下 PHY `power_count` 配平问题 | 持久化 `spm_lvl=5` 后连续 10+ 轮 `s2idle` 100% 稳定，解除第 2 个 `bi_tcxo` 钉子户 |
| **`0015-phase3c-pcie-qcom-suspend-deinit-resume-reinit.patch`** | `pcie-qcom` 在安全前提（`!dw_pcie_link_up() \|\| !qcom_pcie_has_active_ep()`）下于 `suspend_noirq` 反初始化 PCIe 主机并释放全部时钟，在 `resume_noirq` 完整重建链路与 Root Port | 解除第 3 个 `bi_tcxo` 钉子户；唤醒后 QCA6390 Gen2 x1 链路 **`100 ms` 恢复**，Wi-Fi 6 自动重连 |

### 2. 用户态休眠协同（全链路延迟休眠锁 + 休眠钩子）

- **`dbr-powerkey-lock` v4.1（两段式平板休眠 + 原生挂起回归）**：默认进入 **`s2idle`** 模式（`/etc/dbr-w10/screenoff-mode` 支持 `s2idle` / `dpms` / `backlight` 一键免重启切换）：按电源键先立刻锁屏并进入 **真 DPMS 息屏**（`~0.88 W`，0.5s 秒亮不断网），拔电息屏满 **`/etc/dbr-w10/s2idle-delay-sec`（默认 `600` 秒 = 10 分钟）** 后自动转入真 `s2idle` 挂起（`~0.315 W`）；**插电充电时默认不断网**（`/etc/dbr-w10/s2idle-on-ac=0`，持续保持真 DPMS 息屏，拔线后才重新计时）；桌面空闲锁屏直接跟随 GNOME `idle-delay`，同时完整恢复 GNOME 原生「挂起」菜单与电池自动挂起，唤醒后自动挂载 `1.5s` `KEY_POWER` 防误触去抖，保留 `开机键 + 音量-` 短按截屏与长按关机菜单；
- **`dbr-mpencil.py` v3.2**：接入 `systemd-logind` `PrepareForSleep` 延迟休眠锁，休眠前同步放笔态、发 `a6 00` 并优雅断开 BlueZ BLE（`1.5s` 超时兜底），唤醒后有界退避重连；
- **`dbr-pen-charger.py` v2**：接入 `PrepareForSleep` 延迟休眠锁，在内核冻结前强制关断 `CPS8601` 无线充 TX 与 5V 升压（`gpiochip3 50=0 92=0`），防止休眠期间带载升压；
- **`dbr-sensor-proxy` v2.1 + `dbr-knuckle-screenshot` v2.1 + `/usr/lib/systemd/system-sleep/dbr-slpi-sensors-sleep`**：解决早期版本仅每 400–500 ms 轮询 `bl_power`、在进入 `s2idle` 时来不及关闭 400 Hz LIS2DW12 + 50 Hz 传感器流的问题，改为 `PrepareForSleep` 延迟休眠锁 + `SIGUSR1/SIGUSR2` self-pipe 毫秒级断流，让 **SLPI 休眠驻留率从 0% 提升至 100%**；
- **`/usr/lib/systemd/system-sleep/dbr-usb-pm-sleep`** 与 **`dbr-wifi-pcie-pm`**：休眠前自动处理 USB `autosuspend_delay_ms=200` + UDC 解绑，并按 `/etc/dbr-w10/wifi-pcie-sleep`（默认 `1`）解绑/恢复 `ath11k_pci` + `pci-pwrctl-pwrseq` 配合补丁 `0015` 彻底关断 QCA6390 与 PCIe PHY。

### 3. 硅片级深睡边界验证（`bi_tcxo=0` 与 `DDR=300 MHz` 实锤）

通过自研只读原子态 X-Ray 模块（在 `SYSTEM_SUSPEND` 下无 MMIO 抓取内核态并在唤醒后比对 `APPS_RSC DRV 2` 硬件寄存器与 `sram@c3f0000`）完成了 SM8250 深度睡眠边界的完整实证：

1. **Linux HLOS（DRV 2）侧 100% 清零已实锤**：
   - `bi_tcxo` 降至 **`en=0, prep=0, active_children=0`**；
   - `APPS_RSC` 硬件 `SLEEP_TCS` 已正确写入并**实际执行**（休眠前 `MC0=0x6000306d` 对应 `2092 MHz` DDR，20 秒 `s2idle` 期间 `sram@c3f0000` 的 `DDR_STATS` 整整 `20.6 s` 降至 `300 MHz`）；
   - `xo.lvl=0`、`cx.lvl=0`、`mx.lvl=0`、`mmcx.lvl=0`、`ebi/gfx/lcx/lmx=0`、14/14 电源域全部 `OFF`、14/14 `state_synced=1`、`ADSP` + `SLPI` 双 100% 休眠、`QCA6390` Wi-Fi + 蓝牙全断电；
   - 进一步对 `cmd-db` 中全部 22 项 Linux 从未触碰过的遗留资源（`MC1/SH1/SH5/SN10/CO1/CO3/CO4/CE0/IP0/ALC/NU0`、`qphy.lvl/mss.lvl`、`lnbclka1..3/rfclka1/3/rfclkd3/4`、`qcom_aoss` `qdss=0`、修正格式串的 `aoss_slp=enable` 以及 `prevent_ddr_collapse=0` / `prevent_cx_collapse=0`）做一次性清零扫雷，全部返回 `0`。
2. **硬件底噪边界结论**：
   - 即使上述 Linux HLOS（DRV 2）所有资源全部归零，`qcom_stats/{ddr, cxsd, aosd}` 仍保持 `0`，DDR 停在 `300 MHz` 档位，整机不插电暗屏 `s2idle` 实测稳定在 **`~80.6–81.1 mA`（`~315 mW`）**。
   - 这证明最后残余的 `300 MHz` DDR 地板来自 **Linux HLOS（DRV 2）之外的华为闭源 XBL / TrustZone / AOP 固件底票**（HLOS 无权也不应越权改写）。在开源 Linux 侧能达到的极限内，DBR-W10 已实现 **16.7 倍待机降耗（`5.3 W → 0.315 W`，约 3.75 天理论待机）** 与零回归日常可用。

---

## 六、模式切换与回滚说明

- **一键切换电源键休眠模式（免重启）**：
  ```bash
  # 切换为真 DPMS（不进 s2idle，不断 Wi-Fi，秒亮屏，待机 ~0.88 W）：
  echo dpms | sudo tee /etc/dbr-w10/screenoff-mode
  # 切回真 s2idle 深度睡眠（默认，待机 ~0.315 W）：
  echo s2idle | sudo tee /etc/dbr-w10/screenoff-mode
  # 切回纯背光息屏（应急回退）：
  echo backlight | sudo tee /etc/dbr-w10/screenoff-mode
  ```
- **调节锁屏后延迟进深睡时间与充电行为（免重启）**：
  ```bash
  # 设置拔电锁屏后多久自动进入 s2idle 深度睡眠（默认 600 秒 = 10 分钟；0 = 立刻进深睡；-1 = 仅手动挂起）：
  echo 600 | sudo tee /etc/dbr-w10/s2idle-delay-sec
  # 插电充电时是否自动进深睡（默认 0 = 充电停在真 DPMS 不断网；1 = 充电也按倒计时进深睡）：
  echo 0 | sudo tee /etc/dbr-w10/s2idle-on-ac
  ```
- **独立开关 `s2idle` 期间 Wi-Fi PCIe 断电（免重启）**：
  ```bash
  # 休眠不断 Wi-Fi（保持后台快速恢复连接）：
  echo 0 | sudo tee /etc/dbr-w10/wifi-pcie-sleep
  # 休眠彻底断电 Wi-Fi PCIe（默认，最低待机功耗）：
  echo 1 | sudo tee /etc/dbr-w10/wifi-pcie-sleep
  ```
- **临时停用息屏动态省电服务**：
  ```bash
  sudo systemctl disable --now dbr-screenoff-powersave.service
  ```
  服务停止时会通过 `trap` 自动恢复满频 CPU、Wi-Fi Power Save 关闭、GPU `5000ms` 以及 `usb_gadget/g1/UDC` 绑定。
- **开发踩坑备注**：
  - SM8250 下 `qcom-camss` 的 `csiphy0` 在设备树声明为 `LEVEL_HIGH (0x04)` 而驱动以 `IRQF_TRIGGER_RISING` 申请中断，因此同一次开机内热卸载重装 `qcom_camss` 会报 `-ENXIO`，更新 `qcom-camss.ko` 后请直接重启加载；
  - 切勿在线执行 `modprobe -r fastrpc` 热卸载 `fastrpc.ko`（`qcom_glink` 重载会触发 `-EEXIST` 崩溃），更新后请重启生效；
  - 手动触发底层 `echo freeze > /sys/power/state` 测试前，必须先停止 `dbr-pen-charger.service` 并拉低 `gpiochip3 50=0 92=0`（走 `systemctl suspend` 或按电源键锁屏时已由延迟休眠锁与钩子自动处理）。
