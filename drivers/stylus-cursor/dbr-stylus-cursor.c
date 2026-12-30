#define _GNU_SOURCE
#include <dlfcn.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

/*
 * DBR-W10 GNOME 50 / Mutter 18 Stylus & Rotation Cursor Shim (v4.3)
 *
 * Defense-in-depth fix for GNOME 50 (libmutter-18 50.1) on touch+stylus tablets:
 * 1) Pre-Wayland event tap: wraps libmutter-18's clutter_event_add_filter() and
 *    forwards tablet/touch/pointer events to osk-button's 'dbr-stylus-cursor'
 *    actor via g_signal_emit_by_name("event") BEFORE MetaWaylandCompositor
 *    consumes zwp_tablet_v2 events.
 * 2) Physical-device-only mouse activation: only allows g_real_mouse_active=1
 *    when a POINTER/TOUCHPAD event originates from a real physical /dev/input/eventN
 *    device node (rejecting Mutter's Virtual core pointer and synthetic motion
 *    events emitted during 90/180/270/360-degree screen rotation).
 * 3) Sprite-level suppression: hooks MetaSpriteClass->update_cursor ([klass+176])
 *    and clutter_sprite_get_cursor() to suppress CLUTTER_SPRITE_ROLE_TABLET (1)
 *    always and CLUTTER_SPRITE_ROLE_POINTER (0) when no physical mouse is active.
 * 4) Renderer-level HW + SW seal (v4.3, recursion-free):
 *    After meta_context_start() succeeds (with an explicit reentrancy guard and
 *    never invoked from clutter_sprite_get_role), hooks BOTH:
 *    - MetaCursorRendererNativeClass->update_cursor ([native_klass+144], HW Plane 77)
 *      -> forces cursor=NULL and returns FALSE (0) whenever !g_real_mouse_active
 *         or !pointer_visible, disabling BOTH HW Plane 77 and SW stage overlay.
 *    - MetaCursorRendererClass->update_cursor ([base_klass+144] via
 *      g_type_class_peek_parent, used for secondary/tablet-tool SW cursors)
 *      -> always returns FALSE (0), permanently sealing tablet-tool SW overlay.
 */

typedef struct _ClutterSprite ClutterSprite;
typedef struct _ClutterCursor ClutterCursor;
typedef struct _ClutterBackend ClutterBackend;
typedef struct _ClutterStage ClutterStage;
typedef struct _ClutterActor ClutterActor;
typedef struct _ClutterEvent ClutterEvent;
typedef int (*ClutterEventFilterFunc)(const ClutterEvent *, ClutterActor *, void *);

enum {
    DBR_CLUTTER_SPRITE_ROLE_POINTER = 0,
    DBR_CLUTTER_SPRITE_ROLE_TABLET = 1,
    DBR_CLUTTER_SPRITE_ROLE_TOUCHPOINT = 2,
};

enum {
    DBR_CLUTTER_MOTION = 3,
    DBR_CLUTTER_BUTTON_PRESS = 6,
    DBR_CLUTTER_BUTTON_RELEASE = 7,
    DBR_CLUTTER_SCROLL = 8,
    DBR_CLUTTER_TOUCH_BEGIN = 9,
    DBR_CLUTTER_PROXIMITY_IN = 16,
    DBR_CLUTTER_PROXIMITY_OUT = 17,
};

enum {
    DBR_CLUTTER_POINTER_DEVICE = 0,
    DBR_CLUTTER_TABLET_DEVICE = 4,
    DBR_CLUTTER_TOUCHPAD_DEVICE = 5,
    DBR_CLUTTER_PEN_DEVICE = 7,
    DBR_CLUTTER_ERASER_DEVICE = 8,
};

/* Verified on Ubuntu 26.04 arm64 libmutter-18 50.1-0ubuntu2.6:
 * - meta_sprite_class_init stores meta_sprite_update_cursor at [klass + 176].
 * - meta_cursor_renderer(_native)_class_init stores update_cursor at [klass + 144].
 */
#define META_SPRITE_UPDATE_CURSOR_SLOT (176 / sizeof(void *))
#define META_CURSOR_RENDERER_UPDATE_CURSOR_SLOT (144 / sizeof(void *))

