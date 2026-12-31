# DBR-W10 完整摄像头栈修复说明（v1.1.0）

本目录包含华为 MatePad 11 (2023) 柔光版（`DBR-W10` / `SM8250`）在主线 Linux `6.12.0` + Ubuntu `26.04.1 LTS`（`libcamera 0.7.0`）上打通前后双摄日常可用体验的三层修复源码与补丁：

## 1. 内核驱动补丁（`kernel-patches/`）

| 补丁文件 | 目标模块 | 修复问题 |
| :--- | :--- | :--- |
| `i2c-qcom-cci-runtime-pm-reset.patch` | `i2c-qcom-cci.ko` | SM8250 下 CCI 经 runtime PM 断电恢复后队列 FSM 卡死导致前后切换报 `-110 (ETIMEDOUT)` 黑屏；在 `cci_resume()` 补做完整 `cci_reset()`，并将超时放宽至 `250ms` + 1 次重试 |
| `camss-video-stream-unwind.patch` | `qcom-camss.ko` | `s_stream(1)` 中途报错时泄漏已启动 subdev 计数/供电，以及 `s_stream(0)` 遇到单个 subdev 报错提前 `return` 导致 CAMSS 永久卡死直至重启的问题 |
| `camss-video-runtime-pm-prepare-streaming.patch` | `qcom-camss.ko` | 反向移植主线上游修复：将 `v4l2_pipeline_pm_get()` / `v4l2_pipeline_pm_put()` 从 `video_open()` / `video_release()` 迁至 `vb2_ops.prepare_streaming()` / `unprepare_streaming()`；解决 PipeWire/WirePlumber 常驻打开 `/dev/video0` 时 `ac6a000.camss`（`titan_top_gdsc`、`ife_0_gdsc`、`vreg_l5a_0p88`、`vreg_l9a_1p2` 与 4 条 MNOC 总线）24 小时不休眠的问题，实现闲置 `100.0% suspended`、开流即醒、停流秒睡（**注**：SM8250 下 `qcom-camss` 因 `csiphy0` 设备树 `LEVEL_HIGH` 与驱动 `IRQF_TRIGGER_RISING` 存在二次探测冲突，替换 `.ko` 后需**重启生效**，勿用 `modprobe -r` 热卸载） |
| `s5k3l6-rotation-param.patch` | `s5k3l6.ko` | 新增 `rotation` 模块参数（默认 `180`），配合 `drivers/front-cam/hi846.c` 的 `rotation` 参数（默认 `0`）和 `/etc/modprobe.d/99-dbr-camera-rotation.conf` 解决横屏预览方向与后置上下倒置，无需重刷 DTB |

> 预编译的摄像头相关 `.ko` 模块（含 `v4l2loopback.ko`、`fp5510.ko`、`i2c-qcom-cci.ko`、`qcom-camss.ko`、`camcc-sm8250.ko`）均已整合打包在 Release `v1.1.0` 的 `dbr-w10-all-extra-modules-6.12.0-v1.1.0.tar.gz` 中。

## 2. `libcamera 0.7.0` SoftISP 偏色与崩溃补丁（`libcamera-patch/`）

配合从原厂 HarmonyOS 调优参数提取的 5 色温 CCM（`rootfs-overlay/usr/share/libcamera/ipa/simple/{hi846,s5k3l6}.yaml`），`fix-softisp-blc-and-init.patch` 一次性修复上游 `libcamera 0.7.0-1ubuntu2` CPU SoftISP 的 4 处缺陷：

1. **暗部偏紫**：在 `DebayerCpu::updateLookupTables()` 中先扣除各通道 `blackLevel`，再执行白平衡增益与 CCM 矩阵变换。
2. **强光/窗户高光偏粉红**：在乘以纯色度 CCM 矩阵前，先将白平衡后的 `(rWb, gWb, bWb)` 钳位到 `255`，保证过曝阳光/天空保持中性纯白。
3. **逆光场景墙面/肤色偏绿**：在 `SwStatsCpu` 与 `Awb::process()` 中过滤已饱和像素（`>= 240 * div`）并单独统计 `awbPixelCount`，避免强光窗口拉偏自动白平衡。
4. **首帧 `SIGABRT` 闪退**：在 `SoftwareIsp` 构造函数中初始化 `debayerParams_` 默认值，消除未初始化参数触发 LUT 越界的问题。

> 针对 Ubuntu 26.04 `libcamera 0.7.0-1ubuntu2` 重新签名编译的 `libcamera.so.0.7.0` + `ipa_soft_simple.so` + `.sign` 已打包在 Release `v1.1.0` 的 `dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz` 中。

## 3. 微信 / QQ / 飞书 / 腾讯会议通用虚拟摄像头与「相机助手」

Linux 版微信 / QQ / 飞书 / 腾讯会议只枚举标准单平面 `V4L2_CAP_VIDEO_CAPTURE`（`YUYV`）摄像头节点，而高通 `qcom-camss` 暴露的是多平面裸 RAW 节点。本方案采用 **按需零空闲占用接力架构**：

- **`v4l2loopback`（0.15.3）**：创建 `/dev/video20`（`MatePad Front Camera`，默认首个采集节点 = 默认前置）和 `/dev/video21`（`MatePad Rear Camera`），并通过 WirePlumber 规则 `99-dbr-ignore-v4l2loopback.conf` 对系统自带 GNOME 相机隐藏，避免重复摄像头。
- **`dbr-vcam-relay`**（用户服务 `dbr-vcam-relay.service`）：监听 `V4L2_EVENT_PRI_CLIENT_USAGE`，无软件推流时 **0% CPU / 0 相机功耗**；有软件开启视频时自动按需拉起 PipeWire → `videoflip video-direction=auto`（后置自动正立）→ `1280×720 YUYV @ 30fps`，支持通话中 `SIGUSR1` 实时热切换前↔后镜头，挂断后立即清帧。
- **`dbr-camera-tray`**（用户服务 `dbr-camera-tray.service`）：常驻 GNOME 顶部状态栏（`StatusNotifierItem` + `Dbusmenu`），在微信/会议通话中可一键热切换前置/后置与四档后置对焦。
- **`dbr-camera-panel`**（「相机助手」GTK4/Libadwaita 浮窗）：提供后置 `fp5510` 音圈马达 **远景 (120) / 常规 (260) / 近景 (460) / 微距 (720)** 预设与 `0..1023` 连续触控滑块，同时集成通话镜头热切换按钮。
