# 华为 MatePad 11 2023（DBR-W10）待机功耗优化与深度睡眠研究记录

> 本文记录 DBR-W10（高通 SM8250 + 主线 Linux `6.12.0` + Ubuntu `26.04.1 LTS`）从原版假息屏 **`-2.92 W`** 逐步推进至：
> - **阶段 1 + 阶段 1.5（软件与 Runtime PM 优化）**：息屏待机降至 **`-1.916 W`（稳态 `-1.823 W`）**，降幅 `34.4%–37.6%`；
> - **阶段 2d（双 DSI + DPU 真 DPMS 断电与零花屏亮屏攻克，已完成实机验收）**：息屏待机进一步压低至 **均值 `-0.877 W` / 底噪 `-0.748 W`**，相比原版累计**净降 `70.0%–74.4%`**，连续 7/7 手动锁屏 DPMS 开关循环 **0 花屏、0 半屏黑、0 红闪、触摸与手写笔秒恢复**；
> - 以及面向 **阶段 3（`pm_test` 分级演练 → 真 `s2idle` + SM8250 `AOSD`/`CXSD` 深度睡眠）** 的路线图。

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

### 全阶段不插电息屏待机功耗对比（同口径 `dby-fg`、`online=0`）

| 指标 | 优化前基线（假息屏） | 阶段 1.5（软件 + `camss` PM） | **阶段 2d（真 DPMS 断电，当前实机）** | 相对原版变化 |
| :--- | :---: | :---: | :---: | :---: |
| **息屏待机功耗（`dby-fg`）** | `-2.92 W`（`2.54 ~ 5.83 W`） | `-1.916 W`（稳态 `-1.823 W`） | **均值 `-0.877 W` / 底噪 `-0.748 W`** | **净降 `70.0% ~ 74.4%`** |
| **屏幕双 DSI + `ILITEK_TDDI`** | 120 Hz 常亮，`240 次/秒` SPI 中断 | 120 Hz 常亮，`240 次/秒` SPI 中断 | **真 DPMS 断电 + `drm_panel_follower` 静默** | 削去最大硬件耗电大头（`-1.0+ W`） |
| **亮屏稳定性（手动锁屏复测）** | 假息屏仅关背光 | 假息屏仅关背光 | **7/7 轮 0 花屏 / 0 半屏黑 / 0 红闪** | 触摸、M-Pencil、前/后摄 0 回归 |
| **相机 ISP (`ac6a000.camss` + `cci0/1`)** | `100%` 活跃 | `100.0%` `suspended` | **`100.0%` `suspended`** | 释放 `titan_top_gdsc` / MNOC |
| **USB 控制器 & HS-PHY (`dwc3`)** | `0%` 休眠，`230.0 次/秒` | `100.0%` `suspended`，`0.0/s` | **`100.0%` `suspended`，`0.0/s`** | 彻底静音 |
| **Adreno 650 GPU** (`3d00000.gpu`) | ~`3%` 休眠 | `97.6%` `suspended` | **`97%+` `suspended`** | 消除持续唤醒 |
| **CPU `rail-power-collapse` (`state1`)** | 8 核全 **`0%`** | `c4..c7 > 92%` | **全核可进深度空闲** | 为阶段 3 `s2idle` 打通地基 |

### 阶段 1 `dwc3` 230 次/秒中断风暴 A/B 实测（亮屏插电 `udc_state=not attached`）

| 测试条件 | `dwc3` 中断速率（2 秒窗口） | 结论 |
| :--- | :---: | :--- |
| 基线（`g1/UDC=a600000.usb`，`power/control=on`） | `460 次 / 2s`（**`230.0 次/秒`**） | 未连电脑也在持续风暴 |
| 仅设 `88e3000.phy` / `a6f8800.usb` / `a600000.usb` 为 `power/control=auto`（保持 UDC 绑定） | `460 次 / 2s`（**`230.0 次/秒`**） | 单开 `auto` 无法止血 |
| 解绑 `g1/UDC` + 设 `power/control=auto` | **`0 次 / 2s`（`0.0 次/秒`）** | 彻底归零；回绑后串口/充电/旁路全正常 |

---

## 五、下一步：阶段 3 真 `s2idle` 与 SM8250 `AOSD`/`CXSD` 深度睡眠计划

当前阶段 2d 已将息屏待机压到 **`-0.75 ~ -0.88 W`**（电池续航由 ~5 小时提升至 **~30–36 小时**），并且已经提前扫清了阶段 3 的四大前置障碍：
- ✅ 双 DSI + `NT36523` + `msm_dpu` 真 DPMS 断电/恢复稳定（`0007-phase2d-dpms-dpu-perf.patch`）；
- ✅ `ILITEK_TDDI` 已接入 `drm_panel_follower`（`dbr_pen_probe.c` v5）；
- ✅ `pm8941-pwrkey` 已在 `dts/fcam-memfix.dts` 补齐 `wakeup-source;`；
- ✅ `ac6a000.camss` 与 `dwc3` 均已实现闲置 100% Runtime Suspend，`dby-chg.c` 使用 `system_freezable_wq` 不会在睡眠期间产生幽灵唤醒。

**阶段 3 实施步骤（目标：`~0.15–0.25 W`，待机 4–7 天）**：
1. 检查内核 `CONFIG_PM_DEBUG`、`/sys/power/state`、`/sys/power/mem_sleep` 与 `/sys/kernel/debug/qcom_stats/{rpmh_master_stats,soc_sleep_stats}`；
2. 逐级执行 `pm_test` 隔离演练：**`freezer` → `devices` → `platform` → `processors` → `core`**，逐一排查 `ath11k_pci`、`dwc3`、`btqca`、`qcom-camss`、`ilitek_ipio`、`dbr_pen_probe`、`dby-chg` 的 suspend/resume 回调；
3. 验证真 `echo freeze > /sys/power/state`（`s2idle`）+ 物理 `pm8941_pwrkey` 按键唤醒，排查唤醒后音频（`q6asm-dai`）、Wi-Fi、蓝牙、触控与手写笔恢复；
4. 评估移除 `/proc/cmdline` 中的 `clk_ignore_unused pd_ignore_unused`，观测 `rpmh_master_stats` / `soc_sleep_stats` 中 **`AOSD` / `CXSD`** 驻留率并排查任何投票阻断者。

---

## 六、回滚说明

- **临时切换回假息屏（仅关背光，不改内核）**：
  ```bash
  echo backlight | sudo tee /etc/dbr-w10/screenoff-mode
  systemctl --user restart dbr-powerkey-lock.service
  ```
  切回真 DPMS 只需把 `backlight` 改回 `dpms` 并重启 `dbr-powerkey-lock.service`。
- **临时停用息屏动态省电服务**：
  ```bash
  sudo systemctl disable --now dbr-screenoff-powersave.service
  ```
  服务停止时会通过 `trap` 自动恢复满频 CPU、Wi-Fi Power Save 关闭、GPU `5000ms` 以及 `usb_gadget/g1/UDC` 绑定。
- **开发踩坑备注**：SM8250 下 `qcom-camss` 的 `csiphy0` 在设备树声明为 `LEVEL_HIGH (0x04)` 而驱动以 `IRQF_TRIGGER_RISING` 申请中断，因此同一次开机内热卸载重装 `qcom_camss` 会报 `-ENXIO`，更新 `qcom-camss.ko` 后请直接重启加载。