static int (*real_get_role_fn)(ClutterSprite *) = NULL;
static ClutterCursor *(*real_get_cursor_fn)(ClutterSprite *) = NULL;
static ClutterSprite *(*real_backend_get_sprite_fn)(
    ClutterBackend *, ClutterStage *, const ClutterEvent *) = NULL;
static void (*real_invalidate_cursor_fn)(ClutterSprite *) = NULL;

static int (*real_context_setup_fn)(void *, void **) = NULL;
static int (*real_context_start_fn)(void *, void **) = NULL;
static void *(*real_context_get_backend_fn)(void *) = NULL;
static void *(*real_backend_get_cursor_tracker_fn)(void *) = NULL;
static void *(*real_backend_get_cursor_renderer_fn)(void *) = NULL;
static void *(*real_backend_get_stage_fn)(void *) = NULL;
static void *(*real_backend_get_clutter_backend_fn)(void *) = NULL;
static ClutterSprite *(*real_clutter_get_pointer_sprite_fn)(void *, void *) = NULL;
static ClutterCursor *(*real_renderer_get_cursor_fn)(void *) = NULL;
static int (*real_get_pointer_visible_fn)(void *) = NULL;
static void *(*real_type_class_peek_parent_fn)(void *) = NULL;

static unsigned int (*real_event_add_filter_fn)(
    ClutterStage *, ClutterEventFilterFunc, void *, void *) = NULL;
static int (*real_event_type_fn)(const ClutterEvent *) = NULL;
static int (*real_event_is_emulated_fn)(const ClutterEvent *) = NULL;
static void *(*real_event_get_tool_fn)(const ClutterEvent *) = NULL;
static void *(*real_event_get_source_dev_fn)(const ClutterEvent *) = NULL;
static int (*real_dev_get_type_fn)(void *) = NULL;
static const char *(*real_dev_get_name_fn)(void *) = NULL;
static const char *(*real_dev_get_node_fn)(void *) = NULL;
static void *(*real_actor_first_child_fn)(void *) = NULL;
static void *(*real_actor_next_sibling_fn)(void *) = NULL;
static const char *(*real_actor_get_name_fn)(void *) = NULL;
static void (*real_add_weak_ptr_fn)(void *, void **) = NULL;
static void (*real_signal_emit_by_name_fn)(void *, const char *, ...) = NULL;

static void (*orig_update_cursor_fn)(ClutterSprite *, ClutterCursor *) = NULL;
static int (*orig_native_update_cursor_fn)(void *, ClutterCursor *) = NULL;
static int (*orig_base_update_cursor_fn)(void *, ClutterCursor *) = NULL;
static ClutterEventFilterFunc g_orig_meta_filter = NULL;
static void *g_orig_meta_filter_data = NULL;

static void *g_backend = NULL;
static void *g_cursor_tracker = NULL;
static void *g_hw_cursor_renderer = NULL;
static void *g_stylus_actor = NULL;
static int g_real_mouse_active = 0;

static int (*resolve_get_role(void))(ClutterSprite *) {
    int (*fn)(ClutterSprite *) = __atomic_load_n(&real_get_role_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = (int (*)(ClutterSprite *))dlsym(RTLD_NEXT, "clutter_sprite_get_role");
        __atomic_store_n(&real_get_role_fn, fn, __ATOMIC_RELEASE);
    }
    return fn;
}

static int (*resolve_get_pointer_visible(void))(void *) {
    int (*fn)(void *) = __atomic_load_n(&real_get_pointer_visible_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = (int (*)(void *))dlsym(RTLD_NEXT, "meta_cursor_tracker_get_pointer_visible");
        __atomic_store_n(&real_get_pointer_visible_fn, fn, __ATOMIC_RELEASE);
    }
    return fn;
}

