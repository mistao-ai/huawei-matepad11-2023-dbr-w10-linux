# 华为 MatePad 11 2023（DBR-W10）待机功耗优化与深度睡眠研究记录

> 本文记录在 **不改动 `reserved3` 内核、零变砖风险** 的前提下完成的 **阶段 1 + 阶段 1.5 软件与硬件电源管理优化**（含 `qcom-camss` 相机 ISP 上游 Runtime PM 修复，息屏待机功耗实测净降 **34.4%–37.6%**），以及面向 **阶段 2/3 真 DPMS 断电与 `s2idle` 深度睡眠** 的代码级卡点排查结论，供后续开发者与 AI 助手继续攻坚参考。

---

## 一、背景：为什么原版“假息屏”待机功耗高达 `-2.92 W`（~5 小时耗尽）？

DBR-W10（高通 SM8250）主线 Linux `6.12.0` 原本出于稳定性考量全面禁用了 `s2idle` 与双 DSI DPMS 断电，息屏时仅关闭 `RT4539` 背光 LED（`bl_power=4`）。同时，早期用于排查 XPU 内存黑洞死锁的 `dbr-cpu7-stability.service` 遗留了一整套“永久关闭硬件省电”的开关：

1. **8 核 CPU `cpuidle/state1` (`rail-power-collapse`) 被全部写 `disable=1`** → 8 颗核心只能停留在最浅的 `ARM WFI`，大核/超大核深睡率 `0%`。
2. **UFS 闪存（`1d84000.ufshc`）锁死高频且禁休眠** → `power/control=on`、`clkgate_enable=0`、`auto_hibern8=0`、`min_freq=300 MHz`。
3. **PCIe ASPM 强制 `performance`，Wi-Fi 6（`QCA6390`）永久关闭 Power Save**。
4. **USB 控制器（`dwc3` / `a600000.usb`）常驻 `230.0 次/秒` 中断风暴**：即使未插电脑（`udc/state = not attached`），因 `usb_gadget/g1` 持续绑定 UDC 且 `88e3000.phy` / `a6f8800.usb` / `a600000.usb` 的 `power/control=on`，导致 USB 子系统 0% 休眠并持续拉住 `CPU0/CPU6`。
5. **用户态高频轮询与 GPU 持续唤醒**：
   - `dbr-mpencil.py` 息屏后仍在以 `166 Hz` 轮询 `/proc/dbr_pen_frame`；
   - `pen-link-keepalive.py` 每 `1.0s` 无条件发起 BlueZ `GetManagedObjects` + `StartNotify`；
   - `dbr-sysmon@dbr-w10` 顶栏扩展每 `2.0s` 强制重绘，持续重置 Adreno 650 的 `5000ms` 自动挂起计时器，导致 GPU 息屏时仍 **97% 处于活跃态**。

---

## 二、阶段 1 + 阶段 1.5 优化方案（零内核改动、即时生效、一键可回滚）

| 组件 | 改动内容 | 效果 |
| :--- | :--- | :--- |
| **`dbr-cpu7-stability.service`** | 释放 `cpuidle/state1` (`disable=0`)；恢复 UFS `power/control=auto`、`clkgate_enable=1`、`auto_hibern8=150000`、`min_freq=37.5 MHz`；恢复 `pcie_aspm/policy=default`（保持 PCIe `power/control=on` 不进 D3cold，保证 Wi-Fi 6 零掉线） | CPU 8 核可进 `rail-power-collapse`，UFS 降频 8× 并自动休眠 |
| **`dbr-screenoff-powersave` + `.service`** | 零 fork 监听 `RT4539 bl_power`：息屏自动开启 Wi-Fi `power_save on`、大核/超大核限频至 `1.056 / 1.075 GHz`、GPU `autosuspend_delay_ms=200`；若未连电脑传数据（`udc/state != configured`），自动解绑 `usb_gadget/g1/UDC` 并将 USB 控制器与 HS-PHY 切为 `power/control=auto`；亮屏毫秒级恢复原样（全程不影响 Type-C PD/QC 充电与旁路直供） | 彻底消灭 `dwc3` `230 次/秒` 中断风暴，USB 三件套达到 `100.0%` 休眠 |
| **`dbr-mpencil.py`** | 息屏（`bl_power != 0`）时暂停 `166 Hz` SPI 帧轮询与 BlueZ 扫描；亮屏秒恢复 | 消除息屏高频用户态唤醒 |
| **`pen-link-keepalive.py`** | 先查 BlueZ `Notifying` 属性避免重复调用 `StartNotify`，息屏或已稳定订阅时轮询拉长至 `5s` | 大幅降低 `bluetoothd`/D-Bus 唤醒 |
| **`dbr-sysmon@dbr-w10/extension.js`** | 息屏且弹窗收起时暂停 2 秒定时重绘（亮屏或展开弹窗立即刷新） | 停止重置 Adreno 650 自动挂起计时器，GPU 休眠率从 ~3% 升至 `97.6%` |
| **`qcom-camss.ko`**（[`drivers/camera-fixes/kernel-patches/camss-video-runtime-pm-prepare-streaming.patch`](../drivers/camera-fixes/kernel-patches/camss-video-runtime-pm-prepare-streaming.patch)） | 反向移植上游 `vb2_ops.prepare_streaming` / `unprepare_streaming`，将 `v4l2_pipeline_pm_get/put` 从 `video_open/release` 移至真正取流阶段（不禁用 PipeWire/WirePlumber，不影响前后摄与相机助手） | 解决 PipeWire 常驻打开 `/dev/video0` 导致 `ac6a000.camss`（`titan_top_gdsc`、`ife_0_gdsc`、MNOC 总线与 `vreg_l5a_0p88`/`vreg_l9a_1p2`）24 小时不休眠的问题，实现闲置 `100.0% suspended`、开流秒醒、停流秒睡（提前扫清阶段 3 `CXSD/AOSD` 拦路虎） |

