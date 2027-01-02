# AGENTS.md — AI 自动化刷机与适配操作规范（DBR-W10）

本文件面向帮助用户操作华为 MatePad 11 2023 柔光版（`DBR-W10`）刷入主线 Linux 6.12 + Ubuntu 26.04 的 AI 助手（Antigravity / Claude Code / Codex / Cursor 等）。执行任何命令前请严格遵守以下红线与步骤。

## 1. 绝对不可违反的安全红线

1. **未完成 9008 全量备份并校验 `SHA256SUMS.txt` 前，严禁向平板写入任何分区！**
   - 必须先运行 `./scripts/01_edl_probe_and_backup.sh probe`（只读探测），通过后再运行 `./scripts/01_edl_probe_and_backup.sh backup`（全量备份并自动校验 `SHA256SUMS.txt`），至少确保原厂 `abl`、`boot`、`dtbo`、`recovery`、`recovery_vbmeta`、`misc`、`oeminfo`、`persist`、`modem` 已安全落盘并通过 SHA-256 校验。
2. **严禁覆盖 `boot` 分区刷入 Linux 内核！**
   - 实机已核实唯一事实：`recovery`（`sda19`）存放封装后的 U-Boot，`misc`（`sda4`）置 `boot-recovery`，`boot`（`sde9`）全程保留原厂 HarmonyOS 内核未动；`boot`、`abl`、`xbl` 等底层分区严禁随意覆写；
   - Linux FIT 内核镜像（`dbr-w10-phase3c-s2idle.itb`）**只能写入 `/dev/disk/by-partlabel/reserved3`（`sda13`，上限 `25,165,824` 字节 = 24 MiB）**。
   - 写入 `reserved3`（或 `recovery`）前必须确认镜像大小在分区上限内且取得用户明确确认，写入后必须回读前 `$SIZE` 字节比对 SHA-256 完全一致再重启。
   - **硬件按键与 9008 实测手法（DBR-W10 · HarmonyOS 4.3 亲测）**：
     - **进 9008 工程模式**：插好 9008 工程线 → 鸿蒙 4.3 系统点击「重启」→ 在**灭屏一瞬间按住 9008 按钮 6–10 秒**确认**不再亮屏**后再松手（详见 [`docs/DBR-W10_刷机与备份操作手册.md`](docs/DBR-W10_刷机与备份操作手册.md)）；
     - **强制关机/重启**：长按 **`开机键 + 音量-`**；
     - **进底层 Fastboot**：**插着 USB 数据线**同时按住 **`开机键 + 音量-`**（不插数据线即使按住仍会走 U-Boot 启动流程）。
3. **禁止随意移除 `dts/fcam-memfix.dts` 中的内存保留区修改！**
   - 必须保持删除尾部重复 `/memory` 节点，并保留 `0x80600000`、`0x80894000`、`0x85e00000`、`0x8681e000` 4 处 `no-map` 保留区与 4 KB 对齐的 `0xb0400000`。否则 `0xbbb00000..0xc0000000`（69 MB XPU 固件黑洞）会被重新暴露给 `Zone DMA`，导致随机单核硬死锁。
4. **禁止在运行中的 GNOME Wayland 会话内执行 `systemctl restart systemd-logind`！**
   - 在线重启 `systemd-logind` 会导致 `gnome-shell` 永久丢失 `org.freedesktop.login1` 输入/显示代理并黑屏失联；修改 `logind.conf.d` 后留待下次正常重启自动生效即可。
5. **不要使用 root 直接运行 GStreamer / libcamera 测试摄像头**
   - root 会优先打开 32 MB CMA 池 `/dev/dma_heap/reserved` 导致内存分配失败；请切换到已加入 `video` 组的普通桌面用户进行测试。
6. **保护用户隐私**：测试摄像头如生成临时图片，核验后请立即删除；严禁在代码或配置中硬编码用户设备的蓝牙 MAC / Wi-Fi 密码 / 个人路径。
7. **严禁读取或 `hexdump` `/sys/bus/nvmem/devices/qfprom0/nvmem`！**
   - 在 SM8250 上从偏移 `0x0` 顺序读取 `qfprom0/nvmem` 会触碰 TrustZone XPU 保护的安全熔丝内存区域，**立即触发 SoC 硬件硬重启**！查询芯片型号请只读 `/sys/devices/soc0/{soc_id,revision,machine}`。
