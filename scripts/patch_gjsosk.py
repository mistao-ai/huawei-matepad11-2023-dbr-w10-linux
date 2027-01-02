#!/usr/bin/env python3
"""
1) Compiles complete Simplified Chinese (zh_CN) GNU gettext .mo for gjsosk@vishram1123.com
2) Patches gjsosk@vishram1123.com/extension.js on GNOME 50 / Clutter 18:
   - Replaces broken global.stage.grab() drag with rock-solid stage captured-event drag
     (works smoothly with finger touch, M-Pencil, and Bluetooth mouse anywhere on screen)
   - Fixes snapMovement monitor.height typo, clamps inside screen bounds, gentle 14px edge snap
   - Remembers user-dragged position across reopen until rotation/refresh
   - Preserves null-actor guard (line 753) and double-destroy fix (line 597)
   - GNOME 50 stability fixes (apply_gnome50_stability_fixes): no null-object errors when the
     keyboard is toggled before init / after destroy, debounced Settings button (single native
     click, no rejected openPreferences() promise, no key-repeat), race-free refresh()/reload,
     balanced unredirect, Uint8Array-safe JSON parsing
3) Patches prefs.js (zh_CN labels, instance gettext, Uint8Array-safe JSON parsing)
"""

import json
import os
import struct
import sys

EXT_DIR = os.path.expanduser("~/.local/share/gnome-shell/extensions/gjsosk@vishram1123.com")
EXT_JS = os.path.join(EXT_DIR, "extension.js")
ORIG_JS = os.path.join(EXT_DIR, "extension.js.orig")
PREFS_JS = os.path.join(EXT_DIR, "prefs.js")
ORIG_PREFS_JS = os.path.join(EXT_DIR, "prefs.js.orig")
LAYOUTS_JSON = os.path.join(EXT_DIR, "physicalLayouts.json")
ORIG_LAYOUTS_JSON = os.path.join(EXT_DIR, "physicalLayouts.json.orig")
MO_PATH = os.path.join(EXT_DIR, "locale", "zh_CN", "LC_MESSAGES", "gjsosk@vishram1123.com.mo")

TRANSLATIONS = {
    "": (
        "Project-Id-Version: gjsosk 53\n"
        "Language: zh_CN\n"
        "MIME-Version: 1.0\n"
        "Content-Type: text/plain; charset=UTF-8\n"
        "Content-Transfer-Encoding: 8bit\n"
    ),
    # Quick Settings & Panel (extension.js)
    "Screen Keyboard": "屏幕键盘",
    "Opening Mode": "弹出模式",
    "Only on Touch": "仅触摸时",
    "Always": "始终弹出",
    "Never": "从不弹出",
    "More Settings": "更多设置",
    # Preferences (prefs.js)
    "General": "常规",
    "Appearance": "外观",
    "Behavior": "行为",
    "Layout": "布局",
    "Layouts": "布局",
    "Custom Layouts": "自定义布局",
    "About": "关于",
    "Landscape Layout": "横屏布局",
    "Portrait Layout": "竖屏布局",
    "Landscape Sizing": "横屏尺寸",
    "Portrait Sizing": "竖屏尺寸",
    "Width (%)": "宽度 (%)",
    "Height (%)": "高度 (%)",
    "Default Position": "默认位置",
    "Default Monitor": "默认显示器",
    "Top Left": "左上角",
    "Top Center": "顶部居中",
    "Top Right": "右上角",
    "Center Left": "左侧居中",
    "Center": "正中央",
    "Center Right": "右侧居中",
    "Bottom Left": "左下角",
    "Bottom Center": "底部居中",
    "Bottom Right": "右下角",
    "Enable Dragging": "允许自由拖动",
    "Drag snap spacing (px)": "边缘吸附间距 (px)",
    "Enable Panel Indicator": "显示顶部状态栏图标",
    "Open upon clicking in a text field": "点击输入框时自动弹出",
    "Disable Edge Swipe": "禁用底部边缘上滑呼出",
    "Enable Key Repeat for All Keys": "所有按键启用长按连发",
    "Key Repeat Rate (ms)": "按键连发间隔 (ms)",
    "Autorelease ": "自动构建版本 ",
    "Play sound": "按键提示音",
    # Keyboard Layout Style Names (physicalLayouts.json + custom layouts)
    "Full Sized International": "全尺寸国际布局 (ISO)",
    "Full Sized US": "全尺寸美式布局 (ANSI)",
    "Tenkeyless International": "无小键盘国际布局 (TKL ISO)",
    "Tenkeyless US": "无小键盘美式布局 (TKL ANSI)",
    "Compact International": "紧凑国际布局 (ISO)",
    "Compact US": "紧凑美式布局 (ANSI)",
    "Split International": "分体国际布局 (ISO)",
    "Split US": "分体美式布局 (ANSI)",
    "Mobile": "手机精简布局",
    "Split Mobile": "分体拇指布局",
    "Compact 68 US": "68键紧凑布局 (65%)",
    "Custom Layout ": "自定义布局 ",
    "Keyboard Layout Editor": "在线键盘布局编辑器",
    "Sound file": "提示音文件",
    "No file selected": "未选择文件",
    "Select OGG File": "选择 OGG 音频文件",
    "OGG files": "OGG 音频文件",
    "Choose": "选择",
    "Clear": "清除",
    "Open": "打开",
    "Cancel": "取消",
    "Add": "添加",
    "Add Layout": "添加布局",
    "Create/edit a custom keyboard layout": "创建或编辑自定义键盘布局",
    "Paste Keyboard JSON": "粘贴键盘布局 JSON",
    "Color": "颜色",
    "Light Mode": "浅色模式",
    "Dark Mode": "深色模式",
    "Use System Accent Color": "使用系统强调色",
    "Font Size (px)": "字体大小 (px)",
    "Bold Font": "粗体字",
    "Show Special Key Icons": "显示功能键图标",
    "Round Corners": "圆角按键",
    "Border Spacing (px)": "按键间距 (px)",
    "Outer Spacing (px)": "外边距 (px)",
    "Icons sourced from": "图标来源",
    "More Information, submit feedback, and get help": "更多信息、反馈建议与帮助",
}


