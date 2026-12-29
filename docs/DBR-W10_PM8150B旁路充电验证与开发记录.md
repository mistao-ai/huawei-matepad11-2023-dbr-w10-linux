# DBR-W10（PM8150B）硬件旁路充电验证路径与开发记录

> **适用对象**：后续维护、移植或扩展 `DBR-W10` / `SM8250`（PM8150B）充电、旁路直供（Bypass Charging）与电池保护功能的开发者及 **AI 编程助手**。  
> **配套源码**：[`drivers/bypass-chg/`](../drivers/bypass-chg/) · [`71-dbr-bypass-chg.rules`](../rootfs-overlay/etc/udev/rules.d/71-dbr-bypass-chg.rules) · [`dbr-sysmon@dbr-w10`](../rootfs-overlay/gnome-extensions/dbr-sysmon@dbr-w10/) · [`osk-button@dbr-w10`](../rootfs-overlay/gnome-extensions/osk-button@dbr-w10/)

---

## 一、核心工程原则：为什么必须先「只读抓数据」再动驱动？

PM8150B 充电控制器直接管理锂电池安全、USB-C PD 9V 供电路径（`VPH_PWR`）以及硬件看门狗。**严禁凭猜测直接修改 SPMI 寄存器或跳步实装驱动**，原因如下：

1. **硬件真旁路必须实测证伪，不能靠理论猜想**：部分 PMIC 关断充电位后会连带降级 USB 输入限流（ICL）或掉出 PD 9V 合约，导致插电反而高速倒抽电池。必须先通过**纯只读遥测**实锤 `0x1042 = 0x00` 时 `VPH_PWR` 确实由外部 PD 9V 独力支撑、电芯净电流回落至近似 `0 mA`。
2. **看门狗咬死（Watchdog Bite）只能靠物理拔插恢复**：`dby-chg` 源码注释与实机测试已确认，一旦误把旁路原因位放进喂狗屏蔽掩码导致 PM8150B 硬件看门狗（`0x1643`）超时，纯软件无法清除锁存，必须拔插 USB 线。
3. **1 小时 12 次翻转预算（`CHG_BUDGET`）触发即永久锁死停管**：若无 `30s` 防抖冷却与滞回保护，用户或脚本高频切换开关会直接耗尽 `DBY_CHG_TOGGLE_LIMIT = 12`，导致驱动进入 `stopped = CHG_BUDGET` 停管态。
4. **拔线边缘 ADC 异常值陷阱**：实机历史日志实锤，拔线瞬间 `chg_temp_mc` 会跳到满量程 `377500`（`377.5°C`）；任何未严格以 `online` 为前置门控的状态机都会在拔线边缘误动作。

因此，**任何针对 PM8150B 充电/旁路功能的改动、向其他批次/内核版本的移植，都必须严格按以下六阶段验证路径逐关通过，严禁跳步！**

---

## 二、六阶段强制验证路径（AI 助手与开发者必走检查单）

```text
阶段 1：只读现状盘点（零写入）
   ↓
阶段 2：跨阶段只读遥测采样（必须满足 5 项充分必要门禁，否则禁止写驱动代码！）
   ↓
阶段 3：纯状态机解耦设计 + 宿主 C 单元测试（9/9 全绿，-Wall -Wextra -Werror）
   ↓
阶段 4：单模块编译 + vermagic / 未定义符号 ABI 校验（严禁动 reserved3 内核分区）
   ↓
阶段 5：原模块备份 + 热替换 + 分阶段实机验收（含非法输入 / 冷却 / 稳态 / 回滚就绪）
   ↓
阶段 6：桌面 UI / 通知联动 + 降级兼容 + 实机截图闭环
```

### 阶段 1：只读现状盘点（零写入）
动手前先确认设备当前充电栈基线，**全程不得写任何寄存器或模块参数**：
1. 核对当前运行的内核与 `dby-chg.ko` 基线哈希：
   ```bash
   uname -r
   modinfo dby_chg | grep -E 'filename|vermagic'
   sha256sum /lib/modules/$(uname -r)/kernel/drivers/power/supply/dby-chg.ko
   # 本机原版基线 SHA-256: 0465ebeae4499c83c125a3c8b4ac00fdce0ed7d9827711d8b94208a1de360e3a
   ```