8. **严禁未经「只读长时遥测 + 单测 + ABI 校验」直接修改 PM8150B 充电/旁路驱动或盲写 PMIC 寄存器！**
   - 任何涉及 `dby-chg` / PM8150B 供电路径的改动、参数调整或跨批次移植，**必须先阅读并严格执行 [`docs/DBR-W10_PM8150B旁路充电验证与开发记录.md`](docs/DBR-W10_PM8150B旁路充电验证与开发记录.md) 中的六阶段验证路径**（详见下文第 3 节），严禁跳步！
9. **阶段 3 `s2idle` 内核与模块安全红线**：
   - 严禁加载已被 `99-dbr-stability.conf` 拉黑的生产 TZ 敏感模块（`qcrypto`、`icc_bwmon`、`qcom_rng`、`gpi`、`qcom_wdt`、`coresight*`、`stm_core`、`lmh`）；
   - 严禁在线执行 `modprobe -r fastrpc` 热卸载 `fastrpc.ko`（`qcom_glink` 重载会触发 `-EEXIST` 崩溃），替换模块后必须重启生效；
   - 手动触发底层 `echo freeze > /sys/power/state` 测试前，必须先停 `dbr-pen-charger.service` 并拉低 `gpiochip3 50=0 92=0`；日常走 `systemctl suspend` 或电源键 `s2idle` 已由 `PrepareForSleep` 延迟休眠锁与 `system-sleep` 钩子自动保护。
10. **刷写内核 / 安装驱动 / 测试休眠前，必须提醒用户先取下磁吸位上的华为 M-Pencil！**
   - 实机开发曾出现带笔刷写/切换驱动与 `s2idle` 深睡测试后，M-Pencil 笔端失灵（光标/触控笔迹无法恢复）的硬件踩坑；AI 助手在指导用户刷写 `reserved3` FIT、安装/替换内核模块（特别是 `s2idle`、`fastrpc`、`dbr_pen_probe`、`dbr-pen-charger` / `CPS8601` 磁吸充电相关驱动）、或执行挂起/强重启测试前，**必须先明确提醒用户把 M-Pencil 从平板磁吸充电位拿下来放一边**，待重启稳定后再放回！

## 2. 一键复用部署流程（对齐 `v1.1.2` 全量整合版）

在用户已按 `tools/README.md` 装好 `bkerler/edl` 与 `platform-tools`、自行获取适配的 Firehose/解锁 ABL 并完成 `01_edl_probe_and_backup.sh backup` 的前提下：

1. **下载本仓库 GitHub Release `v1.1.2`（阶段 3c 真 `s2idle` + 相机原生 CDAF/变焦 + M-Pencil HPP3 自动纠频 + GJS OSK GNOME 50 稳定性全量整合版）产物并校验**：
   - `dbr-w10-phase3c-s2idle.itb`（主线 6.12.0 阶段 3c FIT 镜像，面向 `190` 面板 + `ILITEK_TDDI` 触控，含 OTG + 前摄 HI846 + 内存黑洞修复 + GPU 587 MHz + 阶段 2d 真 DPMS + 阶段 3c 真 `s2idle` / `bi_tcxo=0` 全套补丁）
   - `u-boot.bin`（原版无美化 U-Boot v2026.10，已修正设备型号为 `Huawei MatePad 11 (DBR-W10)`，`noabort` 防误触）
   - `modules-6.12.0.tar.gz`（基础 6.12.0 内核模块，顶层为 `6.12.0/`）
   - `dbr-w10-all-extra-modules-6.12.0-v1.1.0.tar.gz`（去重整合的全部 **17 个**自定义/修复 `.ko`：`dbr_pen_probe.ko` v5、`fp5510.ko`、`hi846.ko`、`s5k3l6.ko`、`v4l2loopback.ko`、`snd-soc-dbr-tfa9874.ko`、`es7243e.ko`、`qcom-camss.ko`、`i2c-qcom-cci.ko`、`dby-chg.ko`、`fastrpc.ko` [TASK_FREEZABLE SLPI 零崩溃]、`camcc-sm8250.ko` 与 5 个 LPASS/ADSP 休眠模块）
   - `dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz`（Ubuntu 26.04 `libcamera 0.7.0-1ubuntu2` 已签名 SoftISP 补丁库：含偏色修复 + 原生后置 CDAF 自动对焦 + 全局 `1x–4x` 实时数字变焦 + 双摄 5 色温 `hi846.yaml` / `s5k3l6.yaml`）
   - `dbr-w10-hexagonrpcd-slpi-arm64.tar.gz`（开源补丁版 `dbr-hexagonrpcd` + `libhexagonrpc.so.0.5`，不含闭源 `persist` 校准）
   - 先运行 `sha256sum -c SHA256SUMS-v1.1.2.txt` 全部校验通过。

