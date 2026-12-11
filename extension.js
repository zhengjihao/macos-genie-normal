// macOS Genie — the macOS minimize/restore animation for GNOME Shell,
// built from scratch.
//
// How it works:
//  * A "funnel" is defined between the window's footprint and its dock icon:
//    the two side edges are cubic Bézier S-curves (the genie's lamp mouth).
//    The taper is modulated by the leading edge's progress, so the window is
//    perfectly rectangular at rest and necks into the funnel as it departs —
//    exactly like macOS.
//  * Two edges sweep along the funnel axis: the leading edge (nearest the
//    dock) leaves first and sinks into the icon; the trailing edge follows.
//    Restore is the same field played backwards.
//  * The warp is rendered as a stack of thin clipped strips, each given a
//    per-frame projective transform (homography) that maps its slice onto an
//    exact trapezoid of the funnel — edges are continuous across strips, and
//    no offscreen effects are involved anywhere.
//  * Minimize snapshots the window's pixels and reports completion to mutter
//    IMMEDIATELY (indistinguishable from the stock animation for the client);
//    restore completes up front too and animates live clones of the
//    scale-parked actor. A watchdog guarantees cleanup either way.
//
// Code layout:
//   extension.js — this file: lifecycle + the WindowManager hooks (the only
//                  code touching Main.wm internals)
//   genie.js     — GenieManager: strips, timeline, the animation record web
//   geometry.js  — pure funnel math (no GNOME imports)
//   testing.js   — gsettings-driven demo/capture harness

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {clamp, funnelGeometry} from './geometry.js';
import {GenieManager} from './genie.js';
import {DemoHarness} from './testing.js';