---

## 三、实机硬件测量数据与 A/B 验证证据

### 1. `dwc3` 230 次/秒中断风暴 A/B 实测（亮屏插电 `udc_state=not attached`）

| 测试条件 | `dwc3` 中断速率（2 秒窗口） | 结论 |
| :--- | :---: | :--- |
| 基线（`g1/UDC=a600000.usb`，`power/control=on`） | `460 次 / 2s`（**`230.0 次/秒`**） | 未连电脑也在持续风暴 |
| 仅设 `88e3000.phy` / `a6f8800.usb` / `a600000.usb` 为 `power/control=auto`（保持 UDC 绑定） | `460 次 / 2s`（**`230.0 次/秒`**） | 单开 `auto` 无法止血 |
| 解绑 `g1/UDC` + 设 `power/control=auto` | **`0 次 / 2s`（`0.0 次/秒`）** | 彻底归零；回绑 `a600000.usb` 后 `serial-getty@ttyGS0` 正常、`dmesg` 0 报错、`dby-chg` 充电/旁路完全不受影响 |

### 2. 不插电息屏 30 秒实测对比（同口径 `dby-fg`、`bl_power=4`、`online=0`）

> **测量踩坑提醒（给后续开发者与 AI 助手）**：测试息屏待机功耗前务必检查 `/run/dbr-pen-charger/status`！若磁吸 M-Pencil 恰好处于无线充电状态（`CPS8601` 升压输出 `1.3–2.2 W`，折合电池端约 `1.5 W`），会导致整机息屏读数虚高至 `-3.58 W` 且 `98c000.i2c` 出现 `65 次/秒` 中断。确认 `state=FULL` 或 `IDLE`（未充电）后再采样方可得到准确的平板自身功耗。

| 指标 | 优化前基线（4.64h 均值） | 阶段 1.5（重启前） | **最终完全体（`camss` 修复 + 重启生效，30s）** | 变化 |
| :--- | :---: | :---: | :---: | :---: |
| **息屏待机功耗（`dby-fg`）** | `-2.92 W`（`2.54 ~ 5.83 W`） | `-1.963 W`（稳态 `-1.838 W`） | **`-1.916 W`（`-472.9 mA`）**，稳态 **`-1.823 W`（`-449.7 mA`）** | **净降 `34.4% ~ 37.6%`** |
| **相机 ISP (`ac6a000.camss` + `cci0/1`)** | `100%` 活跃 | `100%` 活跃 | **三件套全 `100.0%` `suspended`**（`0 ms` 活跃） | 释放 `titan_top_gdsc` / MNOC |
| **USB 控制器 & HS-PHY** | `0%` 休眠，`230.0 次/秒` | `100.0%` `suspended`，`0.0/s` | **三件套全 `100.0%` `suspended`**（`0 ms` 活跃），**`0.0 次/秒`** | 彻底静音 |
| **Adreno 650 GPU** (`3d00000.gpu`) | ~`3%` 休眠 | `96.6%` `suspended` | **`97.6%` `suspended`**（`gpu-irq` 跌出中断榜前 15） | 消除持续唤醒 |
| **UFS 闪存** (`1d84000.ufshc`) | `0%` 休眠，锁 `300 MHz` | `57.3%` `suspended` | **`73.3%` `suspended` @ `37.5 MHz`** | 频率降 8× |
| **CPU `rail-power-collapse` (`state1`)** | 8 核全 **`0%`** | `c4..c7`: `91.7%–94.6%` | **`c4: 94.5%`、`c5: 98.3%`、`c6: 96.7%`、`c7: 92.1%`**；`c2/c3 > 90%`、`c0: 46.0%` | 全面进深度空闲 |
| **前/后摄与亮屏恢复验收** | — | 亮屏全恢复 | 前置 `hi846` → 后置 `s5k3l6` → 前置三轮拉流均 `exit=0` 满帧、停流秒回 `suspended`、`dmesg` 0 报错 | 0 回归、0 报错 |

