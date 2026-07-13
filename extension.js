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
//  * The warp is rendered as a stack of thin clipped Clutter.Clone strips of
//    the real window. Each strip gets a per-frame projective transform
//    (homography) that maps its slice onto an exact trapezoid of the funnel,
//    so edges are continuous across strips — no stair-stepping. No offscreen
//    effects are involved anywhere, which sidesteps mutter's offscreen
//    nesting quirks and keeps foreign per-window effects (rounded corners…)
//    visible inside the strips.
//  * We "steal" the in-flight effect from the shell's WindowManager (drop its
//    bookkeeping entry, stop its ease) so completed_minimize/unminimize is
//    NOT emitted early — mutter keeps the real actor alive during the genie.
//    The real actor is parked at a microscopic scale meanwhile (clones ignore
//    source transforms; mutter never rewrites scale, unlike opacity), and a
//    watchdog guarantees completion + cleanup even if the timeline stalls.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const CONTAINER_NAME = 'macos-genie-strips';

// Funnel axis: which screen edge the dock icon sits on.
const Side = {BOTTOM: 0, TOP: 1, RIGHT: 2, LEFT: 3};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = t => t * t * (3 - 2 * t); // smoothstep

// Cubic Bézier through (0, c1, c2, 1) — shapes the funnel's side curves.
function sideCurve(t, c1, c2) {
    const mt = 1 - t;
    return 3 * mt * mt * t * c1 + 3 * mt * t * t * c2 + t * t * t;
}

// 3x3 matrix multiply, column-vector convention (M·[x,y,1]).
function mul3(A, B) {
    const R = new Array(9);
    for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
            R[3 * r + c] =
                A[3 * r] * B[c] + A[3 * r + 1] * B[3 + c] + A[3 * r + 2] * B[6 + c];
        }
    }
    return R;
}

// Local <-> funnel coordinate transforms per dock side (all linear).
const LOCAL_TO_FUNNEL = {
    [Side.BOTTOM]: [1, 0, 0,  0, 1, 0,  0, 0, 1],
    [Side.TOP]:    [1, 0, 0,  0, -1, 0,  0, 0, 1],
    [Side.RIGHT]:  [0, 1, 0,  1, 0, 0,  0, 0, 1],
    [Side.LEFT]:   [0, 1, 0,  -1, 0, 0,  0, 0, 1],
};
const FUNNEL_TO_LOCAL = {
    [Side.BOTTOM]: [1, 0, 0,  0, 1, 0,  0, 0, 1],
    [Side.TOP]:    [1, 0, 0,  0, -1, 0,  0, 0, 1],
    [Side.RIGHT]:  [0, 1, 0,  1, 0, 0,  0, 0, 1],
    [Side.LEFT]:   [0, -1, 0,  1, 0, 0,  0, 0, 1],
};

