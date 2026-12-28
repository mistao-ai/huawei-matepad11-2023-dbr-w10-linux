#define _GNU_SOURCE
#include <dlfcn.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

/*
 * DBR-W10 GNOME 50 / Mutter 18 Stylus Cursor Shim (v2)
 *
 * Fixes two issues on GNOME 50 (libmutter-18 50.1):
 * 1) Upstream Mutter 50 regression where tablet-tool sprites fail to hide on
 *    proximity-out and leave a frozen duplicate mouse arrow at (0, 0).
 * 2) Suppresses the generic mouse arrow cursor for CLUTTER_SPRITE_ROLE_TABLET (1)
 *    even when libmutter-clutter-18 invokes MetaSpriteClass->update_cursor
 *    directly via vtable offset 176 (bypassing clutter_sprite_get_cursor@plt),
 *    while leaving CLUTTER_SPRITE_ROLE_POINTER (0, Bluetooth mouse) 100% native.
 */

typedef struct _ClutterSprite ClutterSprite;
typedef struct _ClutterCursor ClutterCursor;
typedef struct _ClutterBackend ClutterBackend;
typedef struct _ClutterStage ClutterStage;
typedef struct _ClutterEvent ClutterEvent;

enum {
    DBR_CLUTTER_SPRITE_ROLE_POINTER = 0,
    DBR_CLUTTER_SPRITE_ROLE_TABLET = 1,
    DBR_CLUTTER_SPRITE_ROLE_TOUCHPOINT = 2,
};

/* Verified on Ubuntu 26.04 arm64 libmutter-18 50.1-0ubuntu2.6:
 * meta_sprite_class_init stores meta_sprite_update_cursor at [klass + 176].
 */
#define META_SPRITE_UPDATE_CURSOR_SLOT (176 / sizeof(void *))

static int (*real_get_role_fn)(ClutterSprite *) = NULL;
static ClutterCursor *(*real_get_cursor_fn)(ClutterSprite *) = NULL;
static ClutterSprite *(*real_backend_get_sprite_fn)(
    ClutterBackend *, ClutterStage *, const ClutterEvent *) = NULL;
static void (*real_invalidate_cursor_fn)(ClutterSprite *) = NULL;

static void (*orig_update_cursor_fn)(ClutterSprite *, ClutterCursor *) = NULL;

static int (*resolve_get_role(void))(ClutterSprite *) {
    int (*fn)(ClutterSprite *) = __atomic_load_n(&real_get_role_fn, __ATOMIC_ACQUIRE);
    if (!fn) {
        fn = (int (*)(ClutterSprite *))dlsym(RTLD_NEXT, "clutter_sprite_get_role");
        __atomic_store_n(&real_get_role_fn, fn, __ATOMIC_RELEASE);
    }
    return fn;
}

static void hooked_update_cursor(ClutterSprite *sprite, ClutterCursor *cursor) {
    int (*fn_role)(ClutterSprite *) = resolve_get_role();
    if (sprite && fn_role && fn_role(sprite) == DBR_CLUTTER_SPRITE_ROLE_TABLET) {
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

    void **klass = *(void ***)sprite;
    if (!klass)
        return;

    void *cur = __atomic_load_n(&klass[META_SPRITE_UPDATE_CURSOR_SLOT], __ATOMIC_ACQUIRE);
    if (!cur || cur == (void *)hooked_update_cursor)
        return;

    /* Safety guard: only patch if vtable slot actually points inside libmutter-18 */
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

int clutter_sprite_get_role(ClutterSprite *sprite) {
    maybe_hook_sprite_class(sprite);
    int (*fn)(ClutterSprite *) = resolve_get_role();
    return (sprite && fn) ? fn(sprite) : 0;
}

ClutterCursor *clutter_sprite_get_cursor(ClutterSprite *sprite) {
    if (!sprite)
        return NULL;
    maybe_hook_sprite_class(sprite);

    int (*fn_role)(ClutterSprite *) = resolve_get_role();
    if (fn_role && fn_role(sprite) == DBR_CLUTTER_SPRITE_ROLE_TABLET)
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
