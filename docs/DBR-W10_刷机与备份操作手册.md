# Huawei MatePad 11 2023 柔光版（DBR-W10）9008 备份与主线 Linux 实操手册

> **适用本机实测档案**（2026-12-25 通过 ADB 实测确认）：
> - **机型与主板**：`DBR-W10`（`HWDBR-H`，主板代号 `DBR` / `SH1DBRLM`，`boardid=8440`）
> - **芯片平台**：高通骁龙 870（`kona` / `SM8250-AC`，大核 3.187 GHz）
> - **当前系统**：HarmonyOS `4.2.0.247(C00E100R3P5)`（Android 12 / API 31，内核 `4.19.157-perf+`）
> - **存储与关键分区**：UFS 单槽动态分区（`soc/1d84000.ufshc`）
>   - LUN4：`abl -> sde6`、`boot -> sde9`、`vbmeta -> sde12`、`dtbo -> sde13`
>   - LUN0：`oeminfo -> sda7`、`reserved3 -> sda13`、`recovery -> sda19`、`recovery_ramdisk -> sda20`、`ramdisk -> sda22`、`recovery_vbmeta -> sda24`、`super -> sda37`
> - **外设实测与 `dbr-w00-drivers` 匹配度**：背光 `RT4539`、Wi-Fi `dbr_w10_vb_bdwlan.bin`（与 `dbr_w00_vb_bdwlan.bin` SHA-256 完全一致）、音频 4×`TFA9874` + `ES7243E`、传感器 `LIS2DW12` + `TCS3408`、后摄 `4208×3120`（S5K3L6）、触控 `spi0.0`（`W358AX1100/1300`）、面板 `110/190` 均与 [`refs/dbr-w00-drivers`](refs/dbr-w00-drivers/README.md) 高度同源。

---

## 一、安全红线（动手前必读）

1. **绝不在完成 9008 全量备份前做任何写入操作**。没有本机原厂 `abl.img`、`recovery.img`、`recovery_vbmeta.img` 和 GPT 备份 = 失去回滚鸿蒙的唯一退路。
2. **绝不修改或误刷 `GPT`、`xbl`、`xbl_config`、`cdt`、`ddr`、`persist`、`oeminfo`、`modemst1/2`**。写坏 `xbl` 或 GPT 可能导致永久硬砖（连 9008 都进不去）。
3. **半残解锁的预期后果**：将 DBY-W09 解锁版 ABL 刷入 `DBR-W10` 后，**原厂 HarmonyOS 4.2 将无法启动**（这是预期行为，不是刷坏），目的是开放 Fastboot 刷入 U-Boot 和主线 Linux。随时可通过 9008 刷回原厂备份恢复鸿蒙。
4. **绝不混刷 DBY-W09 的 `boot`/`super`/`vendor` 镜像**，仅借用其解锁版 `abl`。
5. **所有签名二进制必须逐字节核对 SHA-256**，切勿使用哈希不一致的文件。

---

## 二、工作区目录说明

| 路径 | 用途 |
|---|---|
| `tools/edl-mac` | 已配好本地 Python 3.12 + `libusb-1.0` 的 `bkerler/edl` 启动包装器 |
| `tools/platform-tools/` | 官方最新版 macOS `adb` 与 `fastboot`（v37.0.3） |
| `firmware/` | 放置你自行准备的 `dbyprog_emmc_firehose` 和 `abl_hw865870unlock.elf` |
| `backups/` | 9008 只读探测与全量备份输出目录（自动生成 `SHA256SUMS.txt`） |
| `scripts/00_check_env.sh` | 一键检测工具链、USB 9008 端口与 `firmware/` 文件哈希（纯只读） |
| `scripts/01_edl_probe_and_backup.sh` | 纯只读探测（`probe`）与 UFS 全量备份（`backup` / `full`） |
| `scripts/02_prepare_unlock_abl.sh` | 本地将 602,112 B 的解锁 ABL 零填充为 4 MB 并校验哈希（不接触设备） |
| `scripts/99_edl_restore_harmonyos.sh` | 9008 一键回滚原厂 `abl`/`recovery`/`recovery_vbmeta` 恢复鸿蒙（带哈希校验与 `YES` 确认） |
| `refs/dbr-w00-drivers/` | 已拉取的 `yuuko-1410/dbr-w00-drivers`（含 Linux 6.12 驱动、预编译 FIT 与原始 `docs/unlock.md`） |