def build_mo(translations, out_path):
    items = sorted((k.encode("utf-8"), v.encode("utf-8")) for k, v in translations.items())
    n = len(items)
    header_size = 28
    orig_tab_off = header_size
    trans_tab_off = orig_tab_off + n * 8
    str_off = trans_tab_off + n * 8

    orig_entries = []
    trans_entries = []
    orig_blob = bytearray()
    trans_blob = bytearray()

    for k, _v in items:
        orig_entries.append((len(k), str_off + len(orig_blob)))
        orig_blob.extend(k + b"\x00")

    trans_base = str_off + len(orig_blob)
    for _k, v in items:
        trans_entries.append((len(v), trans_base + len(trans_blob)))
        trans_blob.extend(v + b"\x00")

    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "wb") as f:
        f.write(struct.pack("<7I", 0x950412DE, 0, n, orig_tab_off, trans_tab_off, 0, 0))
        for ln, off in orig_entries:
            f.write(struct.pack("<2I", ln, off))
        for ln, off in trans_entries:
            f.write(struct.pack("<2I", ln, off))
        f.write(orig_blob)
        f.write(trans_blob)
    print(f"Built {out_path} ({n} entries)")


def patch_extension_js():
    src_path = ORIG_JS if os.path.exists(ORIG_JS) else EXT_JS
    s = open(src_path, "r", encoding="utf-8").read()
    # Normalize CRLF -> LF for clean patching
    s = s.replace("\r\n", "\n")

    # 1. Null-actor guard in maybeHandleEvent
    old_null = "if (this.contains(ac)) {"
    new_null = "if (ac && this.contains(ac)) {"
    assert old_null in s, "null-actor target not found"
    s = s.replace(old_null, new_null, 1)

    # 2. Remove duplicate _toggle.destroy() in disable()
    old_toggle = """        if (this._toggle !== null) {
            try {
                this._toggle.destroy()
            } catch { }
            this._toggle = null
        }"""
    assert old_toggle in s, "duplicate toggle destroy target not found"
    s = s.replace(old_toggle, "        this._toggle = null;", 1)

    # 3. Disconnect stage drag capture & kill all key-repeat timers in Keyboard.destroy() and close()
    old_destroy = "        global.backend.get_monitor_manager().disconnect(this.monitorChecker)"
    new_destroy = """        this._kbDestroyed = true;
        if (typeof this.releaseAllKeys === 'function')
            this.releaseAllKeys();
        if (this._activeKeyTimers) {
            for (const tid of this._activeKeyTimers) {
                clearTimeout(tid);
                clearInterval(tid);
            }
            this._activeKeyTimers.clear();
        }
        if (this._stageDragId) {
            global.stage.disconnect(this._stageDragId);
            this._stageDragId = 0;
        }
        global.backend.get_monitor_manager().disconnect(this.monitorChecker)"""
    assert old_destroy in s, "Keyboard.destroy target not found"
    s = s.replace(old_destroy, new_destroy, 1)

    old_close = """    close(instant = null) {
        this.prevKeyFocus = null;"""
    new_close = """    close(instant = null) {
        if (typeof this.releaseAllKeys === 'function')
            this.releaseAllKeys();
        this.prevKeyFocus = null;"""
    assert old_close in s, "Keyboard.close target not found"
    s = s.replace(old_close, new_close, 1)

    # 3b. Fix runaway orphaned key-repeat setTimeout/setInterval in pressEv / releaseEv / releaseAllKeys
    old_press_release = """            let pressEv = (evType) => {
                this.box.set_child_at_index(item, this.box.get_children().length - 1);
                item.space_motion_handler = null
                item.set_scale(1.2, 1.2)
                item.add_style_pseudo_class("pressed")
                let player = global.display.get_sound_player();
                if (this.settings.get_boolean("play-sound")) {
                    if (this.settings.get_string("sound-file") != "") {
                        const sound_file = Gio.File.new_for_path(this.settings.get_string("sound-file"))
                        player.play_from_file(sound_file, "tap", null)
                    } else {
                        player.play_from_theme("dialog-information", "tap", null)
                    }
                }
                if ((this.settings.get_boolean('enable-key-repeat') && item.char != null) ||
                    ["delete_btn", "backspace_btn", "up_btn", "down_btn", "left_btn", "right_btn"].some(e => item.has_style_class_name(e))) {
                    item.button_pressed = setTimeout(() => {
                        const oldModBtns = this.modBtns
                        item.button_repeat = setInterval(() => {
                            if (this.settings.get_boolean("play-sound")) {
                                if (this.settings.get_string("sound-file") != "") {
                                    const sound_file = Gio.File.new_for_path(this.settings.get_string("sound-file"))
                                    player.play_from_file(sound_file, "tap", null)
                                } else {
                                    player.play_from_theme("dialog-information", "tap", null)
                                }
                            }
                            this.decideMod(item.char)

                            for (var i of oldModBtns) {
                                this.decideMod(i.char, i)
                            }
                        }, this.settings.get_int("key-repeat-rate"));
                    }, 750);
                } else if (item.has_style_class_name("space_btn")) {
                    item.button_pressed = setTimeout(() => {
                        let lastPos = (item.get_transformed_position()[0] + item.get_transformed_size()[0] / 2)
                        if (evType == "mouse") {
                            item.space_motion_handler = item.connect("motion_event", (actor, event) => {
                                let absX = event.get_coords()[0];
                                if (Math.abs(absX - lastPos) > 20) {
                                    if (absX > lastPos) {
                                        this.sendKey([106])
                                    } else {
                                        this.sendKey([105])
                                    }
                                    lastPos = absX
                                }
                            })
                        } else {
                            item.space_motion_handler = item.connect("touch_event", (actor, event) => {
                                if (event.type() == Clutter.EventType.TOUCH_UPDATE) {
                                    let absX = event.get_coords()[0];
                                    if (Math.abs(absX - lastPos) > 20) {
                                        if (absX > lastPos) {
                                            this.sendKey([106])
                                        } else {
                                            this.sendKey([105])
                                        }
                                        lastPos = absX
                                    }
                                }
                            })
                        }
                    }, 750)
                } else {
                    item.key_pressed = true;
                    item.button_pressed = setTimeout(() => {
                        releaseEv()
                    }, 1000);
                }
            }
            let releaseEv = () => {
                item.remove_style_pseudo_class("pressed")
                item.ease({
                    scale_x: 1,
                    scale_y: 1,
                    duration: 100,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => { item.set_scale(1, 1); }
                })
                if (item.button_pressed !== null) {
                    clearTimeout(item.button_pressed)
                    item.button_pressed = null
                }
                if (item.button_repeat !== null) {
                    clearInterval(item.button_repeat)
                    item.button_repeat = null
                }
                if (item.space_motion_handler !== null) {
                    item.disconnect(item.space_motion_handler)
                    item.space_motion_handler = null;
                } else if (item.key_pressed == true || item.space_motion_handler == null) {
                    try {
                        if (!item.char.isMod) {
                            this.decideMod(item.char)
                        } else {
                            const modButton = item;
                            this.decideMod(item.char, modButton)
                        }
                    } catch { }
                }
                item.key_pressed = false;
            }
            item.clear_actions();
            item.connect("button-press-event", () => pressEv("mouse"))
            item.connect("button-release-event", releaseEv)
            item.connect("touch-event", () => {
                if (Clutter.get_current_event().type() == Clutter.EventType.TOUCH_BEGIN) {
                    pressEv("touch")
                } else if (Clutter.get_current_event().type() == Clutter.EventType.TOUCH_END || Clutter.get_current_event().type() == Clutter.EventType.TOUCH_CANCEL) {
                    releaseEv()
                }
            })"""
    new_press_release = """            if (!this._activeKeyTimers)
                this._activeKeyTimers = new Set();
            item.button_pressed = null;
            item.button_repeat = null;
            item.tap_pressed = null;
            item.tap_repeat = null;
            item.space_motion_handler = null;
            item._isDown = false;
            let clearItemTimers = () => {
                if (item.button_pressed !== null && item.button_pressed !== undefined) {
                    clearTimeout(item.button_pressed);
                    this._activeKeyTimers.delete(item.button_pressed);
                    item.button_pressed = null;
                }
                if (item.button_repeat !== null && item.button_repeat !== undefined) {
                    clearInterval(item.button_repeat);
                    this._activeKeyTimers.delete(item.button_repeat);
                    item.button_repeat = null;
                }
                if (item.space_motion_handler !== null && item.space_motion_handler !== undefined) {
                    try {
                        if (GObject.signal_handler_is_connected(item, item.space_motion_handler))
                            item.disconnect(item.space_motion_handler);
                    } catch { }
                    item.space_motion_handler = null;
                }
            };
            let pressEv = (evType) => {
                if (this._kbDestroyed || !this.opened)
                    return;
                // Deduplicate double press events (e.g. touch + synthesized pointer) so no timer is ever orphaned
                if (item._isDown)
                    return;
                clearItemTimers();
                item._isDown = true;
                this.box.set_child_at_index(item, this.box.get_children().length - 1);
                item.set_scale(1.2, 1.2)
                item.add_style_pseudo_class("pressed")
                let player = global.display.get_sound_player();
                if (this.settings.get_boolean("play-sound")) {
                    if (this.settings.get_string("sound-file") != "") {
                        const sound_file = Gio.File.new_for_path(this.settings.get_string("sound-file"))
                        player.play_from_file(sound_file, "tap", null)
                    } else {
                        player.play_from_theme("dialog-information", "tap", null)
                    }
                }
                if ((this.settings.get_boolean('enable-key-repeat') && item.char != null) ||
                    ["delete_btn", "backspace_btn", "up_btn", "down_btn", "left_btn", "right_btn"].some(e => item.has_style_class_name(e))) {
                    const pressTid = setTimeout(() => {
                        this._activeKeyTimers.delete(pressTid);
                        if (item.button_pressed === pressTid)
                            item.button_pressed = null;
                        if (this._kbDestroyed || !this.opened || !item._isDown)
                            return;
                        const oldModBtns = [...this.modBtns];
                        const repTid = setInterval(() => {
                            if (this._kbDestroyed || !this.opened || !item._isDown) {
                                clearInterval(repTid);
                                this._activeKeyTimers.delete(repTid);
                                if (item.button_repeat === repTid)
                                    item.button_repeat = null;
                                return;
                            }
                            if (this.settings.get_boolean("play-sound")) {
                                if (this.settings.get_string("sound-file") != "") {
                                    const sound_file = Gio.File.new_for_path(this.settings.get_string("sound-file"))
                                    player.play_from_file(sound_file, "tap", null)
                                } else {
                                    player.play_from_theme("dialog-information", "tap", null)
                                }
                            }
                            this.decideMod(item.char)

                            for (var i of oldModBtns) {
                                this.decideMod(i.char, i)
                            }
                        }, Math.max(30, this.settings.get_int("key-repeat-rate")));
                        item.button_repeat = repTid;
                        this._activeKeyTimers.add(repTid);
                    }, 750);
                    item.button_pressed = pressTid;
                    this._activeKeyTimers.add(pressTid);
                } else if (item.has_style_class_name("space_btn")) {
                    const spaceTid = setTimeout(() => {
                        this._activeKeyTimers.delete(spaceTid);
                        if (item.button_pressed === spaceTid)
                            item.button_pressed = null;
                        if (this._kbDestroyed || !this.opened || !item._isDown)
                            return;
                        let lastPos = (item.get_transformed_position()[0] + item.get_transformed_size()[0] / 2)
                        if (evType == "mouse") {
                            item.space_motion_handler = item.connect("motion_event", (actor, event) => {
                                let absX = event.get_coords()[0];
                                if (Math.abs(absX - lastPos) > 20) {
                                    if (absX > lastPos) {
                                        this.sendKey([106])
                                    } else {
                                        this.sendKey([105])
                                    }
                                    lastPos = absX
                                }
                            })
                        } else {
                            item.space_motion_handler = item.connect("touch_event", (actor, event) => {
                                if (event.type() == Clutter.EventType.TOUCH_UPDATE) {
                                    let absX = event.get_coords()[0];
                                    if (Math.abs(absX - lastPos) > 20) {
                                        if (absX > lastPos) {
                                            this.sendKey([106])
                                        } else {
                                            this.sendKey([105])
                                        }
                                        lastPos = absX
                                    }
                                }
                            })
                        }
                    }, 750);
                    item.button_pressed = spaceTid;
                    this._activeKeyTimers.add(spaceTid);
                } else {
                    item.key_pressed = true;
                    const relTid = setTimeout(() => {
                        this._activeKeyTimers.delete(relTid);
                        if (item.button_pressed === relTid)
                            item.button_pressed = null;
                        if (!this._kbDestroyed && item._isDown)
                            releaseEv();
                    }, 1000);
                    item.button_pressed = relTid;
                    this._activeKeyTimers.add(relTid);
                }
            }
            let releaseEv = () => {
                const wasDown = item._isDown;
                const hadSpaceHandler = item.space_motion_handler !== null;
                item._isDown = false;
                clearItemTimers();
                item.remove_style_pseudo_class("pressed")
                item.ease({
                    scale_x: 1,
                    scale_y: 1,
                    duration: 100,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => { try { item.set_scale(1, 1); } catch { } }
                })
                if (wasDown && !this._kbDestroyed && (item.key_pressed == true || !hadSpaceHandler)) {
                    try {
                        if (!item.char.isMod) {
                            this.decideMod(item.char)
                        } else {
                            const modButton = item;
                            this.decideMod(item.char, modButton)
                        }
                    } catch { }
                }
                item.key_pressed = false;
            }
            item.clear_actions();
            item.connect("button-press-event", () => pressEv("mouse"))
            item.connect("button-release-event", releaseEv)
            item.connect("leave-event", () => {
                if (item._isDown) {
                    item._isDown = false;
                    item.key_pressed = false;
                    clearItemTimers();
                    item.remove_style_pseudo_class("pressed");
                    try { item.set_scale(1, 1); } catch { }
                }
            })
            item.connect("touch-event", (_actor, event) => {
                const ev = event ?? Clutter.get_current_event();
                if (!ev)
                    return;
                const et = ev.type();
                if (et == Clutter.EventType.TOUCH_BEGIN) {
                    pressEv("touch")
                } else if (et == Clutter.EventType.TOUCH_END || et == Clutter.EventType.TOUCH_CANCEL) {
                    releaseEv()
                }
            })"""
    assert old_press_release in s, "pressEv/releaseEv block not found"
    s = s.replace(old_press_release, new_press_release, 1)

    old_release_all = """    releaseAllKeys() {
        this.keys.forEach(item => {
            item.key_pressed = false;"""
    new_release_all = """    releaseAllKeys() {
        if (this._activeKeyTimers) {
            for (const tid of this._activeKeyTimers) {
                clearTimeout(tid);
                clearInterval(tid);
            }
            this._activeKeyTimers.clear();
        }
        (this.keys || []).forEach(item => {
            item._isDown = false;
            item.key_pressed = false;"""
    assert old_release_all in s, "releaseAllKeys block not found"
    s = s.replace(old_release_all, new_release_all, 1)

    # 4. Replace startDragging / endDragging / motionEvent / snapMovement with rock-solid
    #    GNOME 50 Clutter 18 stage captured-event touch+mouse free-drag implementation
    idx_start = s.index("    startDragging(event, delta) {")
    idx_end = s.index("    setOpenState(percent) {", idx_start)
    new_drag_block = """    startDragging(event, delta) {
        if (!this.draggable || this._dragging)
            return Clutter.EVENT_PROPAGATE;
        this._dragging = true;
        this.delta = [delta[0], delta[1]];
        this.box.set_opacity(255);
        this.box.ease({
            opacity: 210,
            duration: 90,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => { }
        });
        const isTouch = event.type() === Clutter.EventType.TOUCH_BEGIN;
        const seq = isTouch ? event.get_event_sequence() : null;
        this._grabbedSequence = seq;
        this._dragSeqSlot = seq ? seq.get_slot() : null;

        if (this._stageDragId) {
            global.stage.disconnect(this._stageDragId);
            this._stageDragId = 0;
        }
        this._stageDragId = global.stage.connect('captured-event', (_stage, ev) => {
            if (!this._dragging)
                return Clutter.EVENT_PROPAGATE;
            const et = ev.type();
            if (this._dragSeqSlot !== null) {
                if (et === Clutter.EventType.TOUCH_UPDATE ||
                    et === Clutter.EventType.TOUCH_END ||
                    et === Clutter.EventType.TOUCH_CANCEL) {
                    const evSeq = ev.get_event_sequence();
                    if (!evSeq || evSeq.get_slot() !== this._dragSeqSlot)
                        return Clutter.EVENT_PROPAGATE;
                    if (et === Clutter.EventType.TOUCH_UPDATE)
                        return this.motionEvent(ev);
                    return this.endDragging();
                }
                return Clutter.EVENT_PROPAGATE;
            } else {
                if (et === Clutter.EventType.MOTION)
                    return this.motionEvent(ev);
                if (et === Clutter.EventType.BUTTON_RELEASE)
                    return this.endDragging();
                return Clutter.EVENT_PROPAGATE;
            }
        });

        this.emit('drag-begin');
        let [absX, absY] = event.get_coords();
        this.snapMovement(absX - this.delta[0], absY - this.delta[1]);
        return Clutter.EVENT_STOP;
    }

    endDragging() {
        if (this._stageDragId) {
            global.stage.disconnect(this._stageDragId);
            this._stageDragId = 0;
        }
        if (this._grab) {
            this._grab.dismiss();
            this._grab = null;
        }
        if (this._dragging) {
            this.box.set_opacity(210);
            this.box.ease({
                opacity: 255,
                duration: 90,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => { }
            });
            this._customPos = [this.translation_x, this.translation_y];
            this._grabbedSequence = null;
            this._dragSeqSlot = null;
            this._dragging = false;
            this.delta = [];
            this.emit('drag-end');
        }
        this.draggable = false;
        return Clutter.EVENT_STOP;
    }

    motionEvent(event) {
        if (this._dragging && this.draggable) {
            let [absX, absY] = event.get_coords();
            this.snapMovement(absX - this.delta[0], absY - this.delta[1]);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    snapMovement(xPos, yPos) {
        let monitor = Main.layoutManager.monitors[currentMonitorId] ?? Main.layoutManager.primaryMonitor;
        let kbW = this.box.width || this.width;
        let kbH = this.box.height || this.height;
        let snap_px = this.settings.get_int("snap-spacing-px");

        // Relative to monitor, clamped freely inside entire screen
        let rx = Math.max(0, Math.min(monitor.width - kbW, xPos - monitor.x));
        let ry = Math.max(0, Math.min(monitor.height - kbH, yPos - monitor.y));

        // Gentle 14px magnetic snap only when very close to edges
        const magnet = 14;
        if (Math.abs(rx - snap_px) <= magnet)
            rx = snap_px;
        else if (Math.abs(rx - (monitor.width - kbW - snap_px)) <= magnet)
            rx = monitor.width - kbW - snap_px;

        if (Math.abs(ry - snap_px) <= magnet)
            ry = snap_px;
        else if (Math.abs(ry - (monitor.height - kbH - snap_px)) <= magnet)
            ry = monitor.height - kbH - snap_px;

        this.set_translation(rx + monitor.x, ry + monitor.y, 0);
    }

"""
    s = s[:idx_start] + new_drag_block + s[idx_end:]

    # 5. Remember dragged position on open() when inside monitor bounds
    old_open_pos = """            let posX = [this.settings.get_int("snap-spacing-px"), ((monitor.width * .5) - ((this.width * .5))), monitor.width - this.width - this.settings.get_int("snap-spacing-px")][(this.settings.get_int("default-snap") % 3)];
            let posY = [this.settings.get_int("snap-spacing-px"), ((monitor.height * .5) - ((this.height * .5))), monitor.height - this.height - this.settings.get_int("snap-spacing-px")][Math.floor((this.settings.get_int("default-snap") / 3))];
            if (noPrep == null) {"""
    new_open_pos = """            let posX = [this.settings.get_int("snap-spacing-px"), ((monitor.width * .5) - ((this.width * .5))), monitor.width - this.width - this.settings.get_int("snap-spacing-px")][(this.settings.get_int("default-snap") % 3)];
            let posY = [this.settings.get_int("snap-spacing-px"), ((monitor.height * .5) - ((this.height * .5))), monitor.height - this.height - this.settings.get_int("snap-spacing-px")][Math.floor((this.settings.get_int("default-snap") / 3))];
            if (this._customPos && this.settings.get_boolean("enable-drag")) {
                let kbW = this.box.width || this.width;
                let kbH = this.box.height || this.height;
                posX = Math.max(0, Math.min(monitor.width - kbW, this._customPos[0] - monitor.x));
                posY = Math.max(0, Math.min(monitor.height - kbH, this._customPos[1] - monitor.y));
            }
            if (noPrep == null) {"""
    assert old_open_pos in s, "open() pos target not found"
    s = s.replace(old_open_pos, new_open_pos, 1)

    # 6. Fix moveHandle / moveHandleLeft / moveHandleRight direct drag start without St.Button/double-event conflict
    for handle_name in ("moveHandleLeft", "moveHandleRight", "moveHandle"):
        old_h = f"""            {handle_name}.connect("event", (actor, event) => {{
                if (event.type() == Clutter.EventType.BUTTON_PRESS || event.type() == Clutter.EventType.TOUCH_BEGIN) {{
                    this.draggable = this.settings.get_boolean("enable-drag");
                }}
                this.event(event, false)
            }})"""
        new_h = f"""            {handle_name}.connect("event", (actor, event) => {{
                const et = event.type();
                if ((et === Clutter.EventType.BUTTON_PRESS || et === Clutter.EventType.TOUCH_BEGIN) &&
                    this.settings.get_boolean("enable-drag")) {{
                    this.draggable = true;
                    const [absX, absY] = event.get_coords();
                    const delta = [absX - this.translation_x, absY - this.translation_y];
                    return this.startDragging(event, delta);
                }}
                return Clutter.EVENT_PROPAGATE;
            }})"""
        assert old_h in s, f"{handle_name} handler not found"
        s = s.replace(old_h, new_h, 1)

    # 7. Make vfunc_button_press_event / vfunc_touch_event accept passed event param cleanly
    old_vfuncs = """    vfunc_button_press_event() {
        this.delta = [Clutter.get_current_event().get_coords()[0] - this.translation_x, Clutter.get_current_event().get_coords()[1] - this.translation_y];
        return this.startDragging(Clutter.get_current_event(), this.delta)
    }

    vfunc_button_release_event() {
        if (this._dragging && !this._grabbedSequence) {
            return this.endDragging();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_motion_event() {
        let event = Clutter.get_current_event();
        if (this._dragging && !this._grabbedSequence) {
            this.motionEvent(event);
        }
        return Clutter.EVENT_PROPAGATE;
    }"""
    new_vfuncs = """    vfunc_button_press_event(event) {
        event = event ?? Clutter.get_current_event();
        if (!event || !this.draggable)
            return Clutter.EVENT_PROPAGATE;
        this.delta = [event.get_coords()[0] - this.translation_x, event.get_coords()[1] - this.translation_y];
        return this.startDragging(event, this.delta);
    }

    vfunc_button_release_event(_event) {
        if (this._dragging && !this._grabbedSequence)
            return this.endDragging();
        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_motion_event(event) {
        event = event ?? Clutter.get_current_event();
        if (this._dragging && !this._grabbedSequence && event)
            return this.motionEvent(event);
        return Clutter.EVENT_PROPAGATE;
    }"""
    assert old_vfuncs in s, "vfunc_button_* block not found"
    s = s.replace(old_vfuncs, new_vfuncs, 1)

    old_touch = """    vfunc_touch_event() {
        let event = Clutter.get_current_event();
        let sequence = event.get_event_sequence();

        if (!this._dragging && event.type() == Clutter.EventType.TOUCH_BEGIN) {
            this.delta = [event.get_coords()[0] - this.translation_x, event.get_coords()[1] - this.translation_y];
            this.startDragging(event, this.delta);
            return Clutter.EVENT_STOP;
        } else if (this._grabbedSequence && sequence.get_slot() === this._grabbedSequence.get_slot()) {
            if (event.type() == Clutter.EventType.TOUCH_UPDATE) {
                return this.motionEvent(event);
            } else if (event.type() == Clutter.EventType.TOUCH_END) {
                return this.endDragging();
            }
        }

        return Clutter.EVENT_PROPAGATE;
    }"""
    new_touch = """    vfunc_touch_event(event) {
        event = event ?? Clutter.get_current_event();
        if (!event)
            return Clutter.EVENT_PROPAGATE;
        let sequence = event.get_event_sequence();

        if (!this._dragging && this.draggable && event.type() == Clutter.EventType.TOUCH_BEGIN) {
            this.delta = [event.get_coords()[0] - this.translation_x, event.get_coords()[1] - this.translation_y];
            return this.startDragging(event, this.delta);
        } else if (this._grabbedSequence && sequence && sequence.get_slot() === this._grabbedSequence.get_slot()) {
            if (event.type() == Clutter.EventType.TOUCH_UPDATE)
                return this.motionEvent(event);
            else if (event.type() == Clutter.EventType.TOUCH_END || event.type() == Clutter.EventType.TOUCH_CANCEL)
                return this.endDragging();
        }

        return Clutter.EVENT_PROPAGATE;
    }"""
    assert old_touch in s, "vfunc_touch_event block not found"
    s = s.replace(old_touch, new_touch, 1)

    s = apply_gnome50_stability_fixes(s)

    open(EXT_JS, "w", encoding="utf-8").write(s)
    print(f"Patched {EXT_JS} cleanly ({len(s)} bytes)")