2. 核对 `power_supply`、背光与温区真实 sysfs 路径（**注意**：本机背光路径为 `/sys/class/backlight/rt4539-backlight`，而非通用的 `backlight`）：
   ```bash
   ls /sys/class/power_supply/
   # 期望包含：dby-fg、dby-chg、tcpm-source-psy-*
   ls /sys/class/backlight/
   ```
3. 核查近几次启动的 `dby-chg` 内核日志（含 `journalctl -k -b -1` / `-2` / `-3`），确认 `write_errors=0`，并检查历史拔线边缘与满电事件日志：
   ```bash
   journalctl -k -b 0 --no-pager | grep 'dby-chg' | tail -n 30
   ```

### 阶段 2：长时只读全周期遥测（证明硬件真旁路成立）
在写任何一行驱动修改代码前，**必须先在未修改的原版 `dby-chg.ko` 上跑只读遥测**，完整捕获 **「正常充电 → 恒压尾流（`< 200 mA` 维持 `180 s`）→ 驱动自动写 `0x1042 = 0x00` 关断充电 → 高负载稳态直供」** 全过程：

- **采样脚本规范（防坑要点）**：
  - 采样粒度建议 **5 秒/条**，字段至少覆盖：时间戳、`capacity`、`voltage_now`、`current_now`（`dby-fg`）、`status` / `online`（`dby-chg`）、`tcpm` 协商电压/电流、`PM8150B` 温度、`loadavg`、CPU 大小核频率、GPU 频率、屏幕背光亮度（`rt4539-backlight`）；
  - **数据文件必须落盘到持久化目录（如 `~/.cache/dbr-bypass-collect/telemetry.csv`），严禁只放 `/tmp`**，防止采样期间设备意外重启导致宝贵数据清零；
  - 采样全程 **100% 只读**，并同步留存完整 `journalctl -k -b 0`（及重启前的 `-b -1`）内核日志用于毫秒级对齐。

- **进入编码阶段前必须同时满足的 5 项充分必要门禁（缺一不可）**：
  1. **输入通路寄存器保持激活**：`0x1042` 从 `01` 切至 `00` 后，`0x1370 = 0x32`（2500 mA ICL）、`0x1344 = 0x02`（允许 9V）、`0x1342 = 0x01`（SW Override）、`0x1366 = 0x01`（ICL Option）以及 `tcpm` 9V/3A PD 合约全部不掉线、不回退。
  2. **高负载下电芯电流归零级稳态**：在亮屏 + 高 CPU/GPU 负载（如超大核 `2.84 GHz` + GPU `587 MHz`）下，电芯净电流在约 `2 秒` 内由充电正电流回落至近似 `0 mA`（`dby-fg` 量化步进 `0.488 mA/LSB`，实测稳态 `-0.5 ~ -4.9 mA`、均值 `-2.40 mA`），无倒抽放空。
  3. **看门狗持续正常喂狗**：`0x1042 = 0x00` 状态下，`pets` 每 `30 秒` 正常递增，`feeding=1`，`write_errors=0`。
  4. **芯片显著降温**：PM8150B 温度相比边充边用明显回落（实测降温 `18–22°C`），无过温告警。
  5. **历史异常边缘已摸清**：已从历史日志确认拔线 `chg_temp_mc = 377500` 等 ADC 边缘特性，确保状态机设计时已将其纳入防护。

### 阶段 3：纯状态机解耦设计与宿主 C 单元测试（零风险先行）
确认上述 5 项数据门禁全部实锤后，才开始修改驱动，且必须遵循以下架构约束：
1. **核心策略留在纯头文件 `dby-chg-core.h`**：与内核 `regmap`/IIO 隔离，保证可在用户态主机直接编译并穷举测试。
2. **单一审计写点 + 绝不破坏看门狗**：
   - 新增独立原因位 `CHG_USER_BYPASS = 1u << 17`，**只在 `dby_chg_policy()` 中设置**，复用原版 audited `chg_enable_off()` / `chg_enable_on()`；
   - **严禁**把 `CHG_USER_BYPASS` 加入 `dby_chg_decide()` 的喂狗屏蔽掩码（喂狗仅由 `CHG_IDENTITY | CHG_READ | CHG_BAD_FLOAT | CHG_ABSENT | CHG_BAD_ENABLE | CHG_TOO_SOON` 决定）。