export default class MacosGenieExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._animations = new Map(); // actor -> record
        this._demoTimeout = 0;

        // Heal any strip containers a crashed previous instance left behind.
        for (const child of global.window_group.get_children()) {
            if (child.name === CONTAINER_NAME)
                child.destroy();
        }

        this._minimizeId = global.window_manager.connect(
            'minimize', this._onMinimize.bind(this));
        this._unminimizeId = global.window_manager.connect(
            'unminimize', this._onUnminimize.bind(this));
        this._demoId = this._settings.connect(
            'changed::demo-trigger', () => this._maybeRunDemo());
        console.log('[macos-genie] enabled, hooks connected');
    }

    disable() {
        global.window_manager.disconnect(this._minimizeId);
        global.window_manager.disconnect(this._unminimizeId);
        this._settings.disconnect(this._demoId);
        if (this._demoTimeout) {
            GLib.source_remove(this._demoTimeout);
            this._demoTimeout = 0;
        }
        for (const record of [...this._animations.values()])
            record.finish();
        this._animations.clear();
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

        this._finishAnimationsFor(actor);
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
                this._runGenie(actor, {
                    reverse: false,
                    duration: this._settings.get_int('minimize-duration'),
                    complete: () => {},
                    content, winRect,
                });
            } else {
                // Fallback: animate live clones of the actor; completion is
                // deferred to the end of the animation.
                this._runGenie(actor, {
                    reverse: false,
                    duration: this._settings.get_int('minimize-duration'),
                    complete: () => shellwm.completed_minimize(actor),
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

        this._finishAnimationsFor(actor);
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
            this._runGenie(actor, {
                reverse: true,
                duration: this._settings.get_int('restore-duration'),
                complete: () => {},
            });
        } catch (e) {
            console.error(`[macos-genie] restore effect failed: ${e}`);
            actor.set_scale(1, 1);
        }
    }

    _runGenie(actor, {reverse, duration, complete, content = null, winRect = null}) {
        const icon = this._iconRect(actor.meta_window);
        winRect ??= {x: actor.x, y: actor.y, width: actor.width, height: actor.height};
        const g = this._funnelGeometry(winRect, icon);

        // Container at the window's origin; strip coordinates are window-local.
        const container = new Clutter.Actor({
            name: CONTAINER_NAME,
            x: winRect.x, y: winRect.y,
            width: winRect.width, height: winRect.height,
        });

        // Slice the window into strips along the funnel axis. Each strip is a
        // full clone of the window clipped to its slice; per frame it gets a
        // projective transform mapping the slice onto its funnel trapezoid.
        // Slices overlap by a pixel so rounding never opens seams.
        const N = clamp(this._settings.get_int('mesh-resolution'), 16, 192);
        const toF = LOCAL_TO_FUNNEL[g.side];
        const fromF = FUNNEL_TO_LOCAL[g.side];
        const Ws = g.wa1 - g.wa0;
        const Bs = (g.wb1 - g.wb0) / N;
        const strips = [];
        for (let i = 0; i < N; i++) {
            // Static snapshot mode: plain actors sharing one texture content.
            // Live mode: clones of the (scale-parked) real actor.
            const clone = content
                ? new Clutter.Actor({width: winRect.width, height: winRect.height})
                : new Clutter.Clone({
                    source: actor,
                    width: winRect.width, height: winRect.height,
                });
            if (content)
                clone.set_content(content);
            const sb0 = g.wb0 + i * Bs;
            const sb1 = sb0 + Bs;
            const clip = this._funnelRectToLocal(g, g.wa0, g.wa1, sb0,
                sb1 + (i < N - 1 ? 1 : 0));
            clone.set_clip(clip.x, clip.y, clip.w, clip.h);
            container.add_child(clone);
            strips.push({
                clone,
                v0: i / N,
                v1: (i + 1) / N,
                // Static per strip: local -> normalized slice coords (u,v).
                pre: mul3([
                    1 / Ws, 0, -g.wa0 / Ws,
                    0, 1 / Bs, -sb0 / Bs,
                    0, 0, 1,
                ], toF),
                mat: new Graphene.Matrix(),
                floats: new Array(16).fill(0),
            });
        }

        global.window_group.add_child(container);
        let foreignShadow = null;
        let shadowWasVisible = false;
        if (!content) {
            // Live mode: park the real actor at a microscopic scale — clones
            // ignore source transforms, so the strips still paint it, while
            // the window itself (and its shadow, which rounded-corner
            // extensions bind to our scale) disappears from the stage. Unlike
            // opacity, mutter never rewrites scale behind our back.
            actor.set_scale(1e-5, 1e-5);
            // Belt and braces for rounded-window-corners' companion shadow.
            foreignShadow = actor.rwcCustomData?.shadow ?? null;
            shadowWasVisible = foreignShadow?.visible ?? false;
            if (foreignShadow)
                foreignShadow.visible = false;
        }

        const capture = this._takeCaptureRequest(reverse);
        let layoutErrorLogged = false;
        const layout = p => {
            try {
                this._layoutStrips(g, strips, p);
                // Absorb: fade the last sliver as it sinks into the icon.
                if (g.tailFade > 0) {
                    const fadeStart = 1 - g.tailFade;
                    const f = p <= fadeStart ? 1 : 1 - (p - fadeStart) / g.tailFade;
                    container.set_opacity(Math.round(255 * clamp(f, 0, 1)));
                }
                if (capture) {
                    const passed = t => capture.reverse ? p <= t : p >= t;
                    while (capture.next < capture.thresholds.length &&
                           passed(capture.thresholds[capture.next])) {
                        capture.shoot(capture.next);
                        capture.next++;
                    }
                }
            } catch (e) {
                if (!layoutErrorLogged) {
                    layoutErrorLogged = true;
                    console.error(`[macos-genie] layout failed: ${e}`);
                }
            }
        };
        layout(reverse ? 1 : 0);

        const timeline = new Clutter.Timeline({
            actor: container,
            duration,
            progress_mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
        });
        const record = {actor, done: false, actorGone: false, containerGone: false};
        record.finish = () => {
            if (record.done)
                return;
            record.done = true;
            this._animations.delete(actor);
            timeline.stop();
            if (record.watchdogId) {
                GLib.source_remove(record.watchdogId);
                record.watchdogId = 0;
            }
            if (record.destroyId && !record.actorGone)
                actor.disconnect(record.destroyId);
            if (record.containerDestroyId && !record.containerGone)
                container.disconnect(record.containerDestroyId);
            if (!record.actorGone) {
                actor.set_scale(1, 1);
                actor.set_opacity(255);
                if (foreignShadow && shadowWasVisible) {
                    // Its `visible` binding to the actor takes over from here
                    // (the actor is hidden by mutter right after a minimize).
                    foreignShadow.visible = true;
                }
                // Tell mutter the effect is over: it hides (minimize) or
                // keeps showing (unminimize) the real actor from here on.
                try {
                    complete();
                } catch (e) {
                    console.error(`[macos-genie] completing effect failed: ${e}`);
                }
            }
            if (!record.containerGone)
                container.destroy();
        };
        record.destroyId = actor.connect('destroy', () => {
            // Window closed mid-animation: mutter cleans up the effect state
            // itself on destroy — do not touch the dying actor.
            record.actorGone = true;
            record.finish();
        });
        record.containerDestroyId = container.connect('destroy', () => {
            record.containerGone = true;
            record.finish();
        });
        // If the timeline ever stalls (frame clock hiccups, actor unmapped by
        // a workspace switch, …) this still completes the effect and cleans
        // up — leaked overlays would otherwise linger on screen forever.
        record.watchdogId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, duration + 500, () => {
                record.watchdogId = 0;
                record.finish();
                return GLib.SOURCE_REMOVE;
            });
        this._animations.set(actor, record);

        timeline.connect('new-frame', () => {
            const p = timeline.get_progress();
            layout(reverse ? 1 - p : p);
        });
        timeline.connect('completed', () => record.finish());
        timeline.start();
    }

    // Position every strip: compute the funnel trapezoid for its slice and
    // set a projective transform mapping slice -> trapezoid. Corners match
    // exactly between neighbours, so the outline is continuous.
    _layoutStrips(g, strips, p) {
        // The two sweeping edges. The leading edge (window edge nearest the
        // dock) arrives inside the icon at p = leadFrac; the trailing edge
        // departs at p = trailFrac and arrives at p = 1.
        const sLead = smooth(clamp(p / g.leadFrac, 0, 1));
        const sTrail = smooth(clamp((p - g.trailFrac) / (1 - g.trailFrac), 0, 1));
        const bLead = lerp(g.wb1, g.bEnd, sLead);
        const bTrail = lerp(g.wb0, g.bEnd, sTrail);

        // Funnel half-width factor at position b, tapered in by the leading
        // edge's own progress so the window is exactly rectangular at rest.
        const widthAt = b => {
            const tau = clamp((b - g.wb0) / g.funnelDepth, 0, 1);
            const c = sideCurve(tau, g.c1, g.c2) * sLead;
            return [lerp(g.wa0, g.ia0, c), lerp(g.wa1, g.ia1, c)];
        };

        const fromF = FUNNEL_TO_LOCAL[g.side];
        for (const s of strips) {
            const b0 = lerp(bTrail, bLead, s.v0);
            const b1 = lerp(bTrail, bLead, s.v1);
            const [aL0, aR0] = widthAt(b0);
            const [aL1, aR1] = widthAt(b1);

            // Homography in normalized slice coords (u,v) -> funnel coords,
            // exact at all four corners (top/bottom edges stay parallel).
            const w0 = Math.max(aR0 - aL0, 0.01);
            const w1 = Math.max(aR1 - aL1, 0.01);
            const h = w0 / w1 - 1;
            const H = [
                w0, aL1 * (1 + h) - aL0, aL0,
                0, b1 * (1 + h) - b0, b0,
                0, h, 1,
            ];

            const M = mul3(fromF, mul3(H, s.pre));
            // Column-vector 3x3 -> graphene 4x4 (row-vector), z untouched.
            const f = s.floats;
            f[0] = M[0]; f[1] = M[3]; f[3] = M[6];
            f[4] = M[1]; f[5] = M[4]; f[7] = M[7];
            f[10] = 1;
            f[12] = M[2]; f[13] = M[5]; f[15] = M[8];
            s.mat.init_from_float(f);
            s.clone.set_transform(s.mat);
        }
    }

    _finishAnimationsFor(actor) {
        this._animations.get(actor)?.finish();
    }

    // ---- geometry ----------------------------------------------------------

    _iconRect(window) {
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

    // Build the static funnel field, in window-local coordinates.
    _funnelGeometry(win, icon) {
        // Dock side = dominant direction from the window center to the icon.
        const dx = icon.x + icon.width / 2 - (win.x + win.width / 2);
        const dy = icon.y + icon.height / 2 - (win.y + win.height / 2);
        let side;
        if (Math.abs(dy) >= Math.abs(dx))
            side = dy >= 0 ? Side.BOTTOM : Side.TOP;
        else
            side = dx >= 0 ? Side.RIGHT : Side.LEFT;

        // Transform a window-local rect into funnel coords (a across, b toward
        // the dock), returning [a0, a1, b0, b1].
        const toFunnel = (x, y, w, h) => {
            switch (side) {
            case Side.BOTTOM: return [x, x + w, y, y + h];
            case Side.TOP:    return [x, x + w, -(y + h), -y];
            case Side.RIGHT:  return [y, y + h, x, x + w];
            default:          return [y, y + h, -(x + w), -x]; // LEFT
            }
        };

        const [wa0, wa1, wb0, wb1] = toFunnel(0, 0, win.width, win.height);
        const [ia0, ia1, ib0, ib1] = toFunnel(
            icon.x - win.x, icon.y - win.y, icon.width, icon.height);

        const curvature = this._settings.get_double('curvature');
        const absorb = this._settings.get_double('absorb-depth');
        return {
            side,
            wa0, wa1, wb0, wb1,
            ia0, ia1,
            ib: ib0,
            funnelDepth: Math.max(1, ib0 - wb0),
            bEnd: ib0 + absorb * Math.max(0, ib1 - ib0),
            // Funnel profile. At 0: a gentle S (macOS genie — eases out near
            // the icon). At 1: exactly τ² (c1=0, c2=1/3), KWin magic lamp's
            // quadratic convergence — edges hug the window near the top and
            // sweep inward ever faster toward the mouth, gathering to a point.
            c1: 0.15 * (1 - curvature),
            c2: lerp(0.85, 1 / 3, curvature),
            leadFrac: this._settings.get_double('lead-fraction'),
            trailFrac: this._settings.get_double('trail-fraction'),
            tailFade: this._settings.get_double('tail-fade'),
        };
    }

    // Convert a funnel-coords rect (a0..a1 × b0..b1) into a window-local rect.
    _funnelRectToLocal(g, a0, a1, b0, b1) {
        let x0, y0, x1, y1;
        switch (g.side) {
        case Side.BOTTOM: [x0, x1, y0, y1] = [a0, a1, b0, b1]; break;
        case Side.TOP:    [x0, x1, y0, y1] = [a0, a1, -b1, -b0]; break;
        case Side.RIGHT:  [x0, x1, y0, y1] = [b0, b1, a0, a1]; break;
        default:          [x0, x1, y0, y1] = [-b1, -b0, a0, a1]; break; // LEFT
        }
        return {x: x0, y: y0, w: Math.max(x1 - x0, 1e-4), h: Math.max(y1 - y0, 1e-4)};
    }

    // ---- testing hooks (driven via gsettings; harmless in normal use) ------

    _maybeRunDemo() {
        const mode = this._settings.get_string('demo-trigger');
        if (!mode)
            return;
        this._settings.set_string('demo-trigger', '');

        if (mode === 'snap') {
            // One end-state screenshot to the armed capture path.
            const prefix = this._settings.get_string('capture-path');
            this._settings.set_string('capture-path', '');
            if (prefix)
                this._captureFrame(`${prefix}-snap.png`);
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

    _takeCaptureRequest(reverse) {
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
                this._captureFrame(`${prefix}-${index}.png`, () => (state.busy = false));
            },
        };
    }

    _captureFrame(path, onDone) {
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