def _sub(s, old, new, count=1, label=""):
    found = s.count(old)
    assert found == count, f"{label or old[:60]!r}: expected {count} match(es), found {found}"
    return s.replace(old, new)


def apply_gnome50_stability_fixes(s):
    """GNOME 50 stability fixes (2027-01-02):
    - keyboard toggled/shown before (re)initialisation or after destroy -> null-object exceptions
    - Settings button: rapid/double taps left an unhandled rejected openPreferences() promise
    - Settings button fired twice on touch (touch-event + button-press) and was wired into key repeat
    - overlapping refresh() on reload / monitor change raced and dropped or duplicated the keyboard
    - unbalanced disable_unredirect()/enable_unredirect() across open/close/destroy
    - GLib.file_get_contents() returns Uint8Array on GJS 1.8x: decode before JSON.parse
    """
    fixes = [
        ("open-prefs menu",
         "            () => this.extensionObject.openPreferences());",
         "            () => this.extensionObject.openPrefs());"),
        ("toggle guard",
         "    _toggleKeyboard(instant = false) {\n        if (!this.Keyboard.opened) {",
         "    _toggleKeyboard(instant = false) {\n"
         "        if (!this.Keyboard || this.Keyboard._kbDestroyed) {\n"
         "            if (this.openBit)\n"
         "                this._pendingVisible = !this._pendingVisible;\n"
         "            return;\n"
         "        }\n"
         "        if (!this.Keyboard.opened) {"),
        ("openInterval restack",
         "            if (this.Keyboard != null) {\n"
         "                if (global.stage.key_focus == this.Keyboard && this.Keyboard.prevKeyFocus != null) {\n"
         "                    global.stage.key_focus = this.Keyboard.prevKeyFocus\n"
         "                }\n"
         "                this.Keyboard.get_parent().set_child_at_index(this.Keyboard, this.Keyboard.get_parent().get_n_children() - 1);\n"
         "                this.Keyboard.set_child_at_index(this.Keyboard.box, this.Keyboard.get_n_children() - 1);\n",
         "            if (this.Keyboard != null && !this.Keyboard._kbDestroyed) {\n"
         "                if (global.stage.key_focus == this.Keyboard && this.Keyboard.prevKeyFocus != null) {\n"
         "                    global.stage.key_focus = this.Keyboard.prevKeyFocus\n"
         "                }\n"
         "                const parent = this.Keyboard.get_parent();\n"
         "                if (this.Keyboard.visible && parent && parent.get_last_child() !== this.Keyboard)\n"
         "                    parent.set_child_above_sibling(this.Keyboard, null);\n"
         "                if (this.Keyboard.visible && this.Keyboard.get_last_child() !== this.Keyboard.box &&\n"
         "                    this.Keyboard.box.get_parent() === this.Keyboard)\n"
         "                    this.Keyboard.set_child_above_sibling(this.Keyboard.box, null);\n"),
        ("openPrefs debounce",
         "        this.openPrefs = () => { this.openPreferences() }\n",
         "        // Shell 50's openPreferences() discards the D-Bus promise.\n"
         "        // Keep our own request so a second tap cannot leave a rejected promise.\n"
         "        let busy = false;\n"
         "        let lastRequest = -Infinity;\n"
         "        this.openPrefs = async () => {\n"
         "            const now = GLib.get_monotonic_time();\n"
         "            if (!this.settings || !Main.sessionMode.allowSettings || busy ||\n"
         "                now - lastRequest < 800000)\n"
         "                return;\n"
         "            lastRequest = now;\n"
         "            busy = true;\n"
         "            try {\n"
         "                await Gio.DBus.session.call(\n"
         "                    'org.gnome.Shell.Extensions', '/org/gnome/Shell/Extensions',\n"
         "                    'org.gnome.Shell.Extensions', 'OpenExtensionPrefs',\n"
         "                    new GLib.Variant('(ssa{sv})', [this.uuid, '', {}]),\n"
         "                    null, Gio.DBusCallFlags.NONE, 10000, null);\n"
         "            } catch (error) {\n"
         "                if (!error.message.includes('Already showing a prefs dialog'))\n"
         "                    console.warn('GJS OSK preferences: ' + error.message);\n"
         "            } finally {\n"
         "                busy = false;\n"
         "            }\n"
         "        };\n"
         "        this._pendingVisible = null;\n"),
        ("layouts TextDecoder",
         "            layouts = JSON.parse(contentsL);",
         "            layouts = JSON.parse(new TextDecoder().decode(contentsL));"),
        ("refresh request token",
         "        let refresh = () => {\n            (async () => {\n",
         "        let refresh = () => {\n"
         "            if (this.waitRefresh) {\n"
         "                clearTimeout(this.waitRefresh);\n"
         "                this.waitRefresh = null;\n"
         "            }\n"
         "            if (!this.settings) return;\n"
         "            const request = {};\n"
         "            this._refreshRequest = request;\n"
         "            (async () => {\n"),
        ("drop early prevOpenState",
         "                let prevOpenState = false;\n"
         "                if (this.Keyboard != null) {\n"
         "                    prevOpenState = this.Keyboard.opened;\n"
         "                }\n"
         "                let currentMonitors",
         "                let currentMonitors"),
        ("waitRefresh timer",
         "                    this.waitRefresh = setTimeout(refresh, 1000)",
         "                    this.waitRefresh = setTimeout(() => { this.waitRefresh = null; refresh(); }, 1000)"),
        ("keycodes TextDecoder + capture state",
         "                    keycodes = JSON.parse(contents);\n\n                    if (this.Keyboard) {",
         "                    keycodes = JSON.parse(new TextDecoder().decode(contents));\n\n"
         "                    const manual = this._pendingVisible ?? this.Keyboard?.openedFromButton;\n"
         "                    const prevOpenState = this.Keyboard?.opened ?? false;\n"
         "                    if (this.Keyboard) {"),
        ("restore visibility after reload",
         "                    if (prevOpenState) {\n"
         "                        this.Keyboard.open(null, true);\n"
         "                        this.openBit.set_boolean('keyboard-visible', true);\n"
         "                    }\n"
         "                };\n"
         "                await extractKeycodes();\n"
         "                await initializeKeyboard();\n",
         "                    const restore = this._pendingVisible ?? prevOpenState;\n"
         "                    this._pendingVisible = null;\n"
         "                    if (restore) {\n"
         "                        this.Keyboard.openedFromButton = !!manual;\n"
         "                        this.Keyboard.open(null, true);\n"
         "                        this.openBit.set_boolean('keyboard-visible', true);\n"
         "                    } else if (this.openBit.get_boolean('keyboard-visible')) {\n"
         "                        this.openBit.set_boolean('keyboard-visible', false);\n"
         "                    }\n"
         "                };\n"
         "                await extractKeycodes();\n"
         "                if (this.settings && this._refreshRequest === request)\n"
         "                    await initializeKeyboard();\n"),
        ("visibility handler guard",
         "            if (shouldBeVisible !== this.Keyboard?.opened) {\n",
         "            if (!this.Keyboard || this.Keyboard._kbDestroyed) {\n"
         "                this._pendingVisible = shouldBeVisible;\n"
         "                return;\n"
         "            }\n"
         "            if (shouldBeVisible !== this.Keyboard.opened) {\n"),
        ("drop premature initial open",
         "        if (this.openBit.get_boolean('keyboard-visible') && this.Keyboard) {\n"
         "            this._openKeyboard(true);\n"
         "        }\n",
         ""),
        ("disable() cancels pending refresh",
         "    disable() {\n        this.gnomeKeyboardSettings.disconnect(",
         "    disable() {\n"
         "        this._refreshRequest = null;\n"
         "        if (this.waitRefresh) {\n"
         "            clearTimeout(this.waitRefresh);\n"
         "            this.waitRefresh = null;\n"
         "        }\n"
         "        this.gnomeKeyboardSettings.disconnect("),
        ("mark destroyed",
         "        super._init(Main.uiGroup, 'db-keyboard-content');\n",
         "        super._init(Main.uiGroup, 'db-keyboard-content');\n"
         "        this.connect('destroy', () => { this._kbDestroyed = true; });\n"),
        ("start hidden",
         "        this.add_child(this.box);\n        this.close();\n",
         "        this.add_child(this.box);\n"
         "        // Start hidden. An animated close() here can hide a freshly restored\n"
         "        // keyboard after monitor or input-source changes.\n"
         "        this.hide();\n"),
        ("destroy unredirect balance",
         "    destroy() {\n"
         "        if (major >= 48) {\n"
         "            global.display.get_compositor().enable_unredirect()\n"
         "        }\n",
         "    destroy() {\n"
         "        if (this._redirectHeld) {\n"
         "            global.display.get_compositor().enable_unredirect();\n"
         "            this._redirectHeld = false;\n"
         "        }\n"),
        ("open unredirect once",
         "    open(noPrep = null, instant = null) {\n"
         "        if (this.updateCapsLock) this.updateCapsLock()\n"
         "        if (this.updateNumLock) this.updateNumLock()\n"
         "        if (noPrep == null || !noPrep) {\n"
         "            if (major >= 48) {\n"
         "                global.display.get_compositor().disable_unredirect()\n"
         "            }\n",
         "    open(noPrep = null, instant = null) {\n"
         "        if (major >= 48 && !this._redirectHeld) {\n"
         "            global.display.get_compositor().disable_unredirect();\n"
         "            this._redirectHeld = true;\n"
         "        }\n"
         "        if (this.updateCapsLock) this.updateCapsLock()\n"
         "        if (this.updateNumLock) this.updateNumLock()\n"
         "        if (noPrep == null || !noPrep) {\n"),
        ("open second unredirect",
         "        if (noPrep == null || noPrep) {\n"
         "            if (major >= 48) {\n"
         "                global.display.get_compositor().disable_unredirect()\n"
         "            }\n",
         "        if (noPrep == null || noPrep) {\n"),
        ("close releases unredirect",
         "            onComplete: () => {\n                this.opened = false;\n                this.hide();\n",
         "            onComplete: () => {\n"
         "                this.opened = false;\n"
         "                if (this._redirectHeld) {\n"
         "                    global.display.get_compositor().enable_unredirect();\n"
         "                    this._redirectHeld = false;\n"
         "                }\n"
         "                this.hide();\n"),
    ]
    for label, old, new in fixes:
        s = _sub(s, old, new, 1, label)

    # Settings button: single native "clicked" (was touch-event + button-press -> double fire)
    s = _sub(s,
             "                settingsBtn.connect(\"button-press-event\", () => {\n"
             "                    this.settingsOpenFunction();\n"
             "                })\n"
             "                settingsBtn.connect(\"touch-event\", () => {\n"
             "                    if (Clutter.get_current_event().type() == Clutter.EventType.TOUCH_BEGIN)\n"
             "                        this.settingsOpenFunction();\n"
             "                })\n",
             "                settingsBtn.connect(\"clicked\", () => { this.settingsOpenFunction(); });\n",
             2, "settings button clicked")
    s = _sub(s,
             "            } else {\n"
             "                item.add_style_class_name(\"regular\");\n"
             "            }\n"
             "            item.set_pivot_point(0.5, 0.5)\n",
             "            } else {\n"
             "                item.add_style_class_name(\"regular\");\n"
             "            }\n"
             "            // Keep the settings button's native click; never repeat it as a typed key.\n"
             "            if (item.has_style_class_name(\"settings_btn\")) {\n"
             "                item.button_pressed = item.button_repeat = item.space_motion_handler = null;\n"
             "                return;\n"
             "            }\n"
             "            item.set_pivot_point(0.5, 0.5)\n",
             1, "settings button skips key handlers")
    s = _sub(s,
             "if (item.space_motion_handler !== null && GObject.signal_handler_is_connected(item, item.space_motion_handler)) {",
             "if (item.space_motion_handler != null && GObject.signal_handler_is_connected(item, item.space_motion_handler)) {",
             1, "space_motion_handler null/undefined")
    return s


