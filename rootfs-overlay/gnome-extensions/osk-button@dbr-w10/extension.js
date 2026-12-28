import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

export default class OskButtonExtension extends Extension {
    enable() {
        this._settings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.a11y.applications',
        });
        this._lastToggle = 0;

        this._button = new PanelMenu.Button(0.0, 'Virtual Keyboard', true);
        this._icon = new St.Icon({
            icon_name: 'input-keyboard-symbolic',
            style_class: 'system-status-icon',
        });
        this._button.add_child(this._icon);
        this._button.accessible_name = '切换虚拟键盘';

        this._clickId = this._button.connect('button-press-event', () => {
            this._toggleKeyboard();
            return Clutter.EVENT_STOP;
        });
        this._touchId = this._button.connect('touch-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.TOUCH_END) {
                this._toggleKeyboard();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        Main.panel.addToStatusArea(this.uuid, this._button, 1, 'right');
    }

    _toggleKeyboard() {
        const now = Date.now();
        if (now - this._lastToggle < 350)
            return;
        this._lastToggle = now;

        const kb = Main.keyboard;
        if (!kb)
            return;

        if (kb.visible) {
            if (kb.keyboardActor && typeof kb.keyboardActor.close === 'function')
                kb.keyboardActor.close(true);
            else
                kb.close();
        } else {
            if (!kb.keyboardActor)
                this._settings.set_boolean('screen-keyboard-enabled', true);
            const monitor = Main.layoutManager.primaryIndex;
            Main.layoutManager.keyboardIndex = monitor;
            if (kb.keyboardActor && typeof kb.keyboardActor.open === 'function')
                kb.keyboardActor.open(true);
            else
                kb.open(monitor);
        }
    }

    disable() {
        if (this._button) {
            if (this._clickId)
                this._button.disconnect(this._clickId);
            if (this._touchId)
                this._button.disconnect(this._touchId);
            this._button.destroy();
            this._button = null;
        }
        this._icon = null;
        this._settings = null;
    }
}
