import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class MacosGeniePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        window.add(page);

        const timing = new Adw.PreferencesGroup({title: 'Timing'});
        page.add(timing);
        timing.add(this._spinRow(settings, 'minimize-duration',
            'Minimize duration', 'Milliseconds (macOS ≈ 550)', 100, 3000, 20));
        timing.add(this._spinRow(settings, 'restore-duration',
            'Restore duration', 'Milliseconds', 100, 3000, 20));

        const shape = new Adw.PreferencesGroup({
            title: 'Genie shape',
            description: 'How the window pours into its dock icon',
        });
        page.add(shape);
        shape.add(this._scaleRow(settings, 'curvature',
            'Curvature', '0 = gentle macOS S-curve, 1 = KDE magic-lamp gather'));
        shape.add(this._scaleRow(settings, 'lead-fraction',
            'Leading edge arrival', 'When the near edge reaches the icon'));
        shape.add(this._scaleRow(settings, 'trail-fraction',
            'Trailing edge departure', 'When the far edge starts to move'));
        shape.add(this._scaleRow(settings, 'absorb-depth',
            'Absorb depth', 'How deep into the icon the window sinks'));
        shape.add(this._spinRow(settings, 'mesh-resolution',
            'Mesh resolution', 'Strips along the funnel (smoothness)', 16, 192, 8));

        const maintenance = new Adw.PreferencesGroup();
        page.add(maintenance);
        const resetRow = new Adw.ButtonRow({title: 'Restore Default Settings'});
        resetRow.add_css_class('destructive-action');
        resetRow.connect('activated', () => {
            for (const key of [
                'minimize-duration', 'restore-duration', 'curvature',
                'lead-fraction', 'trail-fraction', 'absorb-depth',
                'tail-fade', 'mesh-resolution',
            ])
                settings.reset(key);
        });
        maintenance.add(resetRow);
    }

    _spinRow(settings, key, title, subtitle, lower, upper, step) {
        const row = new Adw.SpinRow({
            title, subtitle,
            adjustment: new Gtk.Adjustment({lower, upper, step_increment: step}),
        });
        settings.bind(key, row, 'value', 0 /* Gio.SettingsBindFlags.DEFAULT */);
        return row;
    }

    _scaleRow(settings, key, title, subtitle) {
        const range = settings.get_range(key).deep_unpack()[1].deep_unpack();
        const scale = new Gtk.Scale({
            orientation: Gtk.Orientation.HORIZONTAL,
            adjustment: new Gtk.Adjustment({
                lower: range[0], upper: range[1], step_increment: 0.01,
            }),
            digits: 2,
            draw_value: true,
            hexpand: true,
            valign: Gtk.Align.CENTER,
        });
        settings.bind(key, scale.adjustment, 'value', 0);
        const row = new Adw.ActionRow({title, subtitle});
        row.add_suffix(scale);
        scale.set_size_request(220, -1);
        return row;
    }
}
