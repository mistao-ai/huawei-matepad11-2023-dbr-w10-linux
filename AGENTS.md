# AGENTS.md — AI 自动化刷机与适配操作规范（DBR-W10）

本文件面向帮助用户操作华为 MatePad 11 2023 柔光版（`DBR-W10`）刷入主线 Linux 6.12 + Ubuntu 26.04 的 AI 助手（Antigravity / Claude Code / Codex / Cursor 等）。执行任何命令前请严格遵守以下红线与步骤。

## 1. 绝对不可违反的安全红线

1. **未完成 9008 全量备份并校验 `SHA256SUMS.txt` 前，严禁向平板写入任何分区！**
   - 必须先用 `scripts/01_edl_probe_and_backup.sh backup` 备份全部 GPT 与 LUN 分区，至少确保原厂 `abl`、`boot`、`dtbo`、`recovery`、`recovery_vbmeta`、`oeminfo`、`persist`、`modem` 已安全落盘并通过 SHA256 校验。
2. **严禁覆盖 `boot` 分区刷入 Linux 内核！**
   - 本方案中 `recovery` 分区存放封装后的 U-Boot（`misc` 置 `boot-recovery`），`boot`、`abl`、`xbl` 等底层分区严禁随意覆写；
   - Linux FIT 内核镜像（`dbr-w10-fcam-memfix.itb`）**只能写入 `/dev/disk/by-partlabel/reserved3`（`sda13`，上限 `25,165,824` 字节 = 24 MiB）**。
   - 写入 `reserved3`（或 `recovery`）前必须确认镜像大小在分区上限内且取得用户明确确认，写入后必须回读前 `$SIZE` 字节比对 SHA256 完全一致再重启。
   - **硬件按键提醒（DBR-W10 实测）**：强制关机/重启为 **`开机键 + 音量-`**；**插着 USB 数据线**同时按住 **`开机键 + 音量-`** 才会进入底层 Fastboot 刷机模式，不插数据线即使按住仍会走 U-Boot 启动流程。
3. **禁止随意移除 `dts/fcam-memfix.dts` 中的内存保留区修改！**
   - 必须保持删除尾部重复 `/memory` 节点，并保留 `0x80600000`、`0x80894000`、`0x85e00000`、`0x8681e000` 4 处 `no-map` 保留区与 4 KB 对齐的 `0xb0400000`。否则 `0xbbb00000..0xc0000000`（69 MB XPU 固件黑洞）会被重新暴露给 `Zone DMA`，导致随机单核硬死锁。
4. **不要使用 root 直接运行 GStreamer / libcamera 测试摄像头**
   - root 会优先打开 32 MB CMA 池 `/dev/dma_heap/reserved` 导致内存分配失败；请切换到普通桌面用户（已加入 `video` 组，使用 `99-dbr-dma-heap.rules` 放开的 `/dev/dma_heap/system`）进行测试。
5. **保护用户隐私**：测试摄像头如生成临时图片，核验后请立即删除。

## 2. 一键复用部署流程（跳过历史排坑）

在用户已准备 9008 工程线、自行获取适配的 Firehose/解锁 ABL 并完成 9008 备份的前提下：

1. **下载本仓库 GitHub Releases 产物**：
   - `dbr-w10-fcam-memfix.itb`（主线 6.12.0 最终稳定版 FIT 镜像，已含 OTG + 前摄 HI846 + 内存黑洞修复 + GPU 587 MHz 封顶）
   - `u-boot.bin`（原版无美化 U-Boot v2026.10，已修正设备型号为 `Huawei MatePad 11 (DBR-W10)`，`noabort` 防误触）
   - `modules-6.12.0.tar.gz`
   - `dbr-w10-extra-modules-6.12.0.tar.gz`（基础额外 `.ko`：`dbr_pen_probe.ko` v4 死锁修复版、`fp5510.ko`、`snd-soc-dbr-tfa9874.ko` 等）
   - `dbr-w10-camera-modules-6.12.0.tar.gz`（v1.0.2 相机修复 `.ko`：`hi846.ko`、`s5k3l6.ko`、`v4l2loopback.ko`、`qcom-camss.ko`、`i2c-qcom-cci.ko`）
   - `dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz`（v1.0.2 已签名 `libcamera.so.0.7.0` + `ipa_soft_simple.so` + 双摄 5 色温 `hi846.yaml` / `s5k3l6.yaml`）
   - 先用 `SHA256SUMS.txt` 全部校验通过。
2. **底层引导与系统安装**：
   - 按 `docs/DBR-W10_刷机与备份操作手册.md` 通过 9008 刷入解锁 ABL → 用本机原厂 `recovery.img` 封装 `u-boot.bin` 后通过 Fastboot 刷入 `recovery` 与 `recovery_vbmeta` → 将 `dbr-w10-fcam-memfix.itb` 刷入 `reserved3` → 在 `userdata` 部署 Ubuntu 26.04 ARM64 rootfs。
3. **部署内核模块与硬件适配覆盖层**：
   - 解压 `modules-6.12.0.tar.gz` 到平板 `/usr/lib/modules/6.12.0/`；
   - 解压 `dbr-w10-extra-modules-6.12.0.tar.gz` 到 `/usr/lib/modules/6.12.0/extra/`，解压 `dbr-w10-camera-modules-6.12.0.tar.gz` 到 `/usr/lib/modules/6.12.0/`，执行 `depmod -a 6.12.0`；
   - 解压 `dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz` 到平板根目录 `/`（仅针对 Ubuntu 26.04 `libcamera 0.7.0-1ubuntu2`；其他版本请用 `drivers/camera-fixes/libcamera-patch/fix-softisp-blc-and-init.patch` 源码编译）；
   - 将 `rootfs-overlay/etc/` 与 `rootfs-overlay/usr/` 合并到平板根目录，确保 `/usr/local/bin/*` 有执行权限；
   - 将 `rootfs-overlay/gnome-extensions/osk-button@dbr-w10` 复制到桌面用户的 `~/.local/share/gnome-shell/extensions/` 并启用；
   - 刷新 udev、系统服务与桌面用户相机服务：
     ```bash
     sudo udevadm control --reload-rules && sudo udevadm trigger
     sudo systemctl daemon-reload
     sudo systemctl enable --now dbr-cpu7-stability.service dbr-mpencil.service dbr-pen-charger.service
     # 桌面用户下：
     systemctl --user daemon-reload
     systemctl --user enable --now dbr-vcam-relay.service dbr-camera-tray.service
     ```
4. **验收检查清单**：
   - `cat /proc/device-tree/model` 显示 `HUAWEI MatePad 11 (2023) DBR-W10`；
   - `iw dev wlp1s0 get power_save` 显示 `Power save: off`；
   - `dmesg | grep -E 'HI846|dbr_pen_probe|tfa9874'` 确认前摄、触控/手写笔与功放全部加载正常；
   - `v4l2-ctl --list-devices` 可见 `MatePad Front Camera (/dev/video20)` 与 `MatePad Rear Camera (/dev/video21)`，且 `systemctl --user is-active dbr-vcam-relay.service dbr-camera-tray.service` 均为 `active`；
   - 提醒用户在 GNOME 电源设置中关闭自动休眠（Suspend），仅保留熄屏锁屏。