2. **底层引导与系统安装**：
   - 按 `docs/DBR-W10_刷机与备份操作手册.md` 通过 9008 刷入解锁 ABL → 用本机原厂 `recovery.img` 封装 `u-boot.bin` 后通过 Fastboot 刷入 `recovery` 与 `recovery_vbmeta` → 将 `dbr-w10-phase3c-s2idle.itb` 刷入 `reserved3` → 在 `userdata` 部署 Ubuntu 26.04 ARM64 rootfs。

3. **平板端一键全自动部署（推荐）**：
   - 将上述 Release `v1.1.2` 产物放入仓库目录 `./release-v1.1.2/`，以**普通桌面用户**在平板执行：
   ```bash
   ./scripts/install-all-on-tablet.sh --release-dir ./release-v1.1.2 --dry-run
   ./scripts/install-all-on-tablet.sh --release-dir ./release-v1.1.2
   ```
   - 该脚本会自动完成依赖安装、`video/input/plugdev` 加组、**备份原版 `dby-chg.ko` 至 `backup-orig/`**、解压 17 个修复模块、安装 SoftISP / `dbr-hexagonrpcd`、编译 `libdbr-no-dpms.so` 与 `libdbr-stylus-cursor.so`、合并 `rootfs-overlay/`、启用阶段 3c `s2idle` 两段式休眠（拔电锁屏 10 分钟深睡、充电不断网）与扩展服务（且绝不在线重启 `systemd-logind`）。如需暂保留原版充电模块，可传 `--skip-bypass`；若需手动分步部署，见下方命令：

4. **手动分步参考（与一键脚本等价）**：
   ```bash
   sudo apt update
   sudo apt install -y build-essential gettext iw i2c-tools v4l-utils \
     python3-dbus python3-gi gir1.2-gtk-4.0 gir1.2-adw-1 \
     gir1.2-dbusmenu-glib-0.4 gir1.2-gstreamer-1.0 \
     gstreamer1.0-pipewire gstreamer1.0-plugins-good
   sudo usermod -aG video,input,plugdev "$USER"

   # 注意解压目标路径：基础包到 /usr/lib/modules/，先备份原版 dby-chg.ko，再解压 v1.1.0 整合修复包到 /usr/lib/modules/6.12.0/
   sudo tar -xzf modules-6.12.0.tar.gz -C /usr/lib/modules/
   sudo install -d /usr/lib/modules/6.12.0/backup-orig
   sudo cp -a /usr/lib/modules/6.12.0/kernel/drivers/power/supply/dby-chg.ko /usr/lib/modules/6.12.0/backup-orig/dby-chg.ko
   sudo tar -xzf dbr-w10-all-extra-modules-6.12.0-v1.1.0.tar.gz -C /usr/lib/modules/6.12.0/
   sudo depmod -a 6.12.0

   # 仅针对 Ubuntu 26.04 libcamera 0.7.0-1ubuntu2；其他版本请用 drivers/camera-fixes/libcamera-patch/ 源码编译
   sudo tar -xzf dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz -C /
   # 开源补丁版 dbr-hexagonrpcd（用户另从本机 persist 只读提取校准文件至 /var/lib/dbr-sensors）
   sudo tar -xzf dbr-w10-hexagonrpcd-slpi-arm64.tar.gz -C / && sudo ldconfig

   # 编译安装防双 DSI DPMS 错相拦截库 libdbr-no-dpms.so & 隐藏 Mutter 50 手写笔残留箭头拦截库 libdbr-stylus-cursor.so
   make -C drivers/no-dpms && sudo make -C drivers/no-dpms install
   make -C drivers/stylus-cursor && sudo make -C drivers/stylus-cursor install

   # 合并 rootfs-overlay/etc 与 rootfs-overlay/usr 到根目录，确保可执行权限
   sudo cp -a rootfs-overlay/etc/. /etc/
   sudo cp -a rootfs-overlay/usr/. /usr/
   sudo rm -f /etc/systemd/sleep.conf.d/99-dbr-disable-suspend.conf
   sudo chmod 755 /usr/local/bin/dbr-* /usr/local/bin/bt-pair-accessory.sh /usr/local/bin/pen-link-keepalive.py /usr/local/sbin/dbr-usb-ncm.sh /usr/local/sbin/dbr-screenoff-powersave /usr/lib/systemd/system-sleep/dbr-*

   # 安装自研 GNOME 扩展（平板交互/通知/笔光标 + 顶栏硬件监控）并统一顶栏间距
   mkdir -p ~/.local/share/gnome-shell/extensions
   cp -a rootfs-overlay/gnome-extensions/osk-button@dbr-w10 ~/.local/share/gnome-shell/extensions/
   cp -a rootfs-overlay/gnome-extensions/dbr-sysmon@dbr-w10 ~/.local/share/gnome-shell/extensions/
   gnome-extensions enable osk-button@dbr-w10 || true
   gnome-extensions enable dbr-sysmon@dbr-w10 || true
   gsettings set org.gnome.shell.extensions.appindicator compact-mode-enabled false || true

   # 若已安装 GJS OSK，运行汉化/68键布局/防连发泄漏补丁
   [ -d ~/.local/share/gnome-shell/extensions/gjsosk@vishram1123.com ] && python3 scripts/patch_gjsosk.py

   # 启用阶段 3c s2idle 挂起（保持禁用休眠到磁盘），电池自动挂起 + 充电不断网
   sudo systemctl unmask sleep.target suspend.target
   sudo systemctl mask hibernate.target hybrid-sleep.target
   gsettings set org.gnome.settings-daemon.plugins.power power-button-action 'nothing'
   gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type 'nothing'
   gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-battery-type 'suspend'

   # 刷新规则并启用系统服务与桌面用户服务
   sudo udevadm control --reload-rules && sudo udevadm trigger
   sudo update-desktop-database /usr/share/applications
   sudo systemctl daemon-reload
   sudo systemctl enable --now \
     dbr-cpu7-stability.service dbr-screenoff-powersave.service dbr-mpencil.service dbr-pen-charger.service \
     dbr-unbind-lid.service dbr-usb-ncm.service pen-link-keepalive.service
   if [ -x /usr/local/bin/dbr-hexagonrpcd ]; then
     sudo systemctl mask iio-sensor-proxy.service
     sudo systemctl enable --now \
       dbr-hexagonrpcd.service dbr-sensor-proxy.service dbr-knuckle-screenshot.service
   fi

   systemctl --user daemon-reload
   # 注：dbr-sysmon@dbr-w10 已集成「相机助手」前/后摄切换与四档对焦，默认无需重复启用 dbr-camera-tray.service
   systemctl --user enable --now \
     dbr-vcam-relay.service dbr-powerkey-lock.service

   # 可选：部署 PM8150B 硬件旁路直供与充电上限驱动（先备份原 dby-chg.ko 至 backup-orig/，支持 rollback_bypass.sh 一键回滚）
   # 仅需单模块编译 drivers/bypass-chg/dby-chg.ko，严禁动 reserved3 分区；部署后执行：
   # ./drivers/bypass-chg/install_bypass.sh
   ```