3. **安全优先级不可倒置**：
   - 原版过温/低温（`CHG_BAD_TEMP` / `CHG_BAD_HW_TEMP`）、过压（`CHG_BAD_VOLTAGE`）保护始终高于旁路开关；
   - 增加低电兜底：电量 `≤ 20%` 或电压 `< 3.70 V` 时自动退出旁路并恢复充电，仅当电量回升至 `≥ 25%` **且** 电压 `≥ 3.80 V` 后才允许重新旁路；
   - 充电上限模式（`50%–95%`）必须带 **`5%` 迟滞**（达上限停充、低于 `上限 - 5%` 才恢复），且确认拔线后重置本次会话的 `limit_active` 锁存；
   - 保留 `30s` 翻转冷却与每小时 `12 次` 预算；当用户触发命中 `CHG_TOGGLE_WAIT` 时，工作队列自动调度在 `30.15s` 处重评估，避免切换卡死在待机态；
   - 模块卸载（`rmmod`）时安全恢复充电使能，关机路径不做危险写操作。
4. **必须先在用户态跑通全部 9 项 C 单元测试（带 `-Werror`）**：
   ```bash
   make -C drivers/bypass-chg test
   # 必须输出：ALL 9 BYPASS STATE MACHINE UNIT TESTS PASSED!
   ```
   9 项单测覆盖：手动旁路不阻断喂狗、低电 `≤20%/<3.7V` 自动退出与 `≥25%/≥3.8V` 恢复迟滞、充电上限 `5%` 迟滞与拔线复位、过温/过压优先级高于旁路、30s 冷却拦截、12/hr 预算保护、非法参数边界校验、`rmmod` 恢复许可等。

### 阶段 4：单模块编译与二进制 ABI / 符号安全校验
- **绝对不要重新打包或刷写 `reserved3` 内核分区！** 仅编译单个外部模块 `drivers/bypass-chg/dby-chg.ko`，要求 **0 编译警告**。
- 加载到实机前，**必须完成两项静态二进制体检**：
  1. `vermagic` 完全一致：
     ```bash
     modinfo drivers/bypass-chg/dby-chg.ko | grep vermagic
     # 必须与原版完全逐字节一致：6.12.0 SMP preempt mod_unload aarch64
     ```
  2. 新增未定义内核符号全量存在于当前运行内核 `/proc/kallsyms`：
     ```bash
     # 对比新版与原版 dby-chg.ko 的 nm -u 差异（本实现仅新增 scnprintf）
     grep -w scnprintf /proc/kallsyms
     ```

### 阶段 5：备份优先热替换 + 分阶段实机验收
严禁覆盖原版驱动而不留退路，必须通过 [`drivers/bypass-chg/install_bypass.sh`](../drivers/bypass-chg/install_bypass.sh) 执行：
1. **先备份再替换**：原版 `dby-chg.ko` 自动备份到 `/lib/modules/6.12.0/backup-orig/dby-chg.ko` 并打印 SHA-256，确保 [`rollback_bypass.sh`](../drivers/bypass-chg/rollback_bypass.sh) 随时可一键还原。
2. **免重启热重载**：`sudo modprobe -r dby_chg && sudo modprobe dby_chg`。
3. **逐项实机功能验收（必须全部通过）**：
   - [ ] `cat /sys/module/dby_chg/parameters/bypass_status` 输出 `ready=1` 且 `stopped=0x0`；
   - [ ] `ls -la /sys/module/dby_chg/parameters/{bypass_enable,charge_limit_pct}` 权限为 `root:plugdev 0664`（来自 `71-dbr-bypass-chg.rules`）；
   - [ ] 普通 `plugdev` 桌面用户可通过非 root 写入（含 GNOME `Gio.File.open_readwrite()`），无需 `sudo`；
   - [ ] 非法值被内核直接拒绝返回 `-EINVAL`（实测 `bypass_enable=2`、`charge_limit_pct=49` / `96` 均拒写且不改变当前值）；
   - [ ] 实测 `0x1042: 01 → 00 → 01` 真实硬件切换成功，30 秒冷却内再次操作显示 `cooldown_s` 并在冷却结束后自动完成切换；
   - [ ] 打开旁路供电后在常规亮屏使用下实测 `dby-fg/current_now` 稳定在 `-2.4 ~ -3.9 mA`，`journalctl -k` 全程 `write_errors=0`、`stopped=0x0`。