static void resolve_event_helpers(void) {
    if (!real_event_type_fn)
        real_event_type_fn = (int (*)(const ClutterEvent *))dlsym(RTLD_NEXT, "clutter_event_type");
    if (!real_event_is_emulated_fn)
        real_event_is_emulated_fn = (int (*)(const ClutterEvent *))dlsym(RTLD_NEXT, "clutter_event_is_pointer_emulated");
    if (!real_event_get_tool_fn)
        real_event_get_tool_fn = (void *(*)(const ClutterEvent *))dlsym(RTLD_NEXT, "clutter_event_get_device_tool");
    if (!real_event_get_source_dev_fn)
        real_event_get_source_dev_fn = (void *(*)(const ClutterEvent *))dlsym(RTLD_NEXT, "clutter_event_get_source_device");
    if (!real_dev_get_type_fn)
        real_dev_get_type_fn = (int (*)(void *))dlsym(RTLD_NEXT, "clutter_input_device_get_device_type");
    if (!real_dev_get_name_fn)
        real_dev_get_name_fn = (const char *(*)(void *))dlsym(RTLD_NEXT, "clutter_input_device_get_device_name");
    if (!real_dev_get_node_fn)
        real_dev_get_node_fn = (const char *(*)(void *))dlsym(RTLD_NEXT, "clutter_input_device_get_device_node");
    if (!real_backend_get_stage_fn)
        real_backend_get_stage_fn = (void *(*)(void *))dlsym(RTLD_NEXT, "meta_backend_get_stage");
    if (!real_backend_get_clutter_backend_fn)
        real_backend_get_clutter_backend_fn = (void *(*)(void *))dlsym(RTLD_NEXT, "meta_backend_get_clutter_backend");
    if (!real_backend_get_cursor_renderer_fn)
        real_backend_get_cursor_renderer_fn = (void *(*)(void *))dlsym(RTLD_NEXT, "meta_backend_get_cursor_renderer");
    if (!real_clutter_get_pointer_sprite_fn)
        real_clutter_get_pointer_sprite_fn = (ClutterSprite *(*)(void *, void *))dlsym(RTLD_NEXT, "clutter_backend_get_pointer_sprite");
    if (!real_renderer_get_cursor_fn)
        real_renderer_get_cursor_fn = (ClutterCursor *(*)(void *))dlsym(RTLD_NEXT, "meta_cursor_renderer_get_cursor");
    if (!real_type_class_peek_parent_fn)
        real_type_class_peek_parent_fn = (void *(*)(void *))dlsym(RTLD_NEXT, "g_type_class_peek_parent");
    if (!real_invalidate_cursor_fn)
        real_invalidate_cursor_fn = (void (*)(ClutterSprite *))dlsym(RTLD_NEXT, "clutter_sprite_invalidate_cursor");
    if (!real_actor_first_child_fn)
        real_actor_first_child_fn = (void *(*)(void *))dlsym(RTLD_NEXT, "clutter_actor_get_first_child");
    if (!real_actor_next_sibling_fn)
        real_actor_next_sibling_fn = (void *(*)(void *))dlsym(RTLD_NEXT, "clutter_actor_get_next_sibling");
    if (!real_actor_get_name_fn)
        real_actor_get_name_fn = (const char *(*)(void *))dlsym(RTLD_NEXT, "clutter_actor_get_name");
    if (!real_add_weak_ptr_fn)
        real_add_weak_ptr_fn = (void (*)(void *, void **))dlsym(RTLD_NEXT, "g_object_add_weak_pointer");
    if (!real_signal_emit_by_name_fn)
        real_signal_emit_by_name_fn = (void (*)(void *, const char *, ...))dlsym(RTLD_NEXT, "g_signal_emit_by_name");
}

static int hooked_native_update_cursor(void *renderer, ClutterCursor *cursor) {
    int (*fn_orig)(void *, ClutterCursor *) =
        __atomic_load_n(&orig_native_update_cursor_fn, __ATOMIC_ACQUIRE);
    if (!fn_orig)
        return 0;

    int suppress = !__atomic_load_n(&g_real_mouse_active, __ATOMIC_ACQUIRE);
    if (!suppress) {
        void *tracker = __atomic_load_n(&g_cursor_tracker, __ATOMIC_ACQUIRE);
        int (*fn_vis)(void *) = resolve_get_pointer_visible();
        if (tracker && fn_vis && !fn_vis(tracker))
            suppress = 1;
    }

    if (suppress) {
        (void)fn_orig(renderer, NULL);
        /* Return FALSE (0) -> MetaCursorRenderer sets needs_stage_overlay=0
         * -> MetaOverlay->enabled=0 -> neither HW Plane 77 nor SW overlay draws.
         */
        return 0;
    }

    return fn_orig(renderer, cursor);
}

