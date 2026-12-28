/* SPDX-License-Identifier: MIT
 * HUAWEI MatePad 11 (2023) DBR-W10 - gsd-power DPMS-Off Blocker
 *
 * Mainline Linux 6.12 msm_dpu + dual-DSI (panel-novatek-nt36523) occasionally
 * desynchronizes DSI-0 / DSI-1 across DRM DPMS Off -> On cycles (causing a
 * shifted seam or half-black screen). Since GNOME's gsd-power automatically
 * invokes gsd_display_config_set_power_save_mode(proxy, 3) whenever the lock
 * screen activates, this minimal LD_PRELOAD shim for gsd-power turns mode != 0
 * into a clean no-op while leaving mode == 0 (unblank) and all other gsd-power
 * features intact. Hardware backlight off/on is handled directly via RT4539
 * sysfs bl_power by dbr-powerkey-lock.
 */
#define _GNU_SOURCE
#include <dlfcn.h>

typedef void (*set_power_save_mode_fn)(void *, int);

void gsd_display_config_set_power_save_mode(void *proxy, int mode)
{
    if (mode != 0)
        return;

    set_power_save_mode_fn real_fn =
        (set_power_save_mode_fn)dlsym(RTLD_NEXT, "gsd_display_config_set_power_save_mode");
    if (real_fn)
        real_fn(proxy, mode);
}