def patch_prefs_js():
    if not os.path.exists(ORIG_PREFS_JS):
        open(ORIG_PREFS_JS, "w", encoding="utf-8").write(
            open(PREFS_JS, "r", encoding="utf-8").read()
        )
    s = open(ORIG_PREFS_JS, "r", encoding="utf-8").read()
    s = s.replace("\r\n", "\n")

    replacements = [
        (
            '        let layoutList = Object.keys(layouts);\n        for (let i = 0; i < customLayouts.length; i++) {\n            layoutList.push("Custom Layout " + (i + 1));\n        }',
            '        let layoutList = Object.keys(layouts).map(k => _(k));\n        for (let i = 0; i < customLayouts.length; i++) {\n            layoutList.push(_("Custom Layout ") + (i + 1));\n        }',
        ),
        (
            "            label: 'Keyboard Layout Editor',",
            "            label: _('Keyboard Layout Editor'),",
        ),
        (
            '            let newLayoutList = Object.keys(layouts);\n            for (let i = 0; i < customLayouts.length; i++) {\n                newLayoutList.push("Custom Layout " + (i + 1));\n            }',
            '            let newLayoutList = Object.keys(layouts).map(k => _(k));\n            for (let i = 0; i < customLayouts.length; i++) {\n                newLayoutList.push(_("Custom Layout ") + (i + 1));\n            }',
        ),
        (
            '                label: "Custom Layout " + (index + 1),',
            '                label: _("Custom Layout ") + (index + 1),',
        ),
        # GNOME 50: module-level gettext import is deprecated in prefs; bind the instance gettext
        (
            "import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';",
            "import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';",
        ),
        (
            "    fillPreferencesWindow(window) {\n",
            "    fillPreferencesWindow(window) {\n        const _ = this.gettext.bind(this);\n",
        ),
        (
            "            layouts = JSON.parse(contentsL);",
            "            layouts = JSON.parse(new TextDecoder().decode(contentsL));",
        ),
    ]

    for old, new in replacements:
        assert old in s, f"prefs.js target not found: {old!r}"
        s = s.replace(old, new, 1)

    open(PREFS_JS, "w", encoding="utf-8").write(s)
    print(f"Patched {PREFS_JS} cleanly ({len(s)} bytes)")