5. **验收检查清单**：
   - `cat /proc/device-tree/model` 显示 `HUAWEI MatePad 11 (2023) DBR-W10`；
   - `depmod -nv 6.12.0 2>&1 | grep -i duplicate` 无重复模块警告，`modinfo -n hi846 s5k3l6 fp5510 dbr_pen_probe v4l2loopback snd-soc-dbr-tfa9874 es7243e qcom-camss i2c-qcom-cci dby-chg fastrpc camcc-sm8250 pinctrl-lpass-lpi pinctrl-sm8250-lpass-lpi snd-soc-lpass-tx-macro snd-soc-lpass-va-macro q6afe` 全部 17 个模块均指向单一正确路径；
   - `iw dev wlp1s0 get power_save` 亮屏时显示 `Power save: off`（息屏由 `dbr-screenoff-powersave.service` 自动切换为 `on`）；
   - `systemctl is-active dbr-cpu7-stability.service dbr-screenoff-powersave.service` 均为 `active`，且 `cat /sys/devices/system/cpu/cpu0/cpuidle/state1/disable` 为 `0`（已释放 `rail-power-collapse` 与 UFS 省电，详见 [`docs/DBR-W10_待机功耗优化与深度睡眠研究记录.md`](docs/DBR-W10_待机功耗优化与深度睡眠研究记录.md)）；
   - `dmesg | grep -E 'HI846|dbr_pen_probe|tfa9874'` 确认前摄、触控/手写笔与功放全部加载正常；
   - `v4l2-ctl --list-devices` 可见 `MatePad Front Camera (/dev/video20)` 与 `MatePad Rear Camera (/dev/video21)`；
   - `systemctl --user is-active dbr-vcam-relay.service dbr-powerkey-lock.service` 均为 `active`，`dbr-powerkey-lock --status` 显示 `mode=s2idle` / `can_suspend=yes` / `s2idle_delay_sec=600` / `s2idle_on_ac=False`，`cat /sys/devices/platform/soc@0/1d84000.ufshc/spm_lvl` 为 `5`，且 `grep libdbr-no-dpms.so /proc/$(pgrep -x gsd-power)/maps` 与 `grep libdbr-stylus-cursor.so /proc/$(pgrep -x gnome-shell)/maps` 均有命中；
   - 若部署了旁路充电模块：`cat /sys/module/dby_chg/parameters/bypass_status` 显示 `ready=1` 且 `stopped=0x0`，`/sys/module/dby_chg/parameters/{bypass_enable,charge_limit_pct}` 权限为 `root:plugdev 0664`，且 `/lib/modules/6.12.0/backup-orig/dby-chg.ko` 备份完整；
   - `gnome-extensions info dbr-sysmon@dbr-w10` 与 `gnome-extensions info osk-button@dbr-w10` 均为 `ACTIVE` 且 `journalctl -b -t gnome-shell` 无扩展错误；若启用了 SLPI 传感器，`systemctl is-active dbr-hexagonrpcd.service dbr-sensor-proxy.service dbr-knuckle-screenshot.service` 均为 `active`。