static int hooked_base_update_cursor(void *renderer, ClutterCursor *cursor) {
    /* On Wayland native backend, base MetaCursorRenderer (non-Native) is used
     * exclusively for secondary / tablet-tool software cursors. Always return
     * FALSE (0) so MetaOverlay->enabled stays 0 and osk-button draws the reticle.
     */
    (void)renderer;
    (void)cursor;
    return 0;
}

static void maybe_hook_cursor_renderer(void) {
    static int in_hook = 0;

    if (__atomic_load_n(&orig_native_update_cursor_fn, __ATOMIC_ACQUIRE) != NULL)
        return;
    if (in_hook)
        return;

    in_hook = 1;
    resolve_event_helpers();
    void *backend = __atomic_load_n(&g_backend, __ATOMIC_ACQUIRE);
    if (!backend || !real_backend_get_stage_fn || !real_backend_get_cursor_renderer_fn) {
        in_hook = 0;
        return;
    }

    if (real_backend_get_stage_fn(backend) == NULL) {
        in_hook = 0;
        return;
    }

    void *renderer = real_backend_get_cursor_renderer_fn(backend);
    if (!renderer) {
        in_hook = 0;
        return;
    }

    __atomic_store_n(&g_hw_cursor_renderer, renderer, __ATOMIC_RELEASE);

    void **native_klass = *(void ***)renderer;
    if (!native_klass) {
        in_hook = 0;
        return;
    }

    void *native_cur = __atomic_load_n(&native_klass[META_CURSOR_RENDERER_UPDATE_CURSOR_SLOT], __ATOMIC_ACQUIRE);
    if (!native_cur || native_cur == (void *)hooked_native_update_cursor) {
        in_hook = 0;
        return;
    }

    Dl_info dli;
    if (!dladdr(native_cur, &dli) || !dli.dli_fname || !strstr(dli.dli_fname, "libmutter-18")) {
        in_hook = 0;
        return;
    }

    __atomic_store_n(
        &orig_native_update_cursor_fn,
        (int (*)(void *, ClutterCursor *))native_cur,
        __ATOMIC_RELEASE);
    __atomic_store_n(
        &native_klass[META_CURSOR_RENDERER_UPDATE_CURSOR_SLOT],
        (void *)hooked_native_update_cursor,
        __ATOMIC_RELEASE);

    fprintf(stderr, "DBR-W10: hooked MetaCursorRendererNativeClass->update_cursor (%p -> %p)\n",
            native_cur, (void *)hooked_native_update_cursor);

    /* Also hook parent MetaCursorRendererClass->update_cursor (tablet-tool SW cursor) */
    if (real_type_class_peek_parent_fn) {
        void **base_klass = (void **)real_type_class_peek_parent_fn(native_klass);
        if (base_klass) {
            void *base_cur = __atomic_load_n(&base_klass[META_CURSOR_RENDERER_UPDATE_CURSOR_SLOT], __ATOMIC_ACQUIRE);
            if (base_cur && base_cur != native_cur && base_cur != (void *)hooked_base_update_cursor) {
                Dl_info bdli;
                if (dladdr(base_cur, &bdli) && bdli.dli_fname && strstr(bdli.dli_fname, "libmutter-18")) {
                    __atomic_store_n(
                        &orig_base_update_cursor_fn,
                        (int (*)(void *, ClutterCursor *))base_cur,
                        __ATOMIC_RELEASE);
                    __atomic_store_n(
                        &base_klass[META_CURSOR_RENDERER_UPDATE_CURSOR_SLOT],
                        (void *)hooked_base_update_cursor,
                        __ATOMIC_RELEASE);
                    fprintf(stderr, "DBR-W10: hooked MetaCursorRendererClass->update_cursor (%p -> %p)\n",
                            base_cur, (void *)hooked_base_update_cursor);
                }
            }
        }
    }

    /* Immediately wipe any pre-hook cursor already uploaded to HW Plane 77 */
    if (!__atomic_load_n(&g_real_mouse_active, __ATOMIC_ACQUIRE)) {
        int (*fn_orig)(void *, ClutterCursor *) = (int (*)(void *, ClutterCursor *))native_cur;
        (void)fn_orig(renderer, NULL);
    }

    in_hook = 0;
}