### 阶段 6：桌面 UI / 通知联动与实机截图闭环
1. **状态判定必须以硬件真实寄存器为准，不能只看开关参数**：
   - 当用户仅开启「限充 80%」（`bypass_enable=0, charge_limit_pct=80`）或满电进入旁路（`mode=limit` / `mode=full`）时，硬件 `enable_reg` 已为 `00`（真实处于旁路供电）。
   - `dbr-sysmon@dbr-w10` 的旁路按钮**只要检测到 `online=1 && enable_reg==00` 即必须青绿高亮**（并明确区分 `旁路直供：开` / `自动` / `满电`），避免出现「底层已在旁路直供，但按钮灰暗让人误以为未生效」的认知误导。
2. **未装新版驱动时的优雅降级**：若用户仅部署了扩展而未替换 `dby-chg.ko`（缺少 `bypass_status`），UI 必须静默隐藏旁路控件而不产生 GNOME Shell 报错。
3. **浮动胶囊防误弹**：`osk-button@dbr-w10` 需正确识别 `Charging ↔ Not charging` 属于旁路切换，显示硬件旁路专属提示，不误弹「反复拔插电源」。
4. **发布前硬校验**：所有修改的 `.js` 必须通过 Node ESM（`vm.SourceTextModule`）语法校验、`.css` 括号配平、`.sh` 通过 `bash -n`，并在平板实机上截屏核验最终视觉布局与状态高亮。

---

## 三、实机全周期只读采样实锤数据（2026-12-29 `14:43 ~ 16:39`）

> 采集环境：HUAWEI MatePad 11 (2023) `DBR-W10` · Linux `6.12.0` · 原版 `dby-chg.ko` · USB-C PD 3.0 `9.0 V / 3.0 A`（ICL `0x32` = `2500 mA`）· 共 **968 组 5 秒粒度只读采样** + 完整双启动内核日志（全程 0 写入）。

### 1. 充电 → 恒压尾流 → 硬件旁路切换全周期时间线

| 阶段 | 时间 | 表显电量 | 电芯电压 | 电芯电流 / 功率 | PM8150B 温度 | `0x1042` / `dby-chg` 状态 |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| 恒压初期 | `14:43:37` | `94%` | `4.3996 V` | `+2500 mA` (`+11.00 W`) | `51.8°C`（峰值 `59.3°C`） | `01` / `Charging` |
| 表显满百 | `14:49:01` | `100%` | `4.4004 V` | `+2082 mA` (`+9.16 W`) | `46.5°C` | `01` / `Charging` |
| CV 中段 | `15:18:49` | `100%` | `4.4006 V` | `+894 mA` (`+3.93 W`) | `40.6°C` | `01` / `Charging` |
| CV 尾段 | `15:39:49` | `100%` | `4.4014 V` | `+519 mA` (`+2.28 W`) | `36.1°C` | `01` / `Charging` |
| 高载检验 | `16:24:38` | `100%` | `4.4009 V` | `+222 mA` (`+0.98 W`) | `42.1°C`（`load 6.03`） | `01` / `Charging`（零倒抽） |
| 首次跨线 `<200mA` | `16:32:10` | `100%` | `4.4006 V` | `+199.7 mA` (`+0.88 W`) | `~35°C` | `01` / 开始 `180s` 满电计时 |
| **写 `0x1042=0x00`** | **`16:35:25`** | **`100%`** | **`4.4006 V`** | **`+180.2 → -1.95 mA`（2s 内）** | **`35.2°C`** | **`00` / `full=1`、`reason=0x80`、`pets=161`** |
| **硬件旁路稳态** | **`16:35:31 ~ 16:39:42`** | **`100%`** | **均值 `4.3806 V`** | **均值 `-2.40 mA` (`-10.5 mW`)** | **均值 `36.4°C`** | **`00` / `Full`、`feeding=1`、`pets=162+`** |

### 2. `16:35:25` 切换瞬间内核事件（毫秒级实锤）