## 3. PMIC / 旁路充电修改强制验证路径（AI 助手严禁跳步）

当用户要求修改、调试或向新批次/新内核移植 **PM8150B 硬件旁路供电 / 充电上限（`drivers/bypass-chg/`）** 时，**禁止直接改驱动编译加载**，必须逐阶段满足门禁后再推进（完整数据与细节见 [`docs/DBR-W10_PM8150B旁路充电验证与开发记录.md`](docs/DBR-W10_PM8150B旁路充电验证与开发记录.md)）：

1. **阶段 1（只读基线盘点）**：只读核对 `dby-chg.ko` SHA-256、`/sys/class/power_supply/`、真实背光路径 `rt4539-backlight` 以及近几次启动的 `journalctl -k` `dby-chg` 寄存器日志（含拔线边缘 `chg_temp_mc = 377500` 满量程跳变特征）。
2. **阶段 2（只读全周期遥测门禁）**：在未改动驱动上以 5 秒粒度采样并**落盘到持久化目录 `~/.cache/...`（禁止只放 `/tmp` 防重启丢失）**，实测覆盖「正常充电 → CV 尾流 → 自动 `0x1042=0x00` → 高负载旁路稳态」，**5 项门禁缺一不可**：
   - `0x1042=0x00` 时 `0x1370`/`0x1344`/`0x1342`/`0x1366` 与 PD 9V 合约全部保持激活；
   - 高负载下 `dby-fg/current_now` 在约 2 秒内回落并稳态维持在近似 `0 mA`（实测均值 `-2.40 mA`），不倒抽电池；
   - 看门狗 `0x1643=0x01` 每 30 秒持续喂狗（`pets` 递增、`write_errors=0`）；
   - PM8150B 芯片温度显著下降且无过温/写错；
   - 已核实离线/拔线边缘特征并在状态机中严格以 `online` 门控。
3. **阶段 3（纯状态机单测先行）**：策略变更留在 `dby-chg-core.h`；`CHG_USER_BYPASS` **绝不加入 `dby_chg_decide()` 喂狗掩码**；保证过温/过压/低电（`≤20% / <3.70V` 退出、`≥25% && ≥3.80V` 恢复）优先于旁路、限充带 `5%` 迟滞、保留 `30s` 冷却与 `12 次/小时` 预算；**必须先通过 `make -C drivers/bypass-chg test`（9/9 全绿，`-Werror`）**。
4. **阶段 4（单模块 ABI / 符号体检）**：仅编译单个 `dby-chg.ko`（**严禁动 `reserved3`**），确认 0 警告、`vermagic` 与当前运行内核逐字节一致，且 `nm -u` 新增符号均存在于 `/proc/kallsyms`。
5. **阶段 5（备份热替换 + 分阶段验收）**：必须先备份原版 `dby-chg.ko` 到 `/lib/modules/6.12.0/backup-orig/` 并确保 `rollback_bypass.sh` 就绪后再热重载；逐项验收 `bypass_status`、`plugdev 0664` 非 root 写入、非法值 `-EINVAL` 拒绝、真实 `0x1042: 01→00→01` 翻转、30s 冷却自动恢复及稳态低电流。
6. **阶段 6（UI 真实硬件态闭环）**：桌面端必须按真实硬件态 `online==1 && enable_reg==00` 高亮（覆盖 `manual`/`limit`/`full`，避免仅看 `bypass_enable==1` 造成误判），并验证未换新版驱动时的优雅降级与实机截图。
