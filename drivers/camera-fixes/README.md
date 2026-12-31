# DBR-W10 完整摄像头栈修复说明（v1.1.1）

本目录包含华为 MatePad 11 (2023) 柔光版（`DBR-W10` / `SM8250`）在主线 Linux `6.12.0` + Ubuntu `26.04.1 LTS`（`libcamera 0.7.0`）上打通前后双摄日常可用体验的三层修复源码与补丁：

## 1. 内核驱动补丁（`kernel-patches/`）

| 补丁文件 | 目标模块 | 修复问题 |
| :--- | :--- | :--- |
| `i2c-qcom-cci-runtime-pm-reset.patch` | `i2c-qcom-cci.ko` | SM8250 下 CCI 经 runtime PM 断电恢复后队列 FSM 卡死导致前后切换报 `-110 (ETIMEDOUT)` 黑屏；在 `cci_resume()` 补做完整 `cci_reset()`，并将超时放宽至 `250ms` + 1 次重试 |
| `camss-video-stream-unwind.patch` | `qcom-camss.ko` | `s_stream(1)` 中途报错时泄漏已启动 subdev 计数/供电，以及 `s_stream(0)` 遇到单个 subdev 报错提前 `return` 导致 CAMSS 永久卡死直至重启的问题 |
| `camss-video-runtime-pm-prepare-streaming.patch` | `qcom-camss.ko` | 反向移植主线上游修复：将 `v4l2_pipeline_pm_get()` / `v4l2_pipeline_pm_put()` 从 `video_open()` / `video_release()` 迁至 `vb2_ops.prepare_streaming()` / `unprepare_streaming()`；解决 PipeWire/WirePlumber 常驻打开 `/dev/video0` 时 `ac6a000.camss`（`titan_top_gdsc`、`ife_0_gdsc`、`vreg_l5a_0p88`、`vreg_l9a_1p2` 与 4 条 MNOC 总线）24 小时不休眠的问题，实现闲置 `100.0% suspended`、开流即醒、停流秒睡（**注**：SM8250 下 `qcom-camss` 因 `csiphy0` 设备树 `LEVEL_HIGH` 与驱动 `IRQF_TRIGGER_RISING` 存在二次探测冲突，替换 `.ko` 后需**重启生效**，勿用 `modprobe -r` 热卸载） |
| `s5k3l6-rotation-param.patch` | `s5k3l6.ko` | 新增 `rotation` 模块参数（默认 `180`），配合 `drivers/front-cam/hi846.c` 的 `rotation` 参数（默认 `0`）和 `/etc/modprobe.d/99-dbr-camera-rotation.conf` 解决横屏预览方向与后置上下倒置，无需重刷 DTB |

> 预编译的摄像头相关 `.ko` 模块（含 `v4l2loopback.ko`、`fp5510.ko`、`i2c-qcom-cci.ko`、`qcom-camss.ko`、`camcc-sm8250.ko`）均已整合打包在 Release `v1.1.0` 的 `dbr-w10-all-extra-modules-6.12.0-v1.1.0.tar.gz` 中。

## 2. `libcamera 0.7.0` SoftISP 偏色修复、原生 CDAF 自动对焦与全局数字变焦补丁（`libcamera-patch/`）

配合从原厂 HarmonyOS 调优参数提取的 5 色温 CCM（`rootfs-overlay/usr/share/libcamera/ipa/simple/{hi846,s5k3l6}.yaml`，其中 `s5k3l6.yaml` 已启用 `- Af:`），两份独立可叠加补丁共同完善 `libcamera 0.7.0-1ubuntu2` CPU SoftISP：

### 2.1 `fix-softisp-blc-and-init.patch`（偏色与首帧崩溃修复）
1. **暗部偏紫**：在 `DebayerCpu::updateLookupTables()` 中先扣除各通道 `blackLevel`，再执行白平衡增益与 CCM 矩阵变换。
2. **强光/窗户高光偏粉红**：在乘以纯色度 CCM 矩阵前，先将白平衡后的 `(rWb, gWb, bWb)` 钳位到 `255`，保证过曝阳光/天空保持中性纯白。
3. **逆光场景墙面/肤色偏绿**：在 `SwStatsCpu` 与 `Awb::process()` 中过滤已饱和像素（`>= 240 * div`）并单独统计 `awbPixelCount`，避免强光窗口拉偏自动白平衡。
4. **首帧 `SIGABRT` 闪退**：在 `SoftwareIsp` 构造函数中初始化 `debayerParams_` 默认值，消除未初始化参数触发 LUT 越界的问题。

