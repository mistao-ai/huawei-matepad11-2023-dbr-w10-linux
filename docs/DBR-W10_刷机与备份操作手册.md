# Huawei MatePad 11 2023 柔光版（DBR-W10）9008 备份与主线 Linux 实操手册

> **版本同步**：已对齐至 **`v1.0.3`**（2026-12-28），所有镜像、路径与命令与根 [`README.md`](../README.md) 和 [`AGENTS.md`](../AGENTS.md) 保持完全一致。
>
> **适用本机实测档案**：
> - **机型与主板**：`DBR-W10`（`HWDBR-H`，主板代号 `DBR` / `SH1DBRLM`，`boardid=8440`）
> - **芯片平台**：高通骁龙 870（`kona` / `SM8250-AC`，主线共用 `qcom,sm8250`）
> - **存储与关键分区**：UFS 单槽动态分区（`soc/1d84000.ufshc`）
>   - LUN4：`abl -> sde6`、`boot -> sde9`（**全程保持原厂 HarmonyOS 未改动**）、`vbmeta -> sde12`、`dtbo -> sde13`
>   - LUN0：`misc -> sda4`（置 `boot-recovery`）、`oeminfo -> sda7`、`reserved3 -> sda13`（Linux FIT 内核，上限 24 MiB）、`recovery -> sda19`（存放封装后的 U-Boot）、`recovery_ramdisk -> sda20`、`recovery_vbmeta -> sda24`、`super -> sda37`
> - **外设实测批次**：显示面板为 **`190` 批次**（`huawei,dbr-w00-190` / `novatek,nt36523`）、背光 `RT4539`、触控为 `ILITEK_TDDI`（Chip PID `0x98821d03`，鸿蒙料号 `W358AX1100/1300`）、音频 4×`TFA9874` + `ES7243E`、后摄 `S5K3L6` + `FP5510`、前摄 `HI846`、Wi-Fi `QCA6390/6391`。上游社区基础驱动参考：[yuuko-1410/dbr-w00-drivers](https://github.com/yuuko-1410/dbr-w00-drivers)。

---

## 一、安全红线（动手前必读）

1. **绝不在完成 9008 全量备份并校验 `SHA256SUMS.txt` 前做任何写入操作**。没有本机原厂 `abl.img`、`recovery.img`、`recovery_vbmeta.img`、`misc.img` 和 GPT 备份 = 失去回滚鸿蒙的唯一退路。
2. **绝不修改或误刷 `GPT`、`boot`、`xbl`、`xbl_config`、`cdt`、`ddr`、`persist`、`oeminfo`、`modemst1/2`**。写坏 `xbl` 或 GPT 可能导致永久硬砖。
3. **半残解锁的预期后果**：将 DBY-W09 解锁版 ABL 刷入 `DBR-W10` 后，**原厂 HarmonyOS 4.2 将无法启动**（这是预期行为，不是刷坏），目的是开放 Fastboot 刷入 U-Boot 和主线 Linux。随时可通过 9008 刷回原厂备份恢复鸿蒙。
4. **绝不混刷 DBY-W09 的 `boot`/`super`/`vendor` 镜像**，仅借用其解锁版 `abl`。
5. **所有签名二进制与 Release 产物必须逐字节核对 SHA-256**，切勿使用哈希不一致的文件。

---

## 二、宿主工具与目录说明（支持 macOS / Linux）

| 路径 | 用途 |
|---|---|
| [`tools/README.md`](../tools/README.md) | macOS / Linux 下安装 `bkerler/edl` 与 Android `platform-tools`（`adb`/`fastboot`）的说明 |
| [`firmware/README.txt`](../firmware/README.txt) | 自行准备并放置 `dbyprog_emmc_firehose` 和 `abl_hw865870unlock.elf` 的校验说明 |
| `backups/` | 9008 只读探测与全量备份输出目录（自动生成并校验 `SHA256SUMS.txt`） |
| `scripts/00_check_env.sh` | 一键检测工具链、USB 9008 端口与 `firmware/` 文件哈希（纯只读） |
| `scripts/01_edl_probe_and_backup.sh` | 纯只读探测（`probe`）与 UFS 全量备份（`backup` / `full`，完成后自动校验 SHA-256） |
| `scripts/02_prepare_unlock_abl.sh` | 本地将 602,112 B 的解锁 ABL 零填充为 4 MB 并校验哈希（不接触设备） |
| `scripts/99_edl_restore_harmonyos.sh` | 9008 一键回滚原厂 `abl`/`recovery`/`recovery_vbmeta`/`misc` 恢复鸿蒙（带哈希校验与 `YES` 确认） |

---

## 三、阶段 0：准备工具与校验环境

1. 按 [`tools/README.md`](../tools/README.md) 安装 `bkerler/edl` 与 `adb` / `fastboot`（脚本会自动查找 `EDL`/`ADB`/`FASTBOOT` 环境变量、`tools/` 目录或系统 `PATH`）。
2. 自行准备以下两个华为 SM8250 签名二进制，放入 `firmware/` 目录（详见 [`firmware/README.txt`](../firmware/README.txt)）：

   | 文件名 | 大小 | 期望 SHA-256 | 阶段 |
   |---|---:|---|---|
   | `firmware/dbyprog_emmc_firehose` | `697,648 B` | `a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d` | 阶段 2 只读探测与备份必选 |
   | `firmware/abl_hw865870unlock.elf` | `602,112 B` | `552e96d2565627563b7f2b072f720efd048abdf11fa050959aec55e7d3f0b79d` | 阶段 3 解锁时才需要 |

3. 运行环境与哈希检查：
   ```bash
   ./scripts/00_check_env.sh
   ```

---

## 四、阶段 1：让 DBR-W10 进入高通 9008（EDL）模式

HarmonyOS 4.2 已封堵 `adb reboot edl`，必须通过物理方式触发：

- **方式 A（推荐先无损试错）**：使用**高通/华为 Type-C 9008 工程线（带按键开关）**
  1. 平板完全关机，先连接主机一端；
  2. 按住工程线开关按钮，插入平板 Type-C 口，保持按住 5–10 秒后松开；
  3. 在主机运行 `./scripts/00_check_env.sh`，确认出现 `✅ 检测到 Qualcomm EDL 9008 设备 (05c6:9008)`。
- **方式 B（硬件直连）**：**拆后盖短接主板 Testpoint（9008 测试点）**
  1. 加热后盖边缘软化背胶，缓拆后盖并**务必先断开电池排线**；
  2. 用绝缘镊子短接 `DBR-W10` / `DBR-W00` 主板 9008 测试点与 GND，同时插入连接主机的 USB 数据线；
  3. 主机识别出 `05c6:9008` 后松开镊子（屏幕黑屏无显示为正常现象）。

> **退出 9008 恢复正常开机**：拔掉数据线，重新接回电池排线（如已断开），同时长按 **`开机键 + 音量-`**（或长按电源键 15–40 秒）强制重启即可。

---

## 五、阶段 2：纯只读验证 + 全量备份（安全闸门，零写入）

### 1. 先做纯只读握手测试（约 5 秒，零写入）
```bash
./scripts/01_edl_probe_and_backup.sh probe
```
- **成功打印 UFS 分区表（含 `abl` / `recovery` / `oeminfo` / `super`）** → 证明设备接受该 Firehose Loader。
- **握手失败或被拒** → 立即停止并强制重启回鸿蒙，设备毫发无损。

### 2. 执行全量备份（解锁前强制必做！）
```bash
./scripts/01_edl_probe_and_backup.sh backup
```
- 默认跳过 `userdata`，备份 GPT + `priority/`（`abl`、`boot`、`dtbo`、`vbmeta`、`recovery`、`recovery_ramdisk`、`recovery_vbmeta`、`oeminfo`、`misc`、`persist`）+ 其余所有 UFS 分区（约 12–16 GB），并**自动生成且执行 `SHA256SUMS.txt` 完整性校验**。
- 如需连同用户数据一起备份，可改用 `./scripts/01_edl_probe_and_backup.sh full`。
- **备份完成后**：务必把 `backups/<时间戳>/priority/`、`gpt/` 与 `SHA256SUMS.txt` 额外拷贝到外置硬盘或云盘。

---

## 六、阶段 3：准备并刷入解锁 ABL

> ⚠️ 请确保已完成阶段 2 全量备份并校验通过，且知晓此步之后原厂 HarmonyOS 将无法启动（需回滚才可再进鸿蒙）。

1. 本地生成并校验 4 MB 填充版解锁 ABL：
   ```bash
   ./scripts/02_prepare_unlock_abl.sh
   ```
   确认 `abl-unlock-4m.img` 的 SHA-256 为 `b39de91b88ef13db83892cd2e8dc4b914f7f9ed86954039fb1f64fbbf8460011`。

2. 平板保持 9008 模式，写入 LUN4 的 `abl` 分区（将 `edl` 替换为你的实际 `EDL` 路径）：
   ```bash
   edl w abl firmware/abl-unlock-4m.img \
     --memory=ufs --lun=4 --loader="$PWD/firmware/dbyprog_emmc_firehose"
   edl reset --memory=ufs --loader="$PWD/firmware/dbyprog_emmc_firehose"
   ```

3. **实测物理按键进入底层 Fastboot**：
   - **必须插着 USB 数据线**，同时按住 **`开机键 + 音量-`** 进入底层 ABL Fastboot；
   - **未插数据线时**，即使按住 `开机键 + 音量-`，设备仍会进入 U-Boot 启动流程；
   - 运行 `fastboot devices` 与 `fastboot getvar is-userspace`（需返回 `no`）。

---

## 七、阶段 4：封装 U-Boot Recovery、刷入稳定版 FIT 并部署 Ubuntu 26.04

> 以下产物均从本仓库 **GitHub Releases `v1.0.3`** 下载并使用 `SHA256SUMS-v1.0.3.txt` 校验。

1. **用本机原厂 `recovery.img` 封装 `u-boot.bin`**（切勿混用他机 `recovery` 镜像）：
   - 使用 Android 官方 `unpack_bootimg` / `mkbootimg`（或上游 [yuuko-1410/dbr-w00-drivers](https://github.com/yuuko-1410/dbr-w00-drivers) 的打包流程）拆解本机备份的 `priority/recovery.img`；
   - 保留原厂的 `ramdisk`、`cmdline`、`pagesize`、`os_version` 与偏移参数，仅将 `kernel` 替换为 `gzip -9 -c u-boot.bin`（`v1.0.3` Release 中的 `u-boot.bin` 为原版无美化 `v2026.10`，已修正型号 `Huawei MatePad 11 (DBR-W10)` 并启用 `noabort`）；
   - 使用 `avbtool make_vbmeta_image --flags 2` 生成禁校验的 `recovery_vbmeta-noabort.img`（或使用上游指引的空 vbmeta），并在 `misc` 写入 `boot-recovery`（U-Boot 引导链路要求）。
2. **Fastboot 刷入 U-Boot Recovery**：
   ```bash
   fastboot flash recovery recovery-noabort.img
   fastboot flash recovery_vbmeta recovery_vbmeta-noabort.img
   ```
3. **刷入本仓库最终稳定版 Linux 6.12 FIT 镜像到 `reserved3` 分区（含内存黑洞修复！）**：
   - 先核对下载的 `dbr-w10-fcam-memfix.itb` SHA-256 为 `4e00b270e66e274f658b334795af6df6fe417934ece59bcd1a950dd640ba9370`（**严禁刷入社区旧版不含内存黑洞修复的 `dbr-w00-audio20.itb`**）；
   - 在 U-Boot 菜单选择 `Fastboot` 模式后执行：
     ```bash
     fastboot flash reserved3 dbr-w10-fcam-memfix.itb
     ```
4. **在 `userdata` 部署 Ubuntu 26.04 ARM64 根文件系统**：
   - 通过 U-Boot 的 **USB Mass Storage (UMS)** 模式将平板 UFS 挂载到电脑，对 `userdata` 分区（`sda40` / `userdata`）格式化为 `ext4`（卷标建议 `ubuntu` 或与 U-Boot `bootcmd` 保持一致）；
   - 解压 Ubuntu 26.04 LTS ARM64 base/desktop rootfs 到该分区，并配置 `/etc/fstab`、用户账号、SSH 及网络；
   - 接着按根 [`README.md`](../README.md) 第三节解压 `modules-6.12.0.tar.gz`、`dbr-w10-all-extra-modules-6.12.0-v1.0.3.tar.gz`、`dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz` 并合并 `rootfs-overlay/`。
   - **硬件批次提示**：当前预编译 FIT / `dts/fcam-memfix.dts` 针对 **`190` 面板（`huawei,dbr-w00-190`）+ `ILITEK_TDDI` 触控** 批次；如果你的机器是 **`110` 面板** 或 **Novatek 联咏触控** 批次，需参照上游 `dbr-w00-drivers` 切换面板/触控节点后再重编 DTS 与 FIT。

---

## 八、紧急回滚：恢复原厂 HarmonyOS 4.2

只要未破坏 `GPT` 和 `xbl`（本方案也从未改动 `boot` 分区），随时可通过 9008 恢复原厂鸿蒙引导：

```bash
./scripts/99_edl_restore_harmonyos.sh backups/<你的备份目录>
```

脚本会自动校验 `dbyprog_emmc_firehose` 与原厂备份 SHA-256，并在输入大写 `YES` 后写回 `abl`（LUN4）、`recovery`（LUN0）、`recovery_vbmeta`（LUN0）以及 `misc`（LUN0，清除 `boot-recovery` 标志）。若 `userdata` 已被格式化为 Ubuntu，回滚后进原厂 Recovery 执行一次恢复出厂设置即可正常进入鸿蒙。
