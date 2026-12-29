# DBR-W10 PM8150B 硬件旁路直供与充电上限驱动（`dby-chg`）

本目录提供华为 MatePad 11 (2023) 柔光版（`DBR-W10` / `SM8250`）在主线 Linux `6.12.0` 上的 **PM8150B 硬件旁路充电（Bypass Charging）与充电上限保护**单模块扩展源码、宿主 C 单元测试及安全部署/一键回滚脚本。

> [!IMPORTANT]
> **任何二次修改、参数调整或向其他批次/内核移植前，请务必先阅读完整验证路径与实测报告**：  
> [`docs/DBR-W10_PM8150B旁路充电验证与开发记录.md`](../../docs/DBR-W10_PM8150B旁路充电验证与开发记录.md)（严格执行「先只读长时遥测 → 5 项充分必要门禁 → 9 项 C 单测 → ABI/符号校验 → 备份热替换与实机验收」，**严禁跳过验证盲改 PMIC 寄存器**）。

## 文件清单

| 文件 | 作用 |
| :--- | :--- |
| `dby-chg-core.h` | 纯 C 核心状态机（与内核 I/O 解耦，支持用户态宿主单测），新增 `CHG_USER_BYPASS = 1u << 17`、低电兜底与限充 5% 迟滞 |
| `dby-chg.c` | PM8150B `dby-chg.ko` 内核模块源码，新增 `bypass_enable`、`charge_limit_pct` 与只读 `bypass_status` 参数及冷却自动重调度 |
| `test_bypass_core.c` | 9 项宿主 C 状态机单元测试（覆盖喂狗不中断、低电退出/恢复迟滞、限充迟滞/拔线复位、热/压优先级、冷却与预算护栏等） |
| `Makefile` | 编译单个 `dby-chg.ko` 模块（`make`）及运行宿主 C 单元测试（`make test`） |
| `install_bypass.sh` | 自动备份原版 `dby-chg.ko` 至 `/lib/modules/6.12.0/backup-orig/`、安装 udev 规则并热重载（零改动 `reserved3` 分区） |
| `rollback_bypass.sh` | 一键还原原版 `dby-chg.ko`、移除旁路 udev 规则并热重载恢复 |

## 运行时 sysfs 接口（`/sys/module/dby_chg/parameters/`）

| 参数 | 权限 | 取值与行为 |
| :--- | :--- | :--- |
| `bypass_enable` | `0664`（`root:plugdev`） | `0` = 关闭手动旁路；`1` = 开启硬件旁路直供（电量 `≤ 20%` 或电压 `< 3.70 V` 自动退出，回升至 `≥ 25%` 且 `≥ 3.80 V` 后恢复） |
| `charge_limit_pct` | `0664`（`root:plugdev`） | `0` = 关闭限充；`50..95` = 达到上限自动进入硬件旁路，低于 `上限 - 5%` 恢复回充；拔线后重置本次会话迟滞锁存（非法值返回 `-EINVAL`） |
| `bypass_status` | `0444`（只读） | 输出单行实时硬件快照：`ready`、`active`、`mode`（`manual`/`limit`/`full`/`charging`/`low_batt`/`pending_on`/`pending_off`/`offline`/`stopped`）、`online`、`enable_reg`、`want_enable`、`cooldown_s`、`budget_rem`、`stopped` |

## 硬件安全护栏（全部在内核态强制执行）

- **不中断看门狗**：`CHG_USER_BYPASS` 不影响 `0x1643 = 0x01` 每 30 秒喂狗，也不会撤销 PD 9V 合约与 ICL 配置（`0x1370`/`0x1344`/`0x1342`/`0x1366` 保持激活）。
- **热/压/低电优先**：原版电池温度与过压保护及 `≤ 20% / < 3.70 V` 低电底线优先级均高于用户旁路。
- **防抖与预算守卫**：保留 `30s` 最小翻转间隔（命中 `CHG_TOGGLE_WAIT` 后 `30.15s` 自动重评估生效）与每小时 `12 次` 切换上限。
- **卸载安全恢复**：`rmmod` 路径自动恢复充电使能，避免意外停留在关充状态。

## 单元测试、编译、部署与回滚

```bash
# 1. 先运行 9 项状态机单元测试（必须全通过）
make -C drivers/bypass-chg test

# 2. 仅编译单个 dby-chg.ko 模块（严禁改刷 reserved3 内核分区）
make -C drivers/bypass-chg KDIR=/path/to/linux-6.12.0-build

# 3. 加载前核对 vermagic 与新增符号（须完全匹配 6.12.0 SMP preempt mod_unload aarch64）
modinfo drivers/bypass-chg/dby-chg.ko | grep vermagic

# 4. 确保桌面用户已加入 plugdev 组（免 sudo 切换旁路），随后安全热替换安装
sudo usermod -aG plugdev "$USER"
./drivers/bypass-chg/install_bypass.sh

# 5. 随时一键回滚到原版 dby-chg.ko
./drivers/bypass-chg/rollback_bypass.sh
```