---

## 三、阶段 0：准备文件并核对环境

1. 自行准备以下两个华为 SM8250 签名二进制，放入 `firmware/` 目录（参考 `refs/dbr-w00-drivers/docs/unlock.md`）：

   | 文件名 | 大小 | 期望 SHA-256 | 阶段 |
   |---|---:|---|---|
   | `firmware/dbyprog_emmc_firehose` | `697,648 B` | `a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d` | 阶段 2 只读探测与备份必选 |
   | `firmware/abl_hw865870unlock.elf` | `602,112 B` | `552e96d2565627563b7f2b072f720efd048abdf11fa050959aec55e7d3f0b79d` | 阶段 3 解锁时才需要 |

2. 运行环境与哈希检查：
   ```bash
   ./scripts/00_check_env.sh
   ```

---

## 四、阶段 1：让 DBR-W10 进入高通 9008（EDL）模式

已实测本机 `4.2.0.247` 封堵了 `adb reboot edl`（`ro.boot.bootreason=reboot,edl` 会被 ABL 忽略并正常开机），必须通过物理方式触发：

- **方式 A（推荐先无损试错，约 20%–40% 概率）**：使用**高通/华为 Type-C 9008 工程线（带按键开关）**
  1. 平板完全关机，先连接 Mac 一端；
  2. 按住工程线开关按钮，插入平板 Type-C 口，保持按住 5–10 秒后松开；
  3. 在 Mac 上运行 `./scripts/00_check_env.sh`，查看是否出现 `✅ 检测到 Qualcomm EDL 9008 设备 (05c6:9008)`。
- **方式 B（硬件直连，95%+ 概率）**：**拆后盖短接主板 Testpoint（9008 测试点）**
  1. 加热后盖边缘软化背胶，用吸盘与塑料撬片沿缝隙缓拆（防扯断排线）；
  2. **务必先断开电池排线**（防止短路烧主板）；
  3. 参照维修论坛（如东海维修论坛 / 点位图）查找 `DBR-W10` / `DBR-W00` 主板 9008 短接点，用绝缘镊子短接该点与主板地线（GND/屏蔽罩）的同时插入连接 Mac 的 USB 数据线；
  4. Mac 识别出 `05c6:9008` 后松开镊子（屏幕黑屏无显示为正常现象）。

> **退出 9008 恢复正常开机**：拔掉数据线，重新接回电池排线（如已断开），长按电源键 **15–40 秒** 强制重启即可回到原厂 HarmonyOS。

---

## 五、阶段 2：纯只读验证 + 全量备份（安全闸门，零写入）

### 1. 先做纯只读握手测试（5 秒，零风险）
```bash
./scripts/01_edl_probe_and_backup.sh probe
```
- **如果成功打印 UFS 分区表（含 `abl` / `recovery` / `oeminfo` / `super`）**：证明你的 `DBR-W10` 硬件熔丝接受 `dbyprog_emmc_firehose`，可以继续。
- **如果握手失败或被拒**：直接停止并长按电源键重启回鸿蒙，设备毫发无损。

### 2. 执行全量备份（解锁前必做！）
```bash
./scripts/01_edl_probe_and_backup.sh backup
```
- 默认跳过 `userdata`，备份 GPT + 优先单独备份 `priority/`（`abl`、`boot`、`dtbo`、`vbmeta`、`recovery`、`recovery_ramdisk`、`recovery_vbmeta`、`oeminfo`、`misc`、`persist`）+ 其余所有 UFS 分区（约 12–16 GB），并自动生成 `SHA256SUMS.txt`。
- 若需要连同用户数据一起备份，可改用 `./scripts/01_edl_probe_and_backup.sh full`。
- **备份完成后**：务必将 `backups/<时间戳>/priority/` 和 `gpt/` **额外拷贝一份到 U 盘或外置硬盘**！

---

## 六、阶段 3：准备并刷入解锁 ABL（谨慎操作）

> ⚠️ 确认你已完成阶段 2 全量备份并校验无误，且知晓此步之后原厂 HarmonyOS 将无法启动（需回滚才可再进鸿蒙）。