static void refresh_pointer_sprite_cursor(int now_active) {
    resolve_event_helpers();
    maybe_hook_cursor_renderer();

    void *hw_r = __atomic_load_n(&g_hw_cursor_renderer, __ATOMIC_ACQUIRE);
    int (*fn_orig)(void *, ClutterCursor *) =
        __atomic_load_n(&orig_native_update_cursor_fn, __ATOMIC_ACQUIRE);

    if (!now_active && hw_r && fn_orig) {
        (void)fn_orig(hw_r, NULL);
    }

    void *backend = __atomic_load_n(&g_backend, __ATOMIC_ACQUIRE);
    if (backend && real_backend_get_stage_fn && real_backend_get_clutter_backend_fn &&
        real_clutter_get_pointer_sprite_fn && real_invalidate_cursor_fn) {
        void *stage = real_backend_get_stage_fn(backend);
        void *cb = real_backend_get_clutter_backend_fn(backend);
        if (stage && cb) {
            ClutterSprite *ptr_sprite = real_clutter_get_pointer_sprite_fn(cb, stage);
            if (ptr_sprite) {
                real_invalidate_cursor_fn(ptr_sprite);
            }
        }
    }

    if (now_active && hw_r && fn_orig && real_renderer_get_cursor_fn) {
        ClutterCursor *cur = real_renderer_get_cursor_fn(hw_r);
        if (cur) {
            (void)fn_orig(hw_r, cur);
        }
    }
}

static void capture_backend_from_context(void *context, int allow_hook_renderer) {
    if (!context)
        return;

    void *(*fn_backend)(void *) =
        __atomic_load_n(&real_context_get_backend_fn, __ATOMIC_ACQUIRE);
    if (!fn_backend) {
        fn_backend = (void *(*)(void *))dlsym(RTLD_NEXT, "meta_context_get_backend");
        __atomic_store_n(&real_context_get_backend_fn, fn_backend, __ATOMIC_RELEASE);
    }
    void *(*fn_tracker)(void *) =
        __atomic_load_n(&real_backend_get_cursor_tracker_fn, __ATOMIC_ACQUIRE);
    if (!fn_tracker) {
        fn_tracker = (void *(*)(void *))dlsym(RTLD_NEXT, "meta_backend_get_cursor_tracker");
        __atomic_store_n(&real_backend_get_cursor_tracker_fn, fn_tracker, __ATOMIC_RELEASE);
    }
    if (!fn_backend || !fn_tracker)
        return;

    void *backend = fn_backend(context);
    if (!backend)
        return;

    if (__atomic_load_n(&g_backend, __ATOMIC_ACQUIRE) == NULL) {
        __atomic_store_n(&g_backend, backend, __ATOMIC_RELEASE);
    }

    if (__atomic_load_n(&g_cursor_tracker, __ATOMIC_ACQUIRE) == NULL) {
        void *tracker = fn_tracker(backend);
        if (tracker) {
            __atomic_store_n(&g_cursor_tracker, tracker, __ATOMIC_RELEASE);
            resolve_get_pointer_visible();
            fprintf(stderr, "DBR-W10: captured MetaCursorTracker (%p)\n", tracker);
        }
    }

    if (allow_hook_renderer) {
        maybe_hook_cursor_renderer();
    }
}

static void *find_named_actor(void *actor, const char *target, int depth) {
    if (!actor || depth > 4)
        return NULL;
    const char *name = real_actor_get_name_fn(actor);
    if (name && strcmp(name, target) == 0)
        return actor;
    if (depth == 4)
        return NULL;
    for (void *child = real_actor_first_child_fn(actor);
         child != NULL;
         child = real_actor_next_sibling_fn(child)) {
        void *found = find_named_actor(child, target, depth + 1);
        if (found)
            return found;
    }
    return NULL;
}