def patch_physical_layouts():
    if not os.path.exists(ORIG_LAYOUTS_JSON):
        open(ORIG_LAYOUTS_JSON, "w", encoding="utf-8").write(
            open(LAYOUTS_JSON, "r", encoding="utf-8").read()
        )
    layouts = json.load(open(ORIG_LAYOUTS_JSON, "r", encoding="utf-8"))

    # Authentic 68-key (65% ANSI) mechanical layout:
    # 5 rows x 16.0u exact (pure 0.5u grid multiples), 15+15+14+14+10 = 68 keys,
    # full-size inverted-T arrow keys, dedicated Del/PgUp/PgDn/End + Esc + ~/`
    layout_68 = [
        [
            {"key": "ESC"},
            {"key": "AE01"}, {"key": "AE02"}, {"key": "AE03"}, {"key": "AE04"},
            {"key": "AE05"}, {"key": "AE06"}, {"key": "AE07"}, {"key": "AE08"},
            {"key": "AE09"}, {"key": "AE10"}, {"key": "AE11"}, {"key": "AE12"},
            {"key": "BKSP", "width": 2},
            {"key": "DELE"},
        ],
        [
            {"key": "TAB", "width": 1.5},
            {"key": "AD01"}, {"key": "AD02"}, {"key": "AD03"}, {"key": "AD04"},
            {"key": "AD05"}, {"key": "AD06"}, {"key": "AD07"}, {"key": "AD08"},
            {"key": "AD09"}, {"key": "AD10"}, {"key": "AD11"}, {"key": "AD12"},
            {"key": "BKSL", "width": 1.5},
            {"key": "PGUP"},
        ],
        [
            {"key": "CAPS", "width": 2},
            {"key": "AC01"}, {"key": "AC02"}, {"key": "AC03"}, {"key": "AC04"},
            {"key": "AC05"}, {"key": "AC06"}, {"key": "AC07"}, {"key": "AC08"},
            {"key": "AC09"}, {"key": "AC10"}, {"key": "AC11"},
            {"key": "RTRN", "width": 2},
            {"key": "PGDN"},
        ],
        [
            {"key": "LFSH", "width": 2.5},
            {"key": "AB01"}, {"key": "AB02"}, {"key": "AB03"}, {"key": "AB04"},
            {"key": "AB05"}, {"key": "AB06"}, {"key": "AB07"}, {"key": "AB08"},
            {"key": "AB09"}, {"key": "AB10"},
            {"key": "RTSH", "width": 1.5},
            {"key": "UP"},
            {"key": "END"},
        ],
        [
            {"key": "LCTL", "width": 1.5},
            {"key": "LWIN"},
            {"key": "LALT", "width": 1.5},
            {"key": "SPCE", "width": 6},
            {"key": "RALT"},
            {"key": "TLDE"},
            {"key": "RCTL"},
            {"key": "LEFT"},
            {"key": "DOWN"},
            {"key": "RGHT"},
        ],
        {
            "split": False,
            "settings": True,
            "close": True,
        },
    ]

    key_count = sum(len(row) for row in layout_68[:-1])
    assert key_count == 68, f"expected 68 keys, got {key_count}"
    for r_idx, row in enumerate(layout_68[:-1]):
        w_sum = sum(k.get("width", 1) for k in row)
        assert abs(w_sum - 16.0) < 1e-6, f"row {r_idx} width={w_sum} != 16.0"

    layouts["Compact 68 US"] = layout_68
    with open(LAYOUTS_JSON, "w", encoding="utf-8") as f:
        json.dump(layouts, f, indent=2)
    print(f"Patched {LAYOUTS_JSON} with Compact 68 US ({key_count} keys, 5x16u)")


if __name__ == "__main__":
    build_mo(TRANSLATIONS, MO_PATH)
    patch_extension_js()
    patch_prefs_js()
    patch_physical_layouts()