1. 本地生成并校验 4 MB 填充版解锁 ABL（仅在电脑本地处理，不写入平板）：
   ```bash
   ./scripts/02_prepare_unlock_abl.sh
   ```
   确认输出 `abl-unlock-4m.img` 的 SHA-256 为 `b39de91b88ef13db83892cd2e8dc4b914f7f9ed86954039fb1f64fbbf8460011`。

2. 平板保持 9008 模式，写入 LUN4 的 `abl` 分区（务必核对 `--lun=4` 与分区名 `abl`）：
   ```bash
   ./tools/edl-mac w abl firmware/abl-unlock-4m.img \
     --memory=ufs --lun=4 --loader="$PWD/firmware/dbyprog_emmc_firehose"
   ```

3. 重启进 Fastboot 验证：
   ```bash
   ./tools/edl-mac reset --memory=ufs --loader="$PWD/firmware/dbyprog_emmc_firehose"
   ```
   - **硬件按键实测行为（重要更正）**：
     - **强制关机 / 重启**：同时长按 **开机键 + 音量-**；
     - **进入底层 Fastboot 刷机模式**：**必须插着 USB 数据线**，同时按住 **开机键 + 音量-**；
     - **未插数据线时**：即使同时按住 **开机键 + 音量-**，设备仍会走 **U-Boot** 启动流程（不会进入底层 Fastboot）。
   - 运行 `./tools/platform-tools/fastboot devices` 与 `./tools/platform-tools/fastboot getvar is-userspace`（需返回 `no`）。

---

## 七、阶段 4：封装 U-Boot Recovery 并启动主线 Linux 6.12

详细构建原理见 [`refs/dbr-w00-drivers/docs/unlock.md`](refs/dbr-w00-drivers/docs/unlock.md) 和 [`refs/dbr-w00-drivers/README.md`](refs/dbr-w00-drivers/README.md)，核心步骤如下：

1. **用本机原厂 `recovery.img` 封装 U-Boot**（切勿直接照搬他人机器的 `recovery` 镜像）：
   - 以你备份出的 `backups/<时间戳>/priority/recovery.img` 为模板，保留其 ramdisk / dtbo / dtb / AVB 尾部，仅将 kernel 段替换为 `gzip(u-boot.bin)`（原版无美化 U-Boot v2026.10，已将设备树型号由 `DBY-W09` 修正为 `Huawei MatePad 11 (DBR-W10)`，并保留 `noabort` 防误触选项），并生成配套的 `recovery_vbmeta`。
2. **Fastboot 刷入 U-Boot Recovery**：
   ```bash
   ./tools/platform-tools/fastboot flash recovery recovery-noabort.img
   ./tools/platform-tools/fastboot flash recovery_vbmeta recovery_vbmeta-noabort.img
   ```
3. **刷入主线 Linux 6.12 FIT 镜像到 `reserved3` 分区**：
   - 重启按 **电源键 + 音量键** 进 U-Boot 菜单 → 选择 `Enable fastboot mode`；
   - 刷入本工作区已拉取的预编译 FIT（或根据你本机面板/触控自编译后的 FIT）：
     ```bash
     ./tools/platform-tools/fastboot flash reserved3 refs/dbr-w00-drivers/prebuilt/fit/dbr-w00-audio20.itb
     ./tools/platform-tools/fastboot continue
     ```
4. **进入 Linux 后安装驱动模块与配置**：
   - 参照 `refs/dbr-w00-drivers/README.md` 运行 `install-rootfs.sh` 并执行 `verify.sh` 验证相机、音频、Wi-Fi、触控。
   - **DBR-W10 特别提示**：如遇亮屏/触控不匹配，在 `refs/dbr-w00-drivers/drivers/` 内切换面板配置（`110` vs `190`）或触控驱动（Novatek N9Z vs Ilitek IPIO）重新构建内核 FIT 即可；Wi-Fi 射频板级校准文件已证实与 `DBR-W00` 完全一致。

---

## 八、紧急回滚：恢复原厂 HarmonyOS 4.2

只要没有破坏 `GPT` 和 `xbl`，随时可以通过 9008 恢复原厂鸿蒙：

```bash
./scripts/99_edl_restore_harmonyos.sh backups/<你的备份目录>
```

脚本会自动校验 `dbyprog_emmc_firehose` 和原厂备份的 SHA-256，并在输入大写 `YES` 后将 `abl`（LUN4）、`recovery`（LUN0）、`recovery_vbmeta`（LUN0）写回。
