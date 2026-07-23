# macOS Genie

The macOS minimize/restore animation for GNOME Shell, built from scratch:
windows pour into their dock icon through a curved funnel and stream back out
on restore.

- **Real genie geometry** — a funnel field between the window and its dock
  icon (from the dock's icon geometry, e.g. Ubuntu Dock / Dash to Dock), with
  cubic-Bézier side curves and the two-phase macOS motion: the leading edge
  sweeps into the icon while the trailing edge holds, then follows. The taper
  is modulated by the leading edge's progress, so the window is perfectly
  rectangular at rest and necks in as it departs.
- **One knob morphs the personality** — `curvature 0` is the gentle macOS
  S-curve, `1` is KWin magic lamp's exact quadratic (τ²) gather; anything in
  between blends the two.
- **Renders as projective strips** — the warp is a stack of thin clipped
  clones, each given a per-frame homography onto an exact trapezoid of the
  funnel. Edges are mathematically continuous (no stair-stepping), and no
  offscreen effects are involved, which keeps rounded-corner shaders and other
  per-window effects working inside the animation.
- **Compositor-friendly** — minimize snapshots the window and reports
  completion to mutter immediately (indistinguishable from the stock
  animation for the client — no geometry-sync suppression); restore completes
  up front too and animates a scale-parked live actor. A watchdog guarantees
  cleanup even if a frame clock stalls.
- Works with all four dock positions, multi-monitor, window close/spam during
  animation, and falls back to the bottom-center of the monitor when no dock
  provides icon geometry.

Tested on GNOME Shell 50 (Ubuntu 26.04, Wayland).

## Install

```sh
git clone <this-repo> && cd macos-genie
./install.sh          # copies to ~/.local/share/gnome-shell/extensions, compiles schemas, enables
```

Then **log out and back in** (on Wayland the shell only discovers new
extensions at login).

`./install.sh --uninstall` removes it.

## Settings

Open via the Extensions app, or `gnome-extensions prefs macos-genie@thuongvo.dev`.

| Setting | Default | Meaning |
| ------- | ------- | ------- |
| Minimize duration | 560 ms | macOS ≈ 550 |
| Restore duration | 480 ms | |
| Curvature | 0.85 | 0 = macOS S-curve, 1 = KDE magic-lamp gather |
| Leading edge arrival | 0.58 | when the near edge reaches the icon |
| Trailing edge departure | 0.38 | when the far edge starts to move |
| Absorb depth | 0.6 | how deep into the icon the window sinks |
| Mesh resolution | 128 | strips along the funnel (smoothness) |

Settings are read per-animation — changes apply to the next minimize, no
reload needed. **Restore Default Settings** at the bottom of the prefs resets
everything.

## Development / testing hooks

The gsettings keys `demo-trigger` and `capture-path` drive a self-test
harness (used to develop the extension in a nested `gnome-shell --headless`
session): `demo-trigger` accepts `run` (minimize + restore the focused
window), `restore`, `snap` (screenshot to `capture-path`), `qs` / `cal`
(open panel menus), and `dump` (log every window's geometry state to the
journal). Harmless in normal use.

## Code layout

- `extension.js` — lifecycle and the WindowManager hooks (the only code that
  touches `Main.wm` internals); resolves settings/geometry per animation.
- `genie.js` — `GenieManager`: strip construction, the timeline, and the
  animation record lifecycle (finish idempotence, watchdog, destroy handlers).
- `geometry.js` — the funnel math; pure functions, no GNOME imports.
- `testing.js` — the gsettings-driven demo/capture harness.

## Compatibility notes

- Plays nicely with rounded-window-corners@fxgn: its shadow actor is hidden
  during the flight and its corner shader keeps working (strips clone the
  final window pixels).
- The shell's own minimize animation is taken over surgically per-window
  (no global monkey-patching); disabling the extension restores stock
  behavior immediately.

## License

GPL-2.0-or-later.

## Companion: rounded-window-corners Electron fix

If you also run `rounded-window-corners@fxgn`, Electron/Chromium apps show a
1–2px border / offset on the right–bottom **after restoring from the app's own
titlebar minimize button** (not from a dock-icon minimize). Cause: the app
re-establishes its client-side shadow margin on restore, changing the buffer
rect without a frame size-change, so the extension's rounded-corner clip goes
stale. `patch-rounded-corners.mjs` adds a delayed clip-recompute to the
extension (idempotent; re-run after the extension updates, then log out/in):

```sh
node patch-rounded-corners.mjs
```