static void *get_stylus_cursor_actor(int allow_scan) {
    if (g_stylus_actor != NULL)
        return g_stylus_actor;
    if (!allow_scan)
        return NULL;

    resolve_event_helpers();
    if (!real_backend_get_stage_fn || !real_actor_first_child_fn ||
        !real_actor_next_sibling_fn || !real_actor_get_name_fn ||
        !real_add_weak_ptr_fn || !real_signal_emit_by_name_fn)
        return NULL;

    void *backend = __atomic_load_n(&g_backend, __ATOMIC_ACQUIRE);
    if (!backend)
        return NULL;
    void *stage = real_backend_get_stage_fn(backend);
    if (!stage)
        return NULL;

    void *found = find_named_actor(stage, "dbr-stylus-cursor", 0);
    if (found) {
        g_stylus_actor = found;
        real_add_weak_ptr_fn(found, &g_stylus_actor);
        fprintf(stderr, "DBR-W10: bound stylus cursor actor (%p)\n", found);
    }
    return found;
}

static int is_physical_mouse_device(void *dev, int dev_type) {
    if (!dev)
        return 0;
    if (dev_type != DBR_CLUTTER_POINTER_DEVICE &&
        dev_type != DBR_CLUTTER_TOUCHPAD_DEVICE)
        return 0;

    /* Reject Mutter's Virtual core pointer and synthetic rotation/reclamp events
     * which do NOT carry a physical /dev/input/eventN evdev node.
     */
    const char *node = real_dev_get_node_fn ? real_dev_get_node_fn(dev) : NULL;
    if (!node || strncmp(node, "/dev/input/", 11) != 0)
        return 0;

    const char *name = real_dev_get_name_fn ? real_dev_get_name_fn(dev) : NULL;
    if (name && (strstr(name, "M-Pencil") || strstr(name, "ILITEK") ||
                 strstr(name, "Virtual") || strstr(name, "virtual")))
        return 0;

    return 1;
}

static int dbr_meta_filter_trampoline(
    const ClutterEvent *event, ClutterActor *event_actor, void *user_data) {
    static int in_dispatch = 0;
    static unsigned int scan_throttle = 0;

    if (event && !in_dispatch) {
        resolve_event_helpers();
        maybe_hook_cursor_renderer();

        if (real_event_type_fn && real_signal_emit_by_name_fn) {
            int et = real_event_type_fn(event);
            if (et == DBR_CLUTTER_PROXIMITY_IN ||
                et == DBR_CLUTTER_PROXIMITY_OUT ||
                et == DBR_CLUTTER_MOTION ||
                et == DBR_CLUTTER_BUTTON_PRESS ||
                et == DBR_CLUTTER_BUTTON_RELEASE ||
                et == DBR_CLUTTER_SCROLL ||
                et == DBR_CLUTTER_TOUCH_BEGIN) {
                void *tool = real_event_get_tool_fn ? real_event_get_tool_fn(event) : NULL;
                void *dev = real_event_get_source_dev_fn ? real_event_get_source_dev_fn(event) : NULL;
                int dev_type = (dev && real_dev_get_type_fn) ? real_dev_get_type_fn(dev) : -1;
                int emulated = real_event_is_emulated_fn ? real_event_is_emulated_fn(event) : 0;

                int is_tablet = (tool != NULL) ||
                    dev_type == DBR_CLUTTER_TABLET_DEVICE ||
                    dev_type == DBR_CLUTTER_PEN_DEVICE ||
                    dev_type == DBR_CLUTTER_ERASER_DEVICE;
                int is_real_mouse = !is_tablet && !emulated &&
                    (et == DBR_CLUTTER_MOTION ||
                     et == DBR_CLUTTER_BUTTON_PRESS ||
                     et == DBR_CLUTTER_SCROLL) &&
                    is_physical_mouse_device(dev, dev_type);

                if (is_real_mouse) {
                    if (__atomic_exchange_n(&g_real_mouse_active, 1, __ATOMIC_ACQ_REL) == 0) {
                        const char *name = (dev && real_dev_get_name_fn) ? real_dev_get_name_fn(dev) : "?";
                        const char *node = (dev && real_dev_get_node_fn) ? real_dev_get_node_fn(dev) : "?";
                        fprintf(stderr, "DBR-W10: physical pointer active: %s (%s) type=%d\n",
                                name ? name : "?", node ? node : "?", dev_type);
                        refresh_pointer_sprite_cursor(1);
                    }
                } else if (is_tablet || et == DBR_CLUTTER_TOUCH_BEGIN) {
                    if (__atomic_exchange_n(&g_real_mouse_active, 0, __ATOMIC_ACQ_REL) != 0) {
                        refresh_pointer_sprite_cursor(0);
                    }
                }

                int is_hide_trigger = (et == DBR_CLUTTER_TOUCH_BEGIN) || is_real_mouse;
                if (is_tablet || (is_hide_trigger && g_stylus_actor != NULL)) {
                    int allow_scan = is_tablet &&
                        (et == DBR_CLUTTER_PROXIMITY_IN || ((scan_throttle++ & 31U) == 0));
                    void *actor = get_stylus_cursor_actor(allow_scan);
                    if (actor) {
                        int handled = 0;
                        in_dispatch = 1;
                        real_signal_emit_by_name_fn(actor, "event", event, &handled);
                        in_dispatch = 0;
                    }
                }
            }
        }
    }

    ClutterEventFilterFunc orig = g_orig_meta_filter;
    if (orig) {
        return orig(event, event_actor, g_orig_meta_filter_data ? g_orig_meta_filter_data : user_data);
    }
    return 0;
}

