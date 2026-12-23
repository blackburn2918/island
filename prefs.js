import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class IslandPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage();
        const appearanceGroup = new Adw.PreferencesGroup({
            title: 'Appearance & Behavior',
            description: 'Customize Dynamic Island look, notch mode, and live pill activities.',
        });
        page.add(appearanceGroup);

        const modeRow = new Adw.ComboRow({
            title: 'Island Shape',
            subtitle: 'Floating Dynamic Island pill or flush MacBook-style notch.',
            model: new Gtk.StringList({ strings: ['Dynamic Island Pill', 'MacBook Notch'] }),
        });
        modeRow.set_selected(settings.get_string('notch-mode') === 'notch' ? 1 : 0);
        modeRow.connect('notify::selected', row => {
            settings.set_string('notch-mode', row.get_selected() === 1 ? 'notch' : 'pill');
        });
        appearanceGroup.add(modeRow);

        const styleRow = new Adw.ComboRow({
            title: 'Surface Style',
            subtitle: 'Pure OLED black or subtle frosted dark.',
            model: new Gtk.StringList({ strings: ['OLED Black', 'Frosted Dark'] }),
        });
        styleRow.set_selected(settings.get_string('pill-style') === 'frosted' ? 1 : 0);
        styleRow.connect('notify::selected', row => {
            settings.set_string('pill-style', row.get_selected() === 1 ? 'frosted' : 'oled');
        });
        appearanceGroup.add(styleRow);

        this._addSwitch(appearanceGroup, settings, 'integrate-clock',
            'Integrate Clock in Pill', 'Display clock inside the pill (right-click opens native calendar).');
        this._addSwitch(appearanceGroup, settings, 'expand-on-hover',
            'Expand on Hover', 'Open the Dynamic Island card cleanly when hovering over the pill.');
        this._addSwitch(appearanceGroup, settings, 'show-notifications',
            'Notification Peek', 'Briefly morph the pill when notifications or phone shares arrive.');
        this._addSwitch(appearanceGroup, settings, 'show-visualizer',
            'Live Equalizer Bars', 'Show animated equalizer bars while media is playing.');
        this._addSwitch(appearanceGroup, settings, 'perf-in-pill',
            'Show Live Stats in Pill', 'Show slim CPU / GPU / RAM usage right inside the top pill.');
        this._addSwitch(appearanceGroup, settings, 'show-tokens-in-pill',
            'Show AI Tokens in Pill', 'Display live Antigravity token usage right inside the top pill (0 tokens used).');
        this._addSwitch(appearanceGroup, settings, 'hide-in-fullscreen',
            'Auto-Hide in Fullscreen', 'Hide the pill automatically when an app or game is fullscreen.');

        const widgetsGroup = new Adw.PreferencesGroup({
            title: 'Widgets & Shortcuts',
            description: 'Shortcuts: Super+I (Toggle Island) · Super+Alt+M (Toggle Mic Mute).',
        });
        page.add(widgetsGroup);

        const cityRow = new Adw.EntryRow({
            title: 'Weather City (leave empty for auto)',
            text: settings.get_string('weather-city'),
        });
        cityRow.connect('changed', row => {
            settings.set_string('weather-city', row.get_text());
        });
        widgetsGroup.add(cityRow);

        const dashRow = new Adw.EntryRow({
            title: 'Token dashboard script (optional .py path)',
            text: settings.get_string('token-dashboard-script'),
        });
        dashRow.connect('changed', row => {
            settings.set_string('token-dashboard-script', row.get_text().trim());
        });
        widgetsGroup.add(dashRow);

        window.add(page);
    }

    _addSwitch(group, settings, key, title, subtitle) {
        const row = new Adw.SwitchRow({ title, subtitle });
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
    }
}
