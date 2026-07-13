// testing.js — the gsettings-driven test harness (demo modes and frame
// captures), used to develop and verify the extension in nested headless
// shell sessions. Quarantined here so the production logic stays readable;
// harmless in normal use.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {CONTAINER_NAME} from './genie.js';

export class DemoHarness {
    constructor(settings) {
        this._settings = settings;
        this._demoTimeout = 0;
    }

    dispose() {
        if (this._demoTimeout) {
            GLib.source_remove(this._demoTimeout);
            this._demoTimeout = 0;
        }
        this._settings = null;
    }

    // Handle a demo-trigger settings change. Modes: 'run' (minimize +
    // restore the focused window), 'restore', 'snap' (screenshot to the
    // armed capture path), 'qs'/'cal' (open panel menus), 'dump' (log every
    // window's geometry state).
    handleTrigger() {
        const mode = this._settings.get_string('demo-trigger');
        if (!mode)
            return;
        this._settings.set_string('demo-trigger', '');

        if (mode === 'snap') {
            // One end-state screenshot to the armed capture path.
            const prefix = this._settings.get_string('capture-path');
            this._settings.set_string('capture-path', '');
            if (prefix)
                this.captureFrame(`${prefix}-snap.png`);
            return;
        }
        if (mode === 'dump') {
            // Log geometry state of every normal window (diagnostics).
            for (const a of global.get_window_actors()) {
                const w = a.meta_window;
                if (w.get_window_type() !== Meta.WindowType.NORMAL)
                    continue;
                const fr = w.get_frame_rect();
                const br = w.get_buffer_rect();
                const child = a.get_first_child();
                const sh = a.rwcCustomData?.shadow;
                console.log(`[macos-genie] dump "${w.get_title()}": ` +
                    `min=${w.minimized} frame=(${fr.x},${fr.y} ${fr.width}x${fr.height}) ` +
                    `buffer=(${br.x},${br.y} ${br.width}x${br.height}) ` +
                    `actor=(${a.x},${a.y} ${a.width}x${a.height}) ` +
                    `scale=(${a.scale_x.toFixed(5)},${a.scale_y.toFixed(5)}) ` +
                    `opacity=${a.opacity} visible=${a.visible} ` +
                    `child=(${child?.x},${child?.y} ${child?.width}x${child?.height}) ` +
                    `shadow=${sh ? `(${sh.x},${sh.y} ${sh.width}x${sh.height}) vis=${sh.visible}` : 'none'}`);
            }
            const leaks = global.window_group.get_children()
                .filter(c => c.name === CONTAINER_NAME).length;
            console.log(`[macos-genie] dump: ${leaks} genie container(s) on stage`);
            return;
        }
        if (mode === 'qs' || mode === 'cal') {
            // Open a panel menu (theme verification in nested test sessions).
            const area = mode === 'qs'
                ? Main.panel.statusArea.quickSettings
                : Main.panel.statusArea.dateMenu;
            area?.menu?.open(true);
            return;
        }
        if (mode === 'restore') {
            // Activate the most recently minimized normal window.
            const w = global.get_window_actors().map(a => a.meta_window)
                .find(mw => mw.minimized &&
                    mw.get_window_type() === Meta.WindowType.NORMAL);
            if (w)
                w.activate(global.get_current_time());
            return;
        }
        if (mode !== 'run')
            return;

        let window = global.display.get_focus_window();
        const usable = w => w && !w.minimized &&
            w.get_window_type() === Meta.WindowType.NORMAL && w.can_minimize();
        if (!usable(window)) {
            window = global.get_window_actors().map(a => a.meta_window)
                .find(w => usable(w) && w.showing_on_its_workspace());
        }
        if (!window) {
            console.log('[macos-genie] demo: no minimizable window found');
            return;
        }
        console.log(`[macos-genie] demo: minimizing "${window.get_title()}"`);

        window.minimize();
        const wait = this._settings.get_int('minimize-duration') + 900;
        this._demoTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
            this._demoTimeout = 0;
            window.activate(global.get_current_time());
            return GLib.SOURCE_REMOVE;
        });
    }

    // One-shot capture request armed via the capture-path setting; consumed
    // by the animation's per-frame layout to shoot at progress thresholds.
    takeCaptureRequest(reverse) {
        const prefix = this._settings.get_string('capture-path');
        if (!prefix)
            return null;
        this._settings.set_string('capture-path', ''); // one-shot
        const thresholds = reverse ? [0.6, 0.35, 0.15] : [0.55, 0.8, 0.95];
        const state = {busy: false};
        return {
            reverse,
            thresholds,
            next: 0,
            shoot: index => {
                if (state.busy)
                    return; // mutter allows one screenshot at a time
                state.busy = true;
                this.captureFrame(`${prefix}-${index}.png`, () => (state.busy = false));
            },
        };
    }

    captureFrame(path, onDone) {
        try {
            const stream = Gio.File.new_for_path(path)
                .replace(null, false, Gio.FileCreateFlags.NONE, null);
            const shooter = new Shell.Screenshot();
            shooter.screenshot(false, stream, (s, res) => {
                try {
                    s.screenshot_finish(res);
                } catch (e) {
                    console.error(`[macos-genie] capture failed: ${e.message}`);
                } finally {
                    try {
                        stream.close(null);
                    } catch {}
                    onDone?.();
                }
            });
        } catch (e) {
            console.error(`[macos-genie] capture setup failed: ${e.message}`);
            onDone?.();
        }
    }
}