unsigned int clutter_event_add_filter(
    ClutterStage *stage, ClutterEventFilterFunc func, void *notify, void *user_data) {
    unsigned int (*fn)(ClutterStage *, ClutterEventFilterFunc, void *, void *) =
        __atomic_load_n(&real_event_add_filter_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = (unsigned int (*)(ClutterStage *, ClutterEventFilterFunc, void *, void *))
            dlsym(RTLD_NEXT, "clutter_event_add_filter");
        __atomic_store_n(&real_event_add_filter_fn, fn, __ATOMIC_RELEASE);
    }
    if (!fn)
        return 0;

    if (stage == NULL && func != NULL && g_orig_meta_filter == NULL) {
        Dl_info dli;
        if (dladdr((void *)func, &dli) && dli.dli_fname && strstr(dli.dli_fname, "libmutter-18")) {
            g_orig_meta_filter = func;
            g_orig_meta_filter_data = user_data;
            fprintf(stderr, "DBR-W10: hooked MetaDisplay clutter_event_filter (%p -> %p)\n",
                    (void *)func, (void *)dbr_meta_filter_trampoline);
            return fn(stage, dbr_meta_filter_trampoline, notify, user_data);
        }
    }
    return fn(stage, func, notify, user_data);
}

static int should_suppress_cursor(ClutterSprite *sprite) {
    if (!sprite)
        return 0;

    int (*fn_role)(ClutterSprite *) = resolve_get_role();
    if (!fn_role)
        return 0;

    int role = fn_role(sprite);
    if (role == DBR_CLUTTER_SPRITE_ROLE_TABLET)
        return 1;

    if (role == DBR_CLUTTER_SPRITE_ROLE_POINTER) {
        if (!__atomic_load_n(&g_real_mouse_active, __ATOMIC_ACQUIRE))
            return 1;
        void *tracker = __atomic_load_n(&g_cursor_tracker, __ATOMIC_ACQUIRE);
        int (*fn_vis)(void *) = resolve_get_pointer_visible();
        if (tracker && fn_vis && !fn_vis(tracker))
            return 1;
    }

    return 0;
}

static void hooked_update_cursor(ClutterSprite *sprite, ClutterCursor *cursor) {
    if (should_suppress_cursor(sprite)) {
        cursor = NULL;
    }
    void (*fn_orig)(ClutterSprite *, ClutterCursor *) =
        __atomic_load_n(&orig_update_cursor_fn, __ATOMIC_ACQUIRE);
    if (fn_orig) {
        fn_orig(sprite, cursor);
    }
}