```text
16:35:25 (elapsed=4920875 ms): event=1 full=1 enable_reg=00 want_enable=0 reason=0x80  pets=161 V=4400623uV I=+180175uA icl=32 allow=02 ovr=01 opt=01
16:35:25 (elapsed=4920881 ms): event=1 full=1 enable_reg=00 want_enable=0 reason=0x2c0 pets=161 V=4400623uV I=+180175uA (+6ms chg-state-change IRQ)
16:35:27 (elapsed=4922890 ms): event=1 full=1 enable_reg=00 want_enable=0 reason=0x280 pets=161 V=4384266uV I=  -1953uA (电流 2 秒内归零，16.4mV IR 压降消失)
16:35:58 (elapsed=4953642 ms): event=1 full=1 enable_reg=00 want_enable=0 reason=0x80  pets=162 V=4382313uV I=  -3417uA (+30s 看门狗正常续喂，零错误)
```

### 3. 稳态旁路高负载抽样（`enable_reg=00`，亮屏 + TUN VPN）

| 时间 | `load1` | CPU 频率（小/中/超大核） | GPU 频率 | 电芯电压 | 电芯电流 | PM8150B 温度 |
| :--- | ---: | :--- | ---: | ---: | ---: | ---: |
| `16:36:51` | `2.51` | `1.25 / 0.71 / 2.84 GHz` | `587 MHz` | `4.3811 V` | **`-2.93 mA`** | `37.0°C` |
| `16:37:31` | `2.50` | `1.34 / 0.71 / 2.84 GHz` | `587 MHz` | `4.3799 V` | **`-2.44 mA`** | `37.2°C` |
| `16:37:21` | `2.49` | `0.88 / 0.71 / 2.84 GHz` | `587 MHz` | `4.3808 V` | **`-1.46 mA`** | `37.0°C` |
| `16:36:46` | `2.47` | `1.80 / 0.71 / 0.84 GHz` | `587 MHz` | `4.3804 V` | **`-1.46 mA`** | `37.1°C` |

- 51 组稳态旁路样本中，电芯电流全程稳定在 `-0.49 ~ -4.88 mA`（仅为 `dby-fg` `0.488 mA/LSB` 精度的 `1~10 LSB` 静态自耗），实装驱动后用户实机开启旁路供电亦复测一致（`-2.44 ~ -3.91 mA`、`4.378 V`、`36.0°C`、`write_errors=0`）。

---

## 四、给 AI 助手的 7 条防踩坑铁律（严禁犯错）

| # | 常见错误做法（严禁） | 正确做法（必须） |
| :---: | :--- | :--- |
| **1** | 不抓数据直接写驱动或用 `devmem`/SPMI 盲改 PM8150B 寄存器 | 必须先走阶段 1–2 只读长时遥测，集齐 5 项充分必要实测证据再改代码 |
| **2** | 把长时间遥测脚本的 CSV 输出存到 `/tmp` | 必须存到 `~/.cache/...` 等持久化路径，防止设备中途重启丢失全部数据 |
| **3** | 把 `CHG_USER_BYPASS` 加入 `dby_chg_decide()` 导致停止喂狗 | 仅在 `dby_chg_policy()` 控制 `want_enable`，保持每 30 秒持续喂狗 `0x1643=0x01` |
| **4** | 忽视 `30s` 冷却与 `12 次/小时` 预算限制，直接连写切换测试 | 遵守 `DBY_CHG_TOGGLE_MS` 与 `DBY_CHG_TOGGLE_LIMIT`，用 5% 迟滞与自动重调度避免 `CHG_BUDGET` 锁死 |
| **5** | 忽视拔线瞬间 `chg_temp_mc = 377500` 满量程跳变 | 所有状态转换均先判 `online`，离线边缘保留故障/拥有权状态且仅在确认拔线后清 `limit_active` |
| **6** | 为了改单模块去重新编译刷写 `reserved3` FIT 内核 | 只单独编译 `dby-chg.ko`，校验 `vermagic` 与 `/proc/kallsyms` 后先备份原 `.ko` 再热替换 |
| **7** | UI 仅凭 `bypass_enable == 1` 判断按钮亮暗 | 只要 `online == 1 && enable_reg == 00`（含 `manual`/`limit`/`full`）即高亮指示真实硬件旁路状态 |