export default class MacosGenieExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._manager = new GenieManager();
        this._manager.sweepLeftovers();
        this._harness = new DemoHarness(this._settings);

        this._minimizeId = global.window_manager.connect(
            'minimize', this._onMinimize.bind(this));
        this._unminimizeId = global.window_manager.connect(
            'unminimize', this._onUnminimize.bind(this));
        this._demoId = this._settings.connect(
            'changed::demo-trigger', () => this._harness.handleTrigger());
        console.log('[macos-genie] enabled, hooks connected');
    }

    disable() {
        global.window_manager.disconnect(this._minimizeId);
        global.window_manager.disconnect(this._unminimizeId);
        this._settings.disconnect(this._demoId);
        this._harness.dispose();
        this._harness = null;
        this._manager.finishAll();
        this._manager = null;
        this._settings = null;
    }

    // ---- animation hooks ---------------------------------------------------

    // Take the in-flight effect away from the shell's WindowManager: remove
    // its bookkeeping entry first so that stopping its ease does NOT emit
    // completed_* — mutter then keeps the actor mapped until we complete.
    _steal(actor, set) {
        set.delete(actor);
        actor.remove_all_transitions();
        actor.set_scale(1, 1);
        actor.set_pivot_point(0, 0);
        actor.set_opacity(255);
    }

    _onMinimize(shellwm, actor) {
        // The shell's handler ran first. If it decided not to animate
        // (animations off, skipped actor, special window), respect that.
        if (!Main.wm._minimizing.has(actor))
            return;

        this._manager.finishFor(actor);
        this._steal(actor, Main.wm._minimizing);

        // Snapshot the window's pixels into a static texture and report the
        // minimize complete IMMEDIATELY. From mutter's and the client's point
        // of view this is indistinguishable from the stock animation — no
        // long-lived "effect in progress" window during which client commits
        // (e.g. Electron repainting after a titlebar-button minimize) would
        // have their geometry sync suppressed and end up misaligned.
        let content = null;
        try {
            content = actor.paint_to_content(null);
        } catch (e) {
            console.log(`[macos-genie] snapshot unavailable (${e.message}), using live clone`);
        }

        let completed = false;
        try {
            if (content) {
                const winRect = {x: actor.x, y: actor.y, width: actor.width, height: actor.height};
                shellwm.completed_minimize(actor);
                completed = true;
                this._manager.run(actor, {
                    reverse: false,
                    duration: this._settings.get_int('minimize-duration'),
                    complete: () => {},
                    content, winRect,
                    geom: this._funnelGeometry(actor, winRect),
                    strips: this._stripCount(),
                    capture: this._harness.takeCaptureRequest(false),
                });
            } else {
                // Fallback: animate live clones of the actor; completion is
                // deferred to the end of the animation.
                const winRect = {x: actor.x, y: actor.y, width: actor.width, height: actor.height};
                this._manager.run(actor, {
                    reverse: false,
                    duration: this._settings.get_int('minimize-duration'),
                    complete: () => shellwm.completed_minimize(actor),
                    winRect,
                    geom: this._funnelGeometry(actor, winRect),
                    strips: this._stripCount(),
                    capture: this._harness.takeCaptureRequest(false),
                });
            }
        } catch (e) {
            console.error(`[macos-genie] minimize effect failed: ${e}`);
            actor.set_scale(1, 1);
            if (!completed)
                shellwm.completed_minimize(actor);
        }
    }

    _onUnminimize(shellwm, actor) {
        if (!Main.wm._unminimizing.has(actor))
            return;

        this._manager.finishFor(actor);
        this._steal(actor, Main.wm._unminimizing);
        // The shell had moved the actor to the icon; put it back where the
        // window really is (the shell's cleanup never restores position).
        const rect = actor.meta_window.get_buffer_rect();
        actor.set_position(rect.x, rect.y);
        actor.show();
        // Report completion to mutter IMMEDIATELY: while an effect is "in
        // progress" mutter suppresses actor-geometry syncing, so any frames
        // the client commits during the animation (Electron re-rendering on
        // wake, CSD frames from a titlebar-button minimize) would leave the
        // surface misaligned inside the actor — the "transparent border"
        // after restoring a window minimized via its titlebar button. The
        // genie doesn't need the effect window: it animates strips cloned
        // from the live actor, which is merely scale-parked meanwhile.
        shellwm.completed_unminimize(actor);

        try {
            const winRect = {x: actor.x, y: actor.y, width: actor.width, height: actor.height};
            this._manager.run(actor, {
                reverse: true,
                duration: this._settings.get_int('restore-duration'),
                complete: () => {},
                winRect,
                geom: this._funnelGeometry(actor, winRect),
                strips: this._stripCount(),
                capture: this._harness.takeCaptureRequest(true),
            });
        } catch (e) {
            console.error(`[macos-genie] restore effect failed: ${e}`);
            actor.set_scale(1, 1);
        }
    }

    // ---- settings/geometry resolution (read per animation, as always) ------

    _stripCount() {
        return clamp(this._settings.get_int('mesh-resolution'), 16, 192);
    }

    _funnelGeometry(actor, winRect) {
        return funnelGeometry(winRect, this._iconRect(actor.meta_window), {
            curvature: this._settings.get_double('curvature'),
            absorb: this._settings.get_double('absorb-depth'),
            leadFrac: this._settings.get_double('lead-fraction'),
            trailFrac: this._settings.get_double('trail-fraction'),
            tailFade: this._settings.get_double('tail-fade'),
        });
    }

    _iconRect(window) {
        // A centered dock can move without updating Mutter's saved icon rect.
        const docks = Main.uiGroup.get_children().filter(child =>
            child.name === 'dashtodockContainer' && child.dash?.getAppIcons);
        const dock = docks.length === 1 ? docks[0] :
            docks.find(child => child.monitorIndex === window.get_monitor());
        const liveIcon = dock?.dash.getAppIcons().find(item =>
            item.getWindows?.().includes(window));
        if (liveIcon?.mapped && liveIcon.has_allocation()) {
            const [x, y] = liveIcon.get_transformed_position();
            const [width, height] = liveIcon.get_transformed_size();
            if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0)
                return {x, y, width, height};
        }

        const [ok, icon] = window.get_icon_geometry();
        if (ok)
            return icon;
        // No dock told us where the icon is: aim at the bottom center of the
        // window's monitor.
        const monitor = Main.layoutManager.monitors[window.get_monitor()] ??
            Main.layoutManager.primaryMonitor;
        return {
            x: monitor.x + monitor.width / 2 - 32,
            y: monitor.y + monitor.height - 12,
            width: 64,
            height: 12,
        };
    }
}