static void maybe_hook_sprite_class(ClutterSprite *sprite) {
    if (!sprite)
        return;

    /* NEVER call maybe_hook_cursor_renderer() here:
     * meta_backend_get_cursor_renderer() calls clutter_sprite_get_role(), which
     * calls this function and would recurse infinitely!
     */
    void **klass = *(void ***)sprite;
    if (!klass)
        return;

    void *cur = __atomic_load_n(&klass[META_SPRITE_UPDATE_CURSOR_SLOT], __ATOMIC_ACQUIRE);
    if (!cur || cur == (void *)hooked_update_cursor)
        return;

    Dl_info dli;
    if (!dladdr(cur, &dli) || !dli.dli_fname || !strstr(dli.dli_fname, "libmutter-18"))
        return;

    void (*prev)(ClutterSprite *, ClutterCursor *) =
        __atomic_load_n(&orig_update_cursor_fn, __ATOMIC_ACQUIRE);
    if (!prev) {
        __atomic_store_n(
            &orig_update_cursor_fn,
            (void (*)(ClutterSprite *, ClutterCursor *))cur,
            __ATOMIC_RELEASE);
    } else if ((void *)prev != cur) {
        return;
    }

    __atomic_store_n(
        &klass[META_SPRITE_UPDATE_CURSOR_SLOT],
        (void *)hooked_update_cursor,
        __ATOMIC_RELEASE);
    fprintf(stderr, "DBR-W10: hooked MetaSpriteClass->update_cursor (%p -> %p)\n",
            cur, (void *)hooked_update_cursor);
}

int meta_context_setup(void *context, void **error) {
    int (*fn)(void *, void **) = __atomic_load_n(&real_context_setup_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = (int (*)(void *, void **))dlsym(RTLD_NEXT, "meta_context_setup");
        __atomic_store_n(&real_context_setup_fn, fn, __ATOMIC_RELEASE);
    }
    int ok = fn ? fn(context, error) : 0;
    if (ok) {
        capture_backend_from_context(context, 0);
    }
    return ok;
}

int meta_context_start(void *context, void **error) {
    int (*fn)(void *, void **) = __atomic_load_n(&real_context_start_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = (int (*)(void *, void **))dlsym(RTLD_NEXT, "meta_context_start");
        __atomic_store_n(&real_context_start_fn, fn, __ATOMIC_RELEASE);
    }
    capture_backend_from_context(context, 0);
    int ok = fn ? fn(context, error) : 0;
    if (ok) {
        capture_backend_from_context(context, 1);
    }
    return ok;
}

int clutter_sprite_get_role(ClutterSprite *sprite) {
    maybe_hook_sprite_class(sprite);
    int (*fn)(ClutterSprite *) = resolve_get_role();
    return (sprite && fn) ? fn(sprite) : 0;
}

ClutterCursor *clutter_sprite_get_cursor(ClutterSprite *sprite) {
    if (!sprite)
        return NULL;
    maybe_hook_sprite_class(sprite);

    if (should_suppress_cursor(sprite))
        return NULL;

    ClutterCursor *(*fn)(ClutterSprite *) =
        __atomic_load_n(&real_get_cursor_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = (ClutterCursor *(*)(ClutterSprite *))dlsym(RTLD_NEXT, "clutter_sprite_get_cursor");
        __atomic_store_n(&real_get_cursor_fn, fn, __ATOMIC_RELEASE);
    }
    return fn ? fn(sprite) : NULL;
}

ClutterSprite *clutter_backend_get_sprite(
    ClutterBackend *backend, ClutterStage *stage, const ClutterEvent *event) {
    ClutterSprite *(*fn)(ClutterBackend *, ClutterStage *, const ClutterEvent *) =
        __atomic_load_n(&real_backend_get_sprite_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = (ClutterSprite *(*)(ClutterBackend *, ClutterStage *, const ClutterEvent *))
            dlsym(RTLD_NEXT, "clutter_backend_get_sprite");
        __atomic_store_n(&real_backend_get_sprite_fn, fn, __ATOMIC_RELEASE);
    }
    ClutterSprite *sp = fn ? fn(backend, stage, event) : NULL;
    maybe_hook_sprite_class(sp);
    return sp;
}

void clutter_sprite_invalidate_cursor(ClutterSprite *sprite) {
    maybe_hook_sprite_class(sprite);
    void (*fn)(ClutterSprite *) =
        __atomic_load_n(&real_invalidate_cursor_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = (void (*)(ClutterSprite *))dlsym(RTLD_NEXT, "clutter_sprite_invalidate_cursor");
        __atomic_store_n(&real_invalidate_cursor_fn, fn, __ATOMIC_RELEASE);
    }
    if (fn)
        fn(sprite);
}