### 2.2 `add-softisp-cdaf-and-zoom.patch`（原生 CDAF 自动对焦 + 全局 `1.0x–4.0x` 数字变焦）
直接叠加在 `fix-softisp-blc-and-init.patch` 之上，保持 `libcamera` 公共 ABI 不变（无需重编 PipeWire 或 GNOME Camera）：
1. **每帧中心 ROI 清晰度统计（`SwStatsCpu`）**：在不干扰原有 4 帧周期 AGC/AWB 统计的前提下，每帧在中心 44% 窗口内按 8 行步进计算多尺度 Brenner 梯度平方和与均值亮度（CPU 耗时 `< 0.1 ms`）。
2. **`CameraLens`（`fp5510`）全链路打通与 CDAF 算法（`src/ipa/simple/algorithms/af.cpp`）**：在 `soft.mojom` / `SoftwareIsp` / `SimplePipeline` 透传 `sensor_->focusLens()` 并在后置 `S5K3L6` 自动激活；支持标准 `libcamera::controls`（`AfMode` / `AfTrigger` / `LensPosition`）与运行态 IPC（`$XDG_RUNTIME_DIR/dbr-cam-af-ctrl`），采用双向粗扫 + 细扫抛物线插值合焦、AGC 启动等待、暗场防乱抽风保护与场景突变重触发；前置 `HI846` 无对焦马达时自动跳过。
3. **全局无重启实时数字变焦（`DebayerCpu`）**：读取 `$XDG_RUNTIME_DIR/dbr-cam-zoom`（`1.00–4.00`），在 `1.0x` 时零开销直通，`>1.0x` 时以定点双线性插值实时裁剪放大，**GNOME 系统相机（`snapshot`）、浏览器与视频会议全部原生生效**，并每 250 ms 发布 `$XDG_RUNTIME_DIR/dbr-cam-isp-status.json` 心跳与前端界面协同。

> 针对 Ubuntu 26.04 `libcamera 0.7.0-1ubuntu2` 已完整合入上述两份补丁并重新签名校验的预编译包（`libcamera.so.0.7.0` + `ipa_soft_simple.so` + `.sign` + `hi846.yaml` / `s5k3l6.yaml`）已打包在 **Release `v1.1.1`** 的 `dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz`（SHA-256: `47db913b1b36b183667944a5b8cd60ffe2338dd655db95aa433e9b94333b5e83`）中；如需自编，按 `fix-softisp-blc-and-init.patch` → `add-softisp-cdaf-and-zoom.patch` 顺序打补丁后使用 `meson`/`ninja` 编译并配合 `ipa_verify` 校验签名即可。

## 3. 微信 / QQ / 飞书 / 腾讯会议通用虚拟摄像头与「相机助手」v2.0

Linux 版微信 / QQ / 飞书 / 腾讯会议只枚举标准单平面 `V4L2_CAP_VIDEO_CAPTURE`（`YUYV`）摄像头节点，而高通 `qcom-camss` 暴露的是多平面裸 RAW 节点。本方案采用 **按需零空闲占用接力架构**：

- **`v4l2loopback`（0.15.3）**：创建 `/dev/video20`（`MatePad Front Camera`，默认首个采集节点 = 默认前置）和 `/dev/video21`（`MatePad Rear Camera`），并通过 WirePlumber 规则 `99-dbr-ignore-v4l2loopback.conf` 对系统自带 GNOME 相机隐藏，避免重复摄像头。
- **`dbr-vcam-relay` v2.0**（用户服务 `dbr-vcam-relay.service`）：监听 `V4L2_EVENT_PRI_CLIENT_USAGE`，无软件推流时 **0% CPU / 0 相机功耗**；有软件开启视频时按需拉起 PipeWire（后置采集 `1920×1080`、前置采集 `1600×900`，经 `videoflip` + `videocrop` + `videoscale` 下采样至 `1280×720 YUYV @ 30fps`，`1.5x` 变焦接近无损），自动检测 `dbr-cam-isp-status.json` 与原生 SoftISP 协同（零双重变焦/零抢马达），并在系统更新覆盖 `libcamera` 时自动切回内置 `videocrop` 变焦与 Y 通道 CDAF 兜底。
- **`dbr-camera-panel` v2.0**（「相机助手」GTK4/Libadwaita 浮窗）与顶栏 **`dbr-sysmon@dbr-w10`**：提供全局 `1x / 1.5x / 2x / 3x / 4x` 实时变焦与连续滑块、后置 `fp5510` **连续自动对焦（CAF）/ 一键立即对焦**、四档预设（远景 120 / 常规 260 / 近景 460 / 微距 720）与 `0..1023` 手动滑块，以及通话中前↔后镜头实时热切换（原独立托盘 `dbr-camera-tray` 作为可选组件保留）。