---

## 四、为何 `-1.84 W ~ -1.96 W` 是“假息屏”的软件底线？（阶段 2/3 真深度睡眠卡点清单）

30 秒中断与 Runtime PM 透视暴露了剩余全部耗电源及后续攻克真 **`s2idle` + CXSD/AOSD** 的代码级卡点（均已对照运行中 `6.12.0` 内核配置、`dts/fcam-memfix.dts` 与驱动源码核实）：

1. **双 DSI 120 Hz 显示链路与 `ILITEK_TDDI` 触控（最大物理硬墙，约 `~1.5 W+`）**：
   - 息屏中断榜首位：`880000.spi`（`120.0 次/秒`）+ `ilitek_dbr_fix`（`120.0 次/秒`）= **`240.0 次/秒`**，叠加 `NT36523` 屏幕 IC、`msm_dpu` 与 ±5.5 V 偏置供电持续通电。
   - **代码级阻塞点 1（`ilitek_ipio` 驱动）**：当前触控驱动仅注册了已废弃的 `fb_register_client()`（**无 `drm_panel_follower`，无 `dev_pm_ops`**），即便 `dts/fcam-memfix.dts` 已配置 `panel = <0x3d>;`，真 DPMS 关屏或 `s2idle` 时也不会配合屏幕下电与唤醒重载 IRAM 固件。阶段 2 需补齐 `drm_panel_add_follower()` 与 `DEFINE_SIMPLE_DEV_PM_OPS`，并在唤醒后按时序恢复 `ILITEK` 固件与 `0xA6` 手写笔模式。
   - **代码级阻塞点 2（双 DSI `msm_dpu` 拆建）**：需参考同芯片 + 同款 `novatek,nt36523` 双 DSI 面板的社区机型（如 `xiaomi-elish` 在主线 6.15+ 的同步修复），先独立打通反复 `DPMS OFF ↔ ON` 零 `-22` 报错、零错相花屏。
2. **电源键缺少 `wakeup-source;`**：
   - 在 `dts/fcam-memfix.dts` 中，仅音量-（`pm8941-resin`）标注了 `wakeup-source;`，**电源键（`pm8941-pwrkey`）缺失 `wakeup-source;`**，进入真 `s2idle` 前需补全并验证 SPMI → PDC 唤醒通路。
3. **内核启动参数与调试可观测性**：
   - `/proc/cmdline` 仍带有 `clk_ignore_unused pd_ignore_unused`，会阻止未用时钟/电源域关闭；
   - `CONFIG_QCOM_STATS=m` 已编译并自动加载（`c3f0000.rpmh-stats` 已绑定），但当前内核未开启 `CONFIG_PM_DEBUG=y`（无法使用 `pm_test` 逐层验证 `freezer → devices → platform → core`）；
   - 已核实 `drivers/bypass-chg/dby-chg.c` 使用 `system_freezable_wq` 且仅将 USB 插拔设为唤醒源，**不会**在 `s2idle` 期间触发 30 秒幽灵唤醒；
   - 原本常驻活跃的相机 ISP（`ac6a000.camss`）已通过上述 `camss-video-runtime-pm-prepare-streaming.patch` 彻底修复（闲置 `100.0% suspended`）。
   - **开发踩坑记录**：SM8250 下 `qcom-camss` 的 `csiphy0` 在设备树声明为 `LEVEL_HIGH (0x04)` 而驱动以 `IRQF_TRIGGER_RISING` 申请中断，因此同一次开机内 `modprobe -r qcom_camss && modprobe qcom_camss` 会报 `error -ENXIO: IRQ csiphy0 not found`，更新 `qcom-camss.ko` 后必须通过重启加载。

---

## 五、回滚说明

若在特定环境下想临时停用息屏动态省电服务：
```bash
sudo systemctl disable --now dbr-screenoff-powersave.service
```
服务停止时会通过 `trap` 自动恢复满频 CPU、Wi-Fi Power Save 关闭、GPU `5000ms` 以及 `usb_gadget/g1/UDC` 绑定。
