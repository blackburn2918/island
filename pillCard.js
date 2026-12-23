import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Slider } from 'resource:///org/gnome/shell/ui/slider.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

import { LyricsFetcher } from './mprisManager.js';
import { ShareServer } from './shareServer.js';
import { formatSpeedBps } from './systemMonitor.js';
import { formatCompactTokens } from './tokenMonitor.js';

const DASHBOARD_URL = 'http://127.0.0.1:8765';
const DASHBOARD_PORT = 8765;
const TOKEN_PILL_MODES = ['5h', 'today', 'all'];

const OPEN_DURATION_MS = 210;
const CLOSE_DURATION_MS = 150;
const PROGRESS_TICK_MS = 500;
const EQUALIZER_TICK_MS = 170;
const STATS_TICK_SEC = 2;
const WEATHER_DEBOUNCE_MS = 900;

const TABS = [
    { id: 'home', label: 'Home' },
    { id: 'shelf', label: 'Shelf' },
    { id: 'stats', label: 'Stats' },
    { id: 'tools', label: 'Tools' },
];

function formatDurationUs(us) {
    if (!Number.isFinite(us) || us <= 0)
        return '0:00';
    const totalSec = Math.floor(us / 1_000_000);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const secStr = String(secs).padStart(2, '0');
    if (hrs > 0)
        return `${hrs}:${String(mins).padStart(2, '0')}:${secStr}`;
    return `${mins}:${secStr}`;
}

export function formatCountdownSec(totalSec) {
    const clamped = Math.max(0, Math.floor(totalSec));
    const mins = Math.floor(clamped / 60);
    const secs = clamped % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function makeCoverGIcon(coverUrl, fallbackName = 'audio-x-generic-symbolic') {
    if (coverUrl && (coverUrl.startsWith('file://') ||
        coverUrl.startsWith('http://') ||
        coverUrl.startsWith('https://'))) {
        try {
            return new Gio.FileIcon({ file: Gio.File.new_for_uri(coverUrl) });
        } catch {
            // Fall through to themed icon
        }
    }
    return new Gio.ThemedIcon({ name: fallbackName });
}

export const EqualizerBars = GObject.registerClass(
class EqualizerBars extends St.BoxLayout {
    _init(compact = false) {
        super._init({
            style_class: compact ? 'island-eq island-eq-compact' : 'island-eq',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._compact = compact;
        this._bars = [];
        this._tickId = 0;
        this._active = false;
        this._phase = 0;

        const heights = compact ? [6, 11, 8] : [8, 14, 10];
        for (const h of heights) {
            const bar = new St.Widget({
                style_class: 'island-eq-bar',
                y_align: Clutter.ActorAlign.END,
                height: h,
            });
            this.add_child(bar);
            this._bars.push(bar);
        }

        this.connect('destroy', () => this.stop());
    }

    setActive(active) {
        if (this._active === active)
            return;
        this._active = active;
        if (active)
            this._start();
        else
            this.stop();
    }

    _start() {
        if (this._tickId)
            return;
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, EQUALIZER_TICK_MS, () => {
            if (!this._active) {
                this._tickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._phase = (this._phase + 1) % 6;
            const pattern = this._compact
                ? [
                    [5, 11, 7],
                    [10, 6, 12],
                    [7, 12, 5],
                    [12, 8, 9],
                    [6, 10, 12],
                    [9, 5, 8],
                ][this._phase]
                : [
                    [6, 15, 9],
                    [13, 7, 16],
                    [8, 16, 6],
                    [15, 10, 12],
                    [7, 13, 15],
                    [12, 6, 10],
                ][this._phase];

            for (let i = 0; i < this._bars.length; i++)
                this._bars[i].height = pattern[i];

            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        this._active = false;
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        const resting = this._compact ? [4, 7, 5] : [5, 8, 6];
        for (let i = 0; i < this._bars.length; i++)
            this._bars[i].height = resting[i];
    }
});

export const IslandCard = GObject.registerClass({
    Signals: {
        'calendar-requested': {},
        'prefs-requested': {},
        'close-requested': {},
        'mic-toggle-requested': {},
        'peek-requested': { param_types: [GObject.TYPE_STRING, GObject.TYPE_STRING, GObject.TYPE_STRING] },
        'timer-start': { param_types: [GObject.TYPE_INT] },
        'timer-toggle': {},
        'timer-add-minute': {},
        'timer-reset': {},
    },
}, class IslandCard extends St.Widget {
    _init({ mpris, coverCache, clipboard, metrics, weather, settings, extensionDir }) {
        super._init({
            style_class: 'island-card',
            reactive: false,
            visible: false,
            opacity: 0,
            layout_manager: new Clutter.BinLayout(),
        });

        this._mpris = mpris;
        this._coverCache = coverCache;
        this._clipboard = clipboard;
        this._metrics = metrics;
        this._weather = weather;
        this._settings = settings;
        this._extensionDir = extensionDir;

        this._lyricsFetcher = new LyricsFetcher();
        this._lyricsOpen = false;
        this._lyricsTrackKey = '';
        this._lyricsData = { synced: [], plain: '' };

        this._isOpen = false;
        this._activeTab = 'home';
        this._progressTickId = 0;
        this._statsTickId = 0;
        this._seeking = false;
        this._updatingSeek = false;
        this._updatingVolume = false;
        this._updatingBright = false;
        this._activeSink = null;
        this._activeSource = null;
        this._brightScale = null;
        this._lastCoverUrl = '';
        this._timerState = { active: false, running: false, remainingSec: 0 };

        this._shelfFiles = [];
        this._share = null;
        this._weatherDebounceId = 0;
        this._pickedHex = '';
        this._tokenDetailsOpen = false;
        this._tokenSnap = null;

        this.set_pivot_point(0.5, 0.0);

        this._notifSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.notifications' });
        this._colorSettings = new Gio.Settings({ schema_id: 'org.gnome.settings-daemon.plugins.color' });
        this._mixer = Volume.getMixerControl();

        this._buildUI();
        this._bindSignals();
        this._syncAppearance();
        this._syncDnd();
        this._syncNightLight();
        this._syncWifiState();
        this._syncAudioStreams();
        this._syncBrightnessScale();
        this._rebuildClipboardList();
        this._rebuildWebApps();
        this.refreshMedia();
    }

    _makeIconButton(iconName, styleClass, onClick) {
        const btn = new St.Button({
            style_class: styleClass,
            reactive: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        btn.set_child(new St.Icon({
            icon_name: iconName,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        btn.connect('clicked', onClick);
        return btn;
    }

    _makeChipToggle(iconName, labelText, onClick) {
        const btn = new St.Button({
            style_class: 'island-action-chip',
            reactive: true,
            can_focus: true,
            x_expand: true,
        });
        const box = new St.BoxLayout({
            style_class: 'island-action-chip-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const icon = new St.Icon({
            icon_name: iconName,
            style_class: 'island-action-chip-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text: labelText,
            style_class: 'island-action-chip-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(icon);
        box.add_child(label);
        btn.set_child(box);
        btn.connect('clicked', onClick);
        return { btn, icon, label };
    }

    _buildUI() {
        this._root = new St.BoxLayout({
            style_class: 'island-card-inner',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this.add_child(this._root);

        // Header
        const header = new St.BoxLayout({ style_class: 'island-header', x_expand: true });
        this._root.add_child(header);

        this._dateLabel = new St.Label({
            style_class: 'island-header-date',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._dateLabel);

        const headerBtns = new St.BoxLayout({ style_class: 'island-header-actions' });
        headerBtns.add_child(this._makeIconButton('office-calendar-symbolic', 'island-icon-btn', () => {
            this.emit('calendar-requested');
        }));
        headerBtns.add_child(this._makeIconButton('preferences-system-symbolic', 'island-icon-btn', () => {
            this.emit('prefs-requested');
        }));
        header.add_child(headerBtns);

        // Segmented Tabs
        const tabBar = new St.BoxLayout({ style_class: 'island-tabs', x_expand: true });
        this._root.add_child(tabBar);
        this._tabButtons = new Map();
        for (const tab of TABS) {
            const btn = new St.Button({
                label: tab.label,
                style_class: 'island-tab-btn',
                reactive: true,
                can_focus: true,
                x_expand: true,
            });
            btn.connect('clicked', () => this._switchTab(tab.id));
            tabBar.add_child(btn);
            this._tabButtons.set(tab.id, btn);
        }

        // Pages
        this._pages = {
            home: this._buildHomePage(),
            shelf: this._buildShelfPage(),
            stats: this._buildStatsPage(),
            tools: this._buildToolsPage(),
        };
        for (const page of Object.values(this._pages))
            this._root.add_child(page);

        this._switchTab('home');
    }

    _buildHomePage() {
        const page = new St.BoxLayout({
            style_class: 'island-page',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        // Media Card
        this._mediaBox = new St.BoxLayout({
            style_class: 'island-section island-media-section',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        page.add_child(this._mediaBox);

        this._emptyMediaRow = new St.BoxLayout({ style_class: 'island-empty-media', x_expand: true });
        this._emptyMediaRow.add_child(new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            style_class: 'island-empty-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._emptyMediaRow.add_child(new St.Label({
            text: 'Nothing Playing',
            style_class: 'island-empty-label',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._mediaBox.add_child(this._emptyMediaRow);

        this._activeMediaBox = new St.BoxLayout({
            style_class: 'island-active-media',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._mediaBox.add_child(this._activeMediaBox);

        const topMedia = new St.BoxLayout({ style_class: 'island-media-top', x_expand: true });
        this._activeMediaBox.add_child(topMedia);

        this._artBtn = new St.Button({
            style_class: 'island-art-wrap',
            reactive: true,
            can_focus: true,
            clip_to_allocation: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._artBtn.connect('clicked', () => this._mpris.activePlayer?.raise());
        this._artIcon = new St.Icon({
            style_class: 'island-art-icon',
            icon_name: 'audio-x-generic-symbolic',
        });
        this._artBtn.set_child(this._artIcon);
        topMedia.add_child(this._artBtn);

        const metaCol = new St.BoxLayout({
            style_class: 'island-meta-col',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        topMedia.add_child(metaCol);

        this._trackLabel = new St.Label({ style_class: 'island-track-title', x_align: Clutter.ActorAlign.START });
        this._trackLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        metaCol.add_child(this._trackLabel);

        this._artistLabel = new St.Label({ style_class: 'island-track-artist', x_align: Clutter.ActorAlign.START });
        this._artistLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        metaCol.add_child(this._artistLabel);

        const rightMeta = new St.BoxLayout({
            style_class: 'island-media-right',
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        topMedia.add_child(rightMeta);

        const topRightRow = new St.BoxLayout({ style_class: 'island-switcher' });
        this._eqBars = new EqualizerBars(false);
        this._lyricsBtn = new St.Button({
            label: 'Lyrics',
            style_class: 'island-chip-btn',
            reactive: true,
            can_focus: true,
        });
        this._lyricsBtn.connect('clicked', () => this._toggleLyrics());
        topRightRow.add_child(this._eqBars);
        topRightRow.add_child(this._lyricsBtn);
        rightMeta.add_child(topRightRow);

        this._switcherBox = new St.BoxLayout({ style_class: 'island-switcher', x_align: Clutter.ActorAlign.END });
        this._switcherBox.add_child(this._makeIconButton('go-previous-symbolic', 'island-mini-btn', () => {
            this._mpris.cyclePlayer(-1);
        }));
        this._switcherBox.add_child(this._makeIconButton('go-next-symbolic', 'island-mini-btn', () => {
            this._mpris.cyclePlayer(1);
        }));
        rightMeta.add_child(this._switcherBox);

        // Live Lyrics container (collapsible)
        this._lyricsBox = new St.BoxLayout({
            style_class: 'island-lyrics-box',
            orientation: Clutter.Orientation.VERTICAL,
            visible: false,
        });
        this._lyricPrevLabel = new St.Label({ style_class: 'island-lyric-muted', x_align: Clutter.ActorAlign.CENTER });
        this._lyricPrevLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lyricCurrLabel = new St.Label({ style_class: 'island-lyric-active', x_align: Clutter.ActorAlign.CENTER });
        this._lyricCurrLabel.clutter_text.line_wrap = true;
        this._lyricNextLabel = new St.Label({ style_class: 'island-lyric-muted', x_align: Clutter.ActorAlign.CENTER });
        this._lyricNextLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lyricsBox.add_child(this._lyricPrevLabel);
        this._lyricsBox.add_child(this._lyricCurrLabel);
        this._lyricsBox.add_child(this._lyricNextLabel);
        this._activeMediaBox.add_child(this._lyricsBox);

        // Progress bar
        this._progressWrap = new St.BoxLayout({
            style_class: 'island-progress-wrap',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._activeMediaBox.add_child(this._progressWrap);

        this._seekSlider = new Slider(0);
        this._seekSlider.add_style_class_name('island-seek-slider');
        this._seekSlider.connect('drag-begin', () => { this._seeking = true; });
        this._seekSlider.connect('drag-end', () => {
            this._seeking = false;
            this._mpris.activePlayer?.seekRatio(this._seekSlider.value);
        });
        this._seekSlider.connect('notify::value', () => {
            if (!this._updatingSeek && !this._seeking)
                this._mpris.activePlayer?.seekRatio(this._seekSlider.value);
        });
        this._progressWrap.add_child(this._seekSlider);

        const timeRow = new St.BoxLayout({ style_class: 'island-time-row', x_expand: true });
        this._elapsedLabel = new St.Label({
            text: '0:00', style_class: 'island-time-label', x_expand: true, x_align: Clutter.ActorAlign.START,
        });
        this._totalLabel = new St.Label({
            text: '0:00', style_class: 'island-time-label', x_align: Clutter.ActorAlign.END,
        });
        timeRow.add_child(this._elapsedLabel);
        timeRow.add_child(this._totalLabel);
        this._progressWrap.add_child(timeRow);

        const controls = new St.BoxLayout({ style_class: 'island-transport', x_align: Clutter.ActorAlign.CENTER });
        this._prevBtn = this._makeIconButton('media-skip-backward-symbolic', 'island-transport-btn', () => {
            this._mpris.activePlayer?.previous();
        });
        this._playBtn = this._makeIconButton('media-playback-start-symbolic', 'island-play-btn', () => {
            this._mpris.activePlayer?.playPause();
        });
        this._nextBtn = this._makeIconButton('media-skip-forward-symbolic', 'island-transport-btn', () => {
            this._mpris.activePlayer?.next();
        });
        controls.add_child(this._prevBtn);
        controls.add_child(this._playBtn);
        controls.add_child(this._nextBtn);
        this._activeMediaBox.add_child(controls);

        // Focus Timer Row
        const timerRow = new St.BoxLayout({ style_class: 'island-section island-timer-row', x_expand: true });
        page.add_child(timerRow);

        const timerLeft = new St.BoxLayout({
            style_class: 'island-timer-left',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._timerIcon = new St.Icon({
            icon_name: 'alarm-symbolic',
            style_class: 'island-timer-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._timerText = new St.Label({
            text: 'Focus',
            style_class: 'island-timer-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        timerLeft.add_child(this._timerIcon);
        timerLeft.add_child(this._timerText);
        timerRow.add_child(timerLeft);

        this._timerIdleBtns = new St.BoxLayout({ style_class: 'island-pill-btn-group' });
        for (const mins of [5, 15, 25]) {
            const btn = new St.Button({
                label: `${mins}m`, style_class: 'island-chip-btn', reactive: true, can_focus: true,
            });
            btn.connect('clicked', () => this.emit('timer-start', mins));
            this._timerIdleBtns.add_child(btn);
        }
        timerRow.add_child(this._timerIdleBtns);

        this._timerActiveBtns = new St.BoxLayout({ style_class: 'island-pill-btn-group', visible: false });
        this._timerToggleBtn = new St.Button({
            label: 'Pause', style_class: 'island-chip-btn island-chip-accent', reactive: true, can_focus: true,
        });
        this._timerToggleBtn.connect('clicked', () => this.emit('timer-toggle'));
        const addBtn = new St.Button({
            label: '+1m', style_class: 'island-chip-btn', reactive: true, can_focus: true,
        });
        addBtn.connect('clicked', () => this.emit('timer-add-minute'));
        const stopBtn = new St.Button({
            label: 'Stop', style_class: 'island-chip-btn', reactive: true, can_focus: true,
        });
        stopBtn.connect('clicked', () => this.emit('timer-reset'));
        this._timerActiveBtns.add_child(this._timerToggleBtn);
        this._timerActiveBtns.add_child(addBtn);
        this._timerActiveBtns.add_child(stopBtn);
        timerRow.add_child(this._timerActiveBtns);

        // Minimal AI Tokens Row (live count + click-to-reveal details)
        const tokenCard = new St.BoxLayout({
            style_class: 'island-section island-token-section',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        page.add_child(tokenCard);

        const tokenTop = new St.BoxLayout({ style_class: 'island-token-top', x_expand: true });
        tokenCard.add_child(tokenTop);

        const tokenLeft = new St.BoxLayout({
            style_class: 'island-token-left',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        tokenLeft.add_child(new St.Widget({
            style_class: 'island-pill-token-dot',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._tokenMainLabel = new St.Label({
            text: '-- tokens',
            style_class: 'island-token-main',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tokenWindowTag = new St.Label({
            text: '5h',
            style_class: 'island-token-window-tag',
            y_align: Clutter.ActorAlign.CENTER,
        });
        tokenLeft.add_child(this._tokenMainLabel);
        tokenLeft.add_child(this._tokenWindowTag);
        tokenTop.add_child(tokenLeft);

        this._tokenToggleBtn = new St.Button({
            label: 'Details ▾',
            style_class: 'island-chip-btn',
            reactive: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tokenToggleBtn.connect('clicked', () => this._toggleTokenDetails());
        tokenTop.add_child(this._tokenToggleBtn);

        this._tokenDetailsBox = new St.BoxLayout({
            style_class: 'island-token-details',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
        });
        tokenCard.add_child(this._tokenDetailsBox);

        const tokenTileRow = new St.BoxLayout({ style_class: 'island-token-tiles', x_expand: true });
        this._tok5hTile = this._makeStatTile('5H');
        this._tokTodayTile = this._makeStatTile('TODAY');
        this._tok7dTile = this._makeStatTile('7D');
        tokenTileRow.add_child(this._tok5hTile.box);
        tokenTileRow.add_child(this._tokTodayTile.box);
        tokenTileRow.add_child(this._tok7dTile.box);
        this._tokenDetailsBox.add_child(tokenTileRow);

        this._tokenMetaLabel = new St.Label({
            text: 'Reading local logs...',
            style_class: 'island-token-meta',
        });
        this._tokenDetailsBox.add_child(this._tokenMetaLabel);

        const tokenActions = new St.BoxLayout({ style_class: 'island-token-actions', x_expand: true });
        this._tokenModeBtn = new St.Button({
            label: 'Pill: 5h',
            style_class: 'island-chip-btn',
            reactive: true,
            can_focus: true,
            x_expand: true,
        });
        this._tokenModeBtn.connect('clicked', () => {
            const cur = this._settings.get_string('tokens-pill-mode');
            const idx = TOKEN_PILL_MODES.indexOf(cur);
            const next = TOKEN_PILL_MODES[(idx + 1) % TOKEN_PILL_MODES.length];
            this._settings.set_string('tokens-pill-mode', next);
        });

        this._tokenPinBtn = new St.Button({
            label: 'Pinned',
            style_class: 'island-chip-btn island-chip-blue',
            reactive: true,
            can_focus: true,
            x_expand: true,
        });
        this._tokenPinBtn.connect('clicked', () => {
            const cur = this._settings.get_boolean('show-tokens-in-pill');
            this._settings.set_boolean('show-tokens-in-pill', !cur);
        });

        this._tokenDashBtn = new St.Button({
            label: 'Dashboard',
            style_class: 'island-chip-btn',
            reactive: true,
            can_focus: true,
            x_expand: true,
        });
        this._tokenDashBtn.connect('clicked', () => this._openTokenDashboard());

        tokenActions.add_child(this._tokenModeBtn);
        tokenActions.add_child(this._tokenPinBtn);
        tokenActions.add_child(this._tokenDashBtn);
        this._tokenDetailsBox.add_child(tokenActions);

        // Quick Controls Section (Volume, Brightness, Mic/DND/NightLight/WiFi)
        const quickSection = new St.BoxLayout({
            style_class: 'island-section island-quick-section',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        page.add_child(quickSection);

        const volRow = new St.BoxLayout({ style_class: 'island-slider-row', x_expand: true });
        this._volMuteBtn = this._makeIconButton('audio-volume-high-symbolic', 'island-vol-btn', () => {
            if (!this._activeSink)
                return;
            const muted = this._activeSink.is_muted;
            if (muted && this._activeSink.volume === 0) {
                this._activeSink.volume = Math.round(this._mixer.get_vol_max_norm() * 0.25);
                this._activeSink.push_volume();
            }
            this._activeSink.change_is_muted(!muted);
        });
        this._volSlider = new Slider(0);
        this._volSlider.add_style_class_name('island-vol-slider');
        this._volSlider.connect('notify::value', () => {
            if (this._updatingVolume || !this._activeSink)
                return;
            const target = Math.round(this._volSlider.value * this._mixer.get_vol_max_norm());
            this._activeSink.volume = target;
            if (target < 1 && !this._activeSink.is_muted)
                this._activeSink.change_is_muted(true);
            else if (target >= 1 && this._activeSink.is_muted)
                this._activeSink.change_is_muted(false);
            this._activeSink.push_volume();
        });
        volRow.add_child(this._volMuteBtn);
        volRow.add_child(this._volSlider);
        quickSection.add_child(volRow);

        this._brightRow = new St.BoxLayout({ style_class: 'island-slider-row', x_expand: true });
        this._brightRow.add_child(new St.Icon({
            icon_name: 'display-brightness-symbolic',
            style_class: 'island-slider-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._brightSlider = new Slider(0.5);
        this._brightSlider.add_style_class_name('island-vol-slider');
        this._brightSlider.connect('notify::value', () => {
            if (this._updatingBright || !this._brightScale)
                return;
            this._brightScale.value = this._brightSlider.value;
        });
        this._brightRow.add_child(this._brightSlider);
        quickSection.add_child(this._brightRow);

        const actionGrid = new St.BoxLayout({ style_class: 'island-action-row', x_expand: true });
        this._micChip = this._makeChipToggle('audio-input-microphone-symbolic', 'Mic', () => {
            this.emit('mic-toggle-requested');
        });
        this._dndChip = this._makeChipToggle('preferences-system-notifications-symbolic', 'DND', () => {
            const showBanners = this._notifSettings.get_boolean('show-banners');
            this._notifSettings.set_boolean('show-banners', !showBanners);
        });
        this._nightChip = this._makeChipToggle('night-light-symbolic', 'Night', () => {
            const on = this._colorSettings.get_boolean('night-light-enabled');
            this._colorSettings.set_boolean('night-light-enabled', !on);
        });
        this._wifiChip = this._makeChipToggle('network-wireless-symbolic', 'Wi-Fi', () => {
            this._toggleWifi();
        });

        actionGrid.add_child(this._micChip.btn);
        actionGrid.add_child(this._dndChip.btn);
        actionGrid.add_child(this._nightChip.btn);
        actionGrid.add_child(this._wifiChip.btn);
        quickSection.add_child(actionGrid);

        return page;
    }

    _buildShelfPage() {
        const page = new St.BoxLayout({
            style_class: 'island-page',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        // File Shelf + Phone Wi-Fi QR Share
        const shelfBox = new St.BoxLayout({
            style_class: 'island-section island-shelf-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        page.add_child(shelfBox);

        const shelfHead = new St.BoxLayout({ style_class: 'island-subhead', x_expand: true });
        shelfHead.add_child(new St.Label({
            text: 'File Shelf & PC Deck',
            style_class: 'island-subhead-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const addFileBtn = new St.Button({
            label: '+ Add File',
            style_class: 'island-chip-btn',
            reactive: true,
            can_focus: true,
        });
        addFileBtn.connect('clicked', () => this._pickShelfFiles());
        this._shareBtn = new St.Button({
            label: 'QR Share',
            style_class: 'island-chip-btn island-chip-blue',
            reactive: true,
            can_focus: true,
        });
        this._shareBtn.connect('clicked', () => this._toggleQrShare());
        shelfHead.add_child(addFileBtn);
        shelfHead.add_child(this._shareBtn);
        shelfBox.add_child(shelfHead);

        this._shelfList = new St.BoxLayout({
            style_class: 'island-list-col',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        shelfBox.add_child(this._shelfList);

        this._qrPanel = new St.BoxLayout({
            style_class: 'island-qr-panel',
            x_expand: true,
            visible: false,
        });
        this._qrIcon = new St.Icon({
            style_class: 'island-qr-img',
            icon_size: 86,
        });
        const qrMeta = new St.BoxLayout({
            style_class: 'island-qr-meta',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._qrUrlLabel = new St.Label({ style_class: 'island-qr-url' });
        this._qrUrlLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._qrUrlLabel.clutter_text.line_wrap = true;
        this._qrUrlLabel.clutter_text.line_wrap_mode = Pango.WrapMode.CHAR;
        this._qrHintLabel = new St.Label({
            text: 'Scan on phone Wi-Fi to download or upload',
            style_class: 'island-qr-hint',
        });
        this._qrHintLabel.clutter_text.line_wrap = true;
        qrMeta.add_child(this._qrUrlLabel);
        qrMeta.add_child(this._qrHintLabel);
        this._qrPanel.add_child(this._qrIcon);
        this._qrPanel.add_child(qrMeta);
        shelfBox.add_child(this._qrPanel);

        this._rebuildShelfList();

        // Clipboard History
        const clipBox = new St.BoxLayout({
            style_class: 'island-section island-clip-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        page.add_child(clipBox);

        const clipHead = new St.BoxLayout({ style_class: 'island-subhead', x_expand: true });
        clipHead.add_child(new St.Label({
            text: 'Clipboard History',
            style_class: 'island-subhead-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const clearClipBtn = new St.Button({
            label: 'Clear',
            style_class: 'island-chip-btn',
            reactive: true,
            can_focus: true,
        });
        clearClipBtn.connect('clicked', () => this._clipboard.clearUnpinned());
        clipHead.add_child(clearClipBtn);
        clipBox.add_child(clipHead);

        const clipScroll = new St.ScrollView({
            style_class: 'island-clip-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
        });
        this._clipList = new St.BoxLayout({
            style_class: 'island-list-col',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        clipScroll.set_child(this._clipList);
        clipBox.add_child(clipScroll);

        return page;
    }

    _buildStatsPage() {
        const page = new St.BoxLayout({
            style_class: 'island-page',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        // Performance Tiles
        const perfBox = new St.BoxLayout({
            style_class: 'island-section island-perf-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        page.add_child(perfBox);

        const perfHead = new St.BoxLayout({ style_class: 'island-subhead', x_expand: true });
        perfHead.add_child(new St.Label({
            text: 'System Monitor',
            style_class: 'island-subhead-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._perfPillBtn = new St.Button({
            label: 'Pin to Pill',
            style_class: 'island-chip-btn',
            reactive: true,
            can_focus: true,
        });
        this._perfPillBtn.connect('clicked', () => {
            const cur = this._settings.get_boolean('perf-in-pill');
            this._settings.set_boolean('perf-in-pill', !cur);
        });
        perfHead.add_child(this._perfPillBtn);
        perfBox.add_child(perfHead);

        const gridRow1 = new St.BoxLayout({ style_class: 'island-stat-row', x_expand: true });
        const gridRow2 = new St.BoxLayout({ style_class: 'island-stat-row', x_expand: true });
        this._cpuTile = this._makeStatTile('CPU');
        this._gpuTile = this._makeStatTile('GPU');
        this._ramTile = this._makeStatTile('RAM');
        this._netTile = this._makeStatTile('NET');
        gridRow1.add_child(this._cpuTile.box);
        gridRow1.add_child(this._gpuTile.box);
        gridRow2.add_child(this._ramTile.box);
        gridRow2.add_child(this._netTile.box);
        perfBox.add_child(gridRow1);
        perfBox.add_child(gridRow2);

        // Weather Row
        const weatherBox = new St.BoxLayout({ style_class: 'island-section island-weather-row', x_expand: true });
        page.add_child(weatherBox);

        weatherBox.add_child(new St.Icon({
            icon_name: 'weather-clear-symbolic',
            style_class: 'island-weather-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const wCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._weatherMainLabel = new St.Label({ text: 'Loading weather...', style_class: 'island-weather-main' });
        this._weatherSubLabel = new St.Label({ text: '', style_class: 'island-weather-sub' });
        wCol.add_child(this._weatherMainLabel);
        wCol.add_child(this._weatherSubLabel);
        weatherBox.add_child(wCol);
        weatherBox.add_child(this._makeIconButton('view-refresh-symbolic', 'island-mini-btn', () => {
            this._refreshWeather(true);
        }));

        // Quick Note / Reminder
        const noteBox = new St.BoxLayout({
            style_class: 'island-section island-note-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        page.add_child(noteBox);
        noteBox.add_child(new St.Label({
            text: 'Quick Note / Reminder',
            style_class: 'island-subhead-title',
        }));
        this._noteEntry = new St.Entry({
            style_class: 'island-note-entry',
            hint_text: 'Type a quick note or reminder...',
            text: this._settings.get_string('quick-notes'),
            can_focus: true,
            x_expand: true,
        });
        this._noteEntry.clutter_text.connect('text-changed', () => {
            this._settings.set_string('quick-notes', this._noteEntry.get_text());
        });
        noteBox.add_child(this._noteEntry);

        return page;
    }

    _buildToolsPage() {
        const page = new St.BoxLayout({
            style_class: 'island-page',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        // Capture Tools
        const capBox = new St.BoxLayout({
            style_class: 'island-section island-capture-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        page.add_child(capBox);

        capBox.add_child(new St.Label({ text: 'Capture & Color', style_class: 'island-subhead-title' }));
        const capRow = new St.BoxLayout({ style_class: 'island-action-row', x_expand: true });

        const shotChip = this._makeChipToggle('camera-photo-symbolic', 'Screenshot', () => {
            this.emit('close-requested');
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
                Main.screenshotUI?.open(0);
                return GLib.SOURCE_REMOVE;
            });
        });
        const recChip = this._makeChipToggle('camera-video-symbolic', 'Record', () => {
            this.emit('close-requested');
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
                Main.screenshotUI?.open(1);
                return GLib.SOURCE_REMOVE;
            });
        });
        const colorChip = this._makeChipToggle('color-select-symbolic', 'Color', () => {
            this._runColorPicker();
        });
        capRow.add_child(shotChip.btn);
        capRow.add_child(recChip.btn);
        capRow.add_child(colorChip.btn);
        capBox.add_child(capRow);

        this._pickedColorRow = new St.BoxLayout({
            style_class: 'island-picked-row',
            visible: false,
            x_expand: true,
        });
        this._pickedSwatch = new St.Widget({ style_class: 'island-color-swatch' });
        this._pickedColorLabel = new St.Label({
            style_class: 'island-picked-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pickedColorRow.add_child(this._pickedSwatch);
        this._pickedColorRow.add_child(this._pickedColorLabel);
        capBox.add_child(this._pickedColorRow);

        // Quick Websites Drawer
        const webBox = new St.BoxLayout({
            style_class: 'island-section island-web-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        page.add_child(webBox);
        webBox.add_child(new St.Label({ text: 'Website Drawer', style_class: 'island-subhead-title' }));

        this._webGrid = new St.BoxLayout({
            style_class: 'island-web-grid',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        webBox.add_child(this._webGrid);

        return page;
    }

    _makeStatTile(title) {
        const box = new St.BoxLayout({
            style_class: 'island-stat-tile',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        const keyLabel = new St.Label({ text: title, style_class: 'island-stat-key' });
        const valLabel = new St.Label({ text: '--', style_class: 'island-stat-val' });
        box.add_child(keyLabel);
        box.add_child(valLabel);
        return { box, valLabel };
    }

    _switchTab(tabId) {
        this._activeTab = tabId;
        for (const [id, page] of Object.entries(this._pages))
            page.visible = id === tabId;

        for (const [id, btn] of this._tabButtons.entries()) {
            if (id === tabId)
                btn.add_style_class_name('island-tab-active');
            else
                btn.remove_style_class_name('island-tab-active');
        }

        if (this._isOpen && tabId === 'stats') {
            this._sampleStats();
            this._refreshWeather(false);
            this._startStatsTick();
        } else {
            this._stopStatsTick();
        }
    }

    _bindSignals() {
        this.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this.emit('close-requested');
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._mpris.connectObject('players-changed', () => this.refreshMedia(), this);
        this._clipboard.connectObject('changed', () => this._rebuildClipboardList(), this);

        this._settings.connectObject(
            'changed::pill-style', () => this._syncAppearance(),
            'changed::notch-mode', () => this._syncAppearance(),
            'changed::show-visualizer', () => this.refreshMedia(),
            'changed::perf-in-pill', () => this._syncPerfPillBtn(),
            'changed::show-tokens-in-pill', () => this._syncTokenControls(),
            'changed::token-dashboard-script', () => this._syncTokenControls(),
            'changed::tokens-pill-mode', () => {
                this._syncTokenControls();
                this._renderTokenSnapshot();
            },
            'changed::web-apps', () => this._rebuildWebApps(),
            'changed::weather-city', () => this._queueWeatherRefresh(),
            this);

        this._notifSettings.connectObject('changed::show-banners', () => this._syncDnd(), this);
        this._colorSettings.connectObject('changed::night-light-enabled', () => this._syncNightLight(), this);

        this._mixer.connectObject(
            'default-sink-changed', () => this._syncAudioStreams(),
            'default-source-changed', () => this._syncAudioStreams(),
            'state-changed', () => this._syncAudioStreams(),
            this);

        Main.brightnessManager?.connectObject('changed', () => this._syncBrightnessScale(), this);
        this._syncPerfPillBtn();
        this._syncTokenControls();
    }

    _syncAppearance() {
        const style = this._settings.get_string('pill-style');
        if (style === 'frosted')
            this.add_style_class_name('island-frosted');
        else
            this.remove_style_class_name('island-frosted');

        const notch = this._settings.get_string('notch-mode') === 'notch';
        if (notch)
            this.add_style_class_name('island-card-notch');
        else
            this.remove_style_class_name('island-card-notch');
    }

    _syncPerfPillBtn() {
        const on = this._settings.get_boolean('perf-in-pill');
        if (on)
            this._perfPillBtn.add_style_class_name('island-chip-blue');
        else
            this._perfPillBtn.remove_style_class_name('island-chip-blue');
    }

    _syncTokenControls() {
        const pinned = this._settings.get_boolean('show-tokens-in-pill');
        const mode = this._settings.get_string('tokens-pill-mode');
        const modeLabel = mode === 'today' ? 'Today' : (mode === 'all' ? 'All' : '5h');
        if (this._tokenDashBtn)
            this._tokenDashBtn.visible = this._settings.get_string('token-dashboard-script') !== '';
        if (this._tokenModeBtn)
            this._tokenModeBtn.label = `Pill: ${modeLabel}`;
        if (this._tokenPinBtn) {
            this._tokenPinBtn.label = pinned ? 'Pinned' : 'Pin Pill';
            if (pinned)
                this._tokenPinBtn.add_style_class_name('island-chip-blue');
            else
                this._tokenPinBtn.remove_style_class_name('island-chip-blue');
        }
    }

    _toggleTokenDetails() {
        this._tokenDetailsOpen = !this._tokenDetailsOpen;
        this._tokenDetailsBox.visible = this._tokenDetailsOpen;
        this._tokenToggleBtn.label = this._tokenDetailsOpen ? 'Hide ▴' : 'Details ▾';
        if (this._tokenDetailsOpen)
            this._tokenToggleBtn.add_style_class_name('island-chip-blue');
        else
            this._tokenToggleBtn.remove_style_class_name('island-chip-blue');
    }

    updateTokenSnapshot(snapshot) {
        this._tokenSnap = snapshot;
        this._renderTokenSnapshot();
    }

    _renderTokenSnapshot() {
        const s = this._tokenSnap;
        if (!s || !this._tokenMainLabel)
            return;
        const mode = this._settings.get_string('tokens-pill-mode');
        const bucket = mode === 'today' ? s.today : (mode === 'all' ? s.all : s.fiveH);
        const tag = mode === 'today' ? 'today' : (mode === 'all' ? 'all time' : '5h');
        this._tokenMainLabel.text = `${formatCompactTokens(bucket.billable)} tokens`;
        this._tokenWindowTag.text = tag;

        this._tok5hTile.valLabel.text = formatCompactTokens(s.fiveH.billable);
        this._tokTodayTile.valLabel.text = formatCompactTokens(s.today.billable);
        this._tok7dTile.valLabel.text = formatCompactTokens(s.week7.billable);
        this._tokenMetaLabel.text =
            `In ${formatCompactTokens(s.all.input)} · Out ${formatCompactTokens(s.all.output)} · Cache ${s.cacheHitPct.toFixed(1)}% · ${s.chats} chats`;
    }

    _openTokenDashboard() {
        this.emit('close-requested');
        const script = this._settings.get_string('token-dashboard-script');
        const client = new Gio.SocketClient({ timeout: 1 });
        client.connect_to_host_async('127.0.0.1', DASHBOARD_PORT, null, (c, res) => {
            try {
                const conn = c.connect_to_host_finish(res);
                try {
                    conn.close(null);
                } catch {
                    // Ignore close errors
                }
                Gio.AppInfo.launch_default_for_uri(DASHBOARD_URL, null);
            } catch {
                if (GLib.file_test(script, GLib.FileTest.EXISTS)) {
                    try {
                        Gio.Subprocess.new(
                            ['python3', script, '--open'],
                            Gio.SubprocessFlags.NONE
                        );
                    } catch (e) {
                        logError(e);
                    }
                } else {
                    Gio.AppInfo.launch_default_for_uri(DASHBOARD_URL, null);
                }
            }
        });
    }

    _syncDnd() {
        const dndOn = !this._notifSettings.get_boolean('show-banners');
        if (dndOn) {
            this._dndChip.btn.add_style_class_name('island-chip-on');
            this._dndChip.icon.icon_name = 'notifications-disabled-symbolic';
        } else {
            this._dndChip.btn.remove_style_class_name('island-chip-on');
            this._dndChip.icon.icon_name = 'preferences-system-notifications-symbolic';
        }
    }

    _syncNightLight() {
        const on = this._colorSettings.get_boolean('night-light-enabled');
        if (on)
            this._nightChip.btn.add_style_class_name('island-chip-amber');
        else
            this._nightChip.btn.remove_style_class_name('island-chip-amber');
    }

    async _syncWifiState() {
        try {
            const res = await new Promise((resolve, reject) => {
                Gio.DBus.system.call(
                    'org.freedesktop.NetworkManager',
                    '/org/freedesktop/NetworkManager',
                    'org.freedesktop.DBus.Properties',
                    'Get',
                    new GLib.Variant('(ss)', ['org.freedesktop.NetworkManager', 'WirelessEnabled']),
                    null,
                    Gio.DBusCallFlags.NONE,
                    -1,
                    null,
                    (conn, r) => {
                        try {
                            resolve(conn.call_finish(r));
                        } catch (e) {
                            reject(e);
                        }
                    }
                );
            });
            const [variant] = res.deepUnpack();
            const enabled = Boolean(variant.deepUnpack());
            this._wifiEnabled = enabled;
            if (enabled)
                this._wifiChip.btn.add_style_class_name('island-chip-blue');
            else
                this._wifiChip.btn.remove_style_class_name('island-chip-blue');
        } catch {
            this._wifiChip.btn.reactive = false;
        }
    }

    _toggleWifi() {
        const next = !this._wifiEnabled;
        Gio.DBus.system.call(
            'org.freedesktop.NetworkManager',
            '/org/freedesktop/NetworkManager',
            'org.freedesktop.DBus.Properties',
            'Set',
            new GLib.Variant('(ssv)', [
                'org.freedesktop.NetworkManager',
                'WirelessEnabled',
                new GLib.Variant('b', next),
            ]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            () => this._syncWifiState()
        );
    }

    _syncBrightnessScale() {
        const scale = Main.brightnessManager?.globalScale ?? null;
        if (this._brightScale === scale)
            return;

        this._brightScale?.disconnectObject(this);
        this._brightScale = scale;

        if (!scale) {
            this._brightRow.hide();
            return;
        }
        this._brightRow.show();
        scale.connectObject('notify::value', () => {
            this._updatingBright = true;
            this._brightSlider.value = scale.value;
            this._updatingBright = false;
        }, this);
        this._updatingBright = true;
        this._brightSlider.value = scale.value;
        this._updatingBright = false;
    }

    _syncAudioStreams() {
        const sink = this._mixer.get_default_sink();
        if (this._activeSink !== sink) {
            this._activeSink?.disconnectObject(this);
            this._activeSink = sink;
            this._activeSink?.connectObject(
                'notify::volume', () => this._updateVolumeUI(),
                'notify::is-muted', () => this._updateVolumeUI(),
                this);
        }
        this._updateVolumeUI();

        const source = this._mixer.get_default_source();
        if (this._activeSource !== source) {
            this._activeSource?.disconnectObject(this);
            this._activeSource = source;
            this._activeSource?.connectObject(
                'notify::is-muted', () => this._updateMicUI(),
                this);
        }
        this._updateMicUI();
    }

    _updateVolumeUI() {
        if (!this._activeSink) {
            this._volMuteBtn.reactive = false;
            this._volSlider.reactive = false;
            return;
        }
        this._volMuteBtn.reactive = true;
        this._volSlider.reactive = true;

        const maxNorm = this._mixer.get_vol_max_norm() || 1;
        const muted = this._activeSink.is_muted;
        const ratio = muted ? 0 : Math.min(1, this._activeSink.volume / maxNorm);

        this._updatingVolume = true;
        this._volSlider.value = ratio;
        this._updatingVolume = false;

        let iconName = 'audio-volume-high-symbolic';
        if (muted || ratio <= 0.01)
            iconName = 'audio-volume-muted-symbolic';
        else if (ratio < 0.35)
            iconName = 'audio-volume-low-symbolic';
        else if (ratio < 0.7)
            iconName = 'audio-volume-medium-symbolic';
        this._volMuteBtn.get_child().icon_name = iconName;
    }

    _updateMicUI() {
        if (!this._activeSource) {
            this._micChip.btn.reactive = false;
            return;
        }
        this._micChip.btn.reactive = true;
        const muted = this._activeSource.is_muted;
        if (muted) {
            this._micChip.btn.add_style_class_name('island-chip-red');
            this._micChip.icon.icon_name = 'microphone-sensitivity-muted-symbolic';
            this._micChip.label.text = 'Muted';
        } else {
            this._micChip.btn.remove_style_class_name('island-chip-red');
            this._micChip.icon.icon_name = 'audio-input-microphone-symbolic';
            this._micChip.label.text = 'Mic';
        }
    }

    async _toggleLyrics() {
        this._lyricsOpen = !this._lyricsOpen;
        if (this._lyricsOpen) {
            this._lyricsBtn.add_style_class_name('island-chip-blue');
            this._lyricsBox.show();
            await this._ensureLyricsForActiveTrack().catch(() => {});
            this._updateLyricsLine();
        } else {
            this._lyricsBtn.remove_style_class_name('island-chip-blue');
            this._lyricsBox.hide();
        }
    }

    async _ensureLyricsForActiveTrack() {
        const player = this._mpris?.activePlayer;
        if (!player)
            return;
        const key = `${player.trackArtist}|${player.trackTitle}`;
        if (key === this._lyricsTrackKey)
            return;
        this._lyricsTrackKey = key;
        this._lyricPrevLabel.text = '';
        this._lyricCurrLabel.text = 'Fetching lyrics...';
        this._lyricNextLabel.text = '';
        try {
            const durSec = player.lengthUs > 0 ? Math.round(player.lengthUs / 1_000_000) : 0;
            const res = await this._lyricsFetcher.fetch(
                player.trackArtist,
                player.trackTitle,
                player.trackAlbum,
                durSec
            );
            if (this._lyricsTrackKey !== key)
                return;
            this._lyricsData = res;
            this._updateLyricsLine();
        } catch {
            if (this._lyricsTrackKey === key) {
                this._lyricsData = { synced: [], plain: '' };
                this._updateLyricsLine();
            }
        }
    }

    _updateLyricsLine() {
        if (!this._lyricsOpen)
            return;
        const player = this._mpris.activePlayer;
        if (!player)
            return;

        const { synced, plain } = this._lyricsData;
        if (synced.length > 0) {
            const posUs = player.estimatedPositionUs;
            let idx = 0;
            for (let i = 0; i < synced.length; i++) {
                if (synced[i].timeUs <= posUs)
                    idx = i;
                else
                    break;
            }
            this._lyricPrevLabel.text = synced[idx - 1]?.text ?? '';
            this._lyricCurrLabel.text = synced[idx]?.text ?? '♪';
            this._lyricNextLabel.text = synced[idx + 1]?.text ?? '';
        } else if (plain) {
            const firstLines = plain.split('\n').filter(Boolean).slice(0, 3);
            this._lyricPrevLabel.text = firstLines[0] ?? '';
            this._lyricCurrLabel.text = firstLines[1] ?? '';
            this._lyricNextLabel.text = firstLines[2] ?? '';
        } else {
            this._lyricPrevLabel.text = '';
            this._lyricCurrLabel.text = 'No lyrics found for this track';
            this._lyricNextLabel.text = '';
        }
    }

    _pickShelfFiles() {
        this.emit('close-requested');
        try {
            const proc = Gio.Subprocess.new(
                ['zenity', '--file-selection', '--multiple', '--separator=\n', '--title=Add files to Island Shelf'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, null, (sub, res) => {
                try {
                    const [, stdout] = sub.communicate_utf8_finish(res);
                    if (!sub.get_successful() || !stdout)
                        return;
                    for (const line of stdout.split('\n')) {
                        const path = line.trim();
                        if (path && !this._shelfFiles.includes(path))
                            this._shelfFiles.push(path);
                    }
                    this._rebuildShelfList();
                    if (this._share)
                        this._restartShareServer();
                } catch {
                    // Cancelled
                }
            });
        } catch (e) {
            logError(e);
        }
    }

    _rebuildShelfList() {
        this._shelfList.destroy_all_children();
        if (this._shelfFiles.length === 0) {
            this._shelfList.add_child(new St.Label({
                text: 'No files staged — add files to open or QR share to phone',
                style_class: 'island-muted-hint',
            }));
            return;
        }

        for (let i = 0; i < this._shelfFiles.length; i++) {
            const path = this._shelfFiles[i];
            const name = GLib.path_get_basename(path);
            const row = new St.BoxLayout({ style_class: 'island-list-row', x_expand: true });

            const openBtn = new St.Button({
                style_class: 'island-list-main-btn',
                reactive: true,
                can_focus: true,
                x_expand: true,
            });
            const lbl = new St.Label({
                text: name,
                style_class: 'island-list-label',
                x_align: Clutter.ActorAlign.START,
            });
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
            openBtn.set_child(lbl);
            openBtn.connect('clicked', () => {
                try {
                    const uri = Gio.File.new_for_path(path).get_uri();
                    Gio.AppInfo.launch_default_for_uri(uri, null);
                } catch (e) {
                    logError(e);
                }
            });

            const rmBtn = this._makeIconButton('window-close-symbolic', 'island-mini-btn', () => {
                this._shelfFiles.splice(i, 1);
                this._rebuildShelfList();
                if (this._share)
                    this._restartShareServer();
            });
            row.add_child(openBtn);
            row.add_child(rmBtn);
            this._shelfList.add_child(row);
        }
    }

    _toggleQrShare() {
        if (this._share)
            this._stopShareServer();
        else
            this._startShareServer();
    }

    _restartShareServer() {
        this._stopShareServer();
        this._startShareServer();
    }

    _startShareServer() {
        try {
            this._attachShare(new ShareServer(
                `${this._extensionDir}/share_server.py`, this._shelfFiles));
        } catch (e) {
            logError(e);
        }
    }

    _attachShare(share) {
        this._share = share;
        this._shareBtn.label = 'Stop QR';
        this._shareBtn.add_style_class_name('island-chip-red');
        if (share.url)
            this._showShareQr();
        share.setListener((type, payload) => this._onShareEvent(type, payload));
    }

    _showShareQr() {
        this._qrUrlLabel.text = this._share.url;
        this._qrIcon.gicon = new Gio.FileIcon({ file: Gio.File.new_for_path(this._share.svgPath) });
        this._qrPanel.show();
    }

    _onShareEvent(type, payload) {
        if (type === 'ready') {
            this._showShareQr();
        } else if (type === 'text') {
            this._clipboard.pushText(payload);
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, payload);
            this._qrHintLabel.text = 'Copied text from phone!';
            this.emit('peek-requested', 'Phone Deck', payload, 'send-to-symbolic');
        } else if (type === 'file') {
            const bname = GLib.path_get_basename(payload);
            this._qrHintLabel.text = `Saved ${bname} to IslandShare`;
            this.emit('peek-requested', 'File Received', bname, 'folder-open-symbolic');
        } else if (type === 'closed') {
            this._stopShareServer();
        }
    }

    _stopShareServer() {
        this._share?.stop();
        this._share = null;
        this._qrPanel.hide();
        this._shareBtn.label = 'QR Share';
        this._shareBtn.remove_style_class_name('island-chip-red');
        this._qrHintLabel.text = 'Scan on phone Wi-Fi to download or upload';
    }

    /** Hand over the shelf and any running share, leaving this card without them. */
    takeShelfState() {
        const state = { files: this._shelfFiles, share: this._share };
        this._share?.setListener(null);
        this._share = null;
        this._shelfFiles = [];
        return state;
    }

    restoreShelfState({ files, share }) {
        this._shelfFiles = files;
        this._rebuildShelfList();
        if (share)
            this._attachShare(share);
    }

    _rebuildClipboardList() {
        this._clipList.destroy_all_children();
        const items = this._clipboard.items;
        if (items.length === 0) {
            this._clipList.add_child(new St.Label({
                text: 'Copy any text to build clipboard history',
                style_class: 'island-muted-hint',
            }));
            return;
        }

        items.forEach((item, idx) => {
            const row = new St.BoxLayout({ style_class: 'island-list-row', x_expand: true });

            const copyBtn = new St.Button({
                style_class: 'island-list-main-btn',
                reactive: true,
                can_focus: true,
                x_expand: true,
            });
            const lbl = new St.Label({
                text: item.text.replace(/\s+/g, ' '),
                style_class: 'island-list-label',
                x_align: Clutter.ActorAlign.START,
            });
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            copyBtn.set_child(lbl);
            copyBtn.connect('clicked', () => {
                this._clipboard.copyItem(idx);
                copyBtn.add_style_class_name('island-chip-blue');
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
                    copyBtn.remove_style_class_name('island-chip-blue');
                    return GLib.SOURCE_REMOVE;
                });
            });

            const pinBtn = this._makeIconButton('view-pin-symbolic', 'island-mini-btn', () => {
                this._clipboard.togglePin(idx);
            });
            if (item.pinned)
                pinBtn.add_style_class_name('island-chip-amber');

            const rmBtn = this._makeIconButton('window-close-symbolic', 'island-mini-btn', () => {
                this._clipboard.removeItem(idx);
            });

            row.add_child(copyBtn);
            row.add_child(pinBtn);
            row.add_child(rmBtn);
            this._clipList.add_child(row);
        });
    }

    async _sampleStats() {
        const s = await this._metrics.sample();
        this._cpuTile.valLabel.text = s.cpuPct === null
            ? '--'
            : `${s.cpuPct}%${s.cpuTempC !== null ? ` · ${s.cpuTempC}°` : ''}`;
        this._gpuTile.valLabel.text = s.gpuPct === null
            ? 'N/A'
            : `${s.gpuPct}%${s.gpuTempC !== null ? ` · ${s.gpuTempC}°` : ''}`;
        this._ramTile.valLabel.text = s.ramUsedGB === null
            ? '--'
            : `${s.ramUsedGB}/${s.ramTotalGB}G`;
        this._netTile.valLabel.text = `↓${formatSpeedBps(s.netRxBps)}`;
    }

    _startStatsTick() {
        if (this._statsTickId)
            return;
        this._statsTickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, STATS_TICK_SEC, () => {
            if (!this._isOpen || this._activeTab !== 'stats') {
                this._statsTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._sampleStats();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopStatsTick() {
        if (this._statsTickId) {
            GLib.source_remove(this._statsTickId);
            this._statsTickId = 0;
        }
    }

    // The setting changes on every typed letter, so wait for a pause. When the
    // Stats tab is closed nothing is fetched: opening it loads the new city.
    _queueWeatherRefresh() {
        if (this._weatherDebounceId)
            GLib.source_remove(this._weatherDebounceId);
        this._weatherDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WEATHER_DEBOUNCE_MS, () => {
            this._weatherDebounceId = 0;
            if (this._isOpen && this._activeTab === 'stats')
                this._refreshWeather(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    async _refreshWeather(force = false) {
        if (force)
            this._weather._cachedAtUs = 0;
        const city = this._settings.get_string('weather-city');
        const info = await this._weather.fetch(city);
        if (this._destroyed || city !== this._settings.get_string('weather-city'))
            return;
        if (!info) {
            this._weatherMainLabel.text = 'Weather unavailable';
            this._weatherSubLabel.text = 'Check connection or city in prefs';
            return;
        }
        this._weatherMainLabel.text = `${info.tempC}°C  ·  ${info.city}`;
        this._weatherSubLabel.text = info.desc;
    }

    _runColorPicker() {
        this.emit('close-requested');
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            Gio.DBus.session.call(
                'org.gnome.Shell.Screenshot',
                '/org/gnome/Shell/Screenshot',
                'org.gnome.Shell.Screenshot',
                'PickColor',
                null,
                null,
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                (conn, res) => {
                    try {
                        const variant = conn.call_finish(res);
                        const [dict] = variant.deepUnpack();
                        const [r, g, b] = dict.color.deepUnpack();
                        const hex = '#' + [r, g, b].map(v =>
                            Math.round(Math.max(0, Math.min(1, v)) * 255)
                                .toString(16)
                                .padStart(2, '0')
                                .toUpperCase()
                        ).join('');
                        this._pickedHex = hex;
                        this._pickedSwatch.set_style(`background-color: ${hex};`);
                        this._pickedColorLabel.text = `${hex} copied to clipboard`;
                        this._pickedColorRow.show();
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, hex);
                        this._clipboard.pushText(hex);
                        this.emit('peek-requested', 'Color Picked', hex, 'color-select-symbolic');
                    } catch {
                        // Cancelled by user
                    }
                }
            );
            return GLib.SOURCE_REMOVE;
        });
    }

    _rebuildWebApps() {
        this._webGrid.destroy_all_children();
        let apps = [];
        try {
            apps = JSON.parse(this._settings.get_string('web-apps'));
        } catch {
            apps = [];
        }
        if (!Array.isArray(apps) || apps.length === 0)
            return;

        for (let i = 0; i < apps.length; i += 2) {
            const row = new St.BoxLayout({ style_class: 'island-action-row', x_expand: true });
            for (const item of apps.slice(i, i + 2)) {
                const btn = new St.Button({
                    label: item.name || 'Link',
                    style_class: 'island-action-chip',
                    reactive: true,
                    can_focus: true,
                    x_expand: true,
                });
                btn.connect('clicked', () => {
                    try {
                        Gio.AppInfo.launch_default_for_uri(item.url, null);
                        this.emit('close-requested');
                    } catch (e) {
                        logError(e);
                    }
                });
                row.add_child(btn);
            }
            this._webGrid.add_child(row);
        }
    }

    hasFocusedInput() {
        return Boolean(this._noteEntry?.clutter_text?.has_key_focus());
    }

    updateDateText(now) {
        this._dateLabel.text = now.format('%A, %b %-d  ·  %H:%M') ?? '';
    }

    updateTimerState(state) {
        this._timerState = state;
        if (!state.active) {
            this._timerIcon.remove_style_class_name('island-timer-active');
            this._timerText.remove_style_class_name('island-timer-active');
            this._timerText.text = 'Focus';
            this._timerIdleBtns.show();
            this._timerActiveBtns.hide();
        } else {
            this._timerIcon.add_style_class_name('island-timer-active');
            this._timerText.add_style_class_name('island-timer-active');
            this._timerText.text = formatCountdownSec(state.remainingSec);
            this._timerToggleBtn.label = state.running ? 'Pause' : 'Resume';
            this._timerIdleBtns.hide();
            this._timerActiveBtns.show();
        }
    }

    _applyCoverImage(localUri, player) {
        if (localUri) {
            const safeUri = localUri.replace(/"/g, '%22');
            this._artBtn.set_style(
                `background-image: url("${safeUri}"); background-size: cover;`
            );
            this._artIcon.hide();
        } else {
            this._artBtn.set_style(null);
            this._artIcon.gicon = player?.appIcon ?? new Gio.ThemedIcon({ name: 'audio-x-generic-symbolic' });
            this._artIcon.show();
        }
    }

    refreshMedia() {
        const players = this._mpris.players;
        const player = this._mpris.activePlayer;

        if (!player) {
            this._emptyMediaRow.show();
            this._activeMediaBox.hide();
            this._eqBars.setActive(false);
            this._stopProgressTick();
            return;
        }

        this._emptyMediaRow.hide();
        this._activeMediaBox.show();

        this._trackLabel.text = player.trackTitle || player.appName;
        this._artistLabel.text = player.trackArtist
            ? `${player.trackArtist}  ·  ${player.appName}`
            : player.appName;

        const coverKey = `${player.coverUrl || ''}|${player.trackArtist}|${player.trackTitle}`;
        if (coverKey !== this._lastCoverUrl) {
            this._lastCoverUrl = coverKey;
            const cachedUri = this._coverCache?.getPlayerCoverUri(player) ?? null;
            this._applyCoverImage(cachedUri, player);
            if (!cachedUri && this._coverCache) {
                const matchKey = coverKey;
                this._coverCache.resolveForPlayer(player).then(resolvedUri => {
                    const cur = this._mpris?.activePlayer;
                    if (!cur || !resolvedUri)
                        return;
                    const curKey = `${cur.coverUrl || ''}|${cur.trackArtist}|${cur.trackTitle}`;
                    if (curKey === matchKey)
                        this._applyCoverImage(resolvedUri, cur);
                }).catch(() => {});
            }
        }

        this._playBtn.get_child().icon_name = player.isPlaying
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';

        this._prevBtn.reactive = player.canGoPrevious;
        this._prevBtn.opacity = player.canGoPrevious ? 255 : 90;
        this._nextBtn.reactive = player.canGoNext;
        this._nextBtn.opacity = player.canGoNext ? 255 : 90;

        this._switcherBox.visible = players.length > 1;

        const showEq = this._settings.get_boolean('show-visualizer') && player.isPlaying && this._isOpen;
        this._eqBars.visible = this._settings.get_boolean('show-visualizer');
        this._eqBars.setActive(showEq);

        if (this._lyricsOpen)
            this._ensureLyricsForActiveTrack().catch(() => {});

        this._updateProgressUI();

        if (this._isOpen && player.isPlaying && player.lengthUs > 0)
            this._startProgressTick();
        else
            this._stopProgressTick();
    }

    _updateProgressUI() {
        const player = this._mpris.activePlayer;
        if (!player || player.lengthUs <= 0) {
            this._progressWrap.hide();
            return;
        }

        this._progressWrap.show();
        this._seekSlider.reactive = player.canSeek;

        if (!this._seeking) {
            const pos = player.estimatedPositionUs;
            const ratio = Math.max(0, Math.min(1, pos / player.lengthUs));
            this._updatingSeek = true;
            this._seekSlider.value = ratio;
            this._updatingSeek = false;
            this._elapsedLabel.text = formatDurationUs(pos);
            this._totalLabel.text = formatDurationUs(player.lengthUs);
        }
        this._updateLyricsLine();
    }

    _startProgressTick() {
        if (this._progressTickId)
            return;
        this._progressTickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PROGRESS_TICK_MS, () => {
            if (!this._isOpen) {
                this._progressTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const player = this._mpris.activePlayer;
            if (!player || !player.isPlaying || player.lengthUs <= 0) {
                this._progressTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._updateProgressUI();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopProgressTick() {
        if (this._progressTickId) {
            GLib.source_remove(this._progressTickId);
            this._progressTickId = 0;
        }
    }

    get isOpen() {
        return this._isOpen;
    }

    openAnimated(anchorActor) {
        if (!anchorActor)
            return;

        this.updateDateText(GLib.DateTime.new_now_local());
        this.updateTimerState(this._timerState);
        this._mpris.activePlayer?.refreshPosition();
        this._syncWifiState();

        this._isOpen = true;
        this.refreshMedia();
        if (this._activeTab === 'stats') {
            this._sampleStats();
            this._refreshWeather(false);
            this._startStatsTick();
        }

        this.remove_all_transitions();

        const [ax, ay] = anchorActor.get_transformed_position();
        const [aw, ah] = anchorActor.get_transformed_size();
        const monitor = Main.layoutManager.findMonitorForActor(anchorActor)
            ?? Main.layoutManager.primaryMonitor;

        const [, natW] = this.get_preferred_width(-1);
        const cardW = Math.max(384, natW);
        let x = Math.round(ax + aw / 2 - cardW / 2);
        const notchMode = this._settings.get_string('notch-mode') === 'notch';
        const y = notchMode ? Math.round(ay) : Math.round(ay + ah + 5);

        if (monitor) {
            const minX = monitor.x + 12;
            const maxX = monitor.x + monitor.width - cardW - 12;
            x = Math.max(minX, Math.min(maxX, x));
        }

        this.set_position(x, y);
        this.reactive = true;
        this.show();
        this.get_parent()?.set_child_above_sibling(this, null);

        this.opacity = 0;
        this.scale_x = 0.92;
        this.scale_y = 0.72;
        this.translation_y = 0;

        this.ease({
            opacity: 255,
            scale_x: 1.0,
            scale_y: 1.0,
            duration: OPEN_DURATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    closeAnimated(onClosed) {
        this.reactive = false;
        if (!this._isOpen) {
            this.opacity = 0;
            this.hide();
            onClosed?.();
            return;
        }

        this._isOpen = false;
        this._eqBars.setActive(false);
        this._stopProgressTick();
        this._stopStatsTick();
        this.remove_all_transitions();

        this.ease({
            opacity: 0,
            scale_x: 0.94,
            scale_y: 0.78,
            duration: CLOSE_DURATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!this._isOpen) {
                    this.reactive = false;
                    this.hide();
                }
                onClosed?.();
            },
        });
    }

    destroy() {
        this._destroyed = true;
        if (this._weatherDebounceId) {
            GLib.source_remove(this._weatherDebounceId);
            this._weatherDebounceId = 0;
        }
        this._stopShareServer();
        this._stopProgressTick();
        this._stopStatsTick();
        this._eqBars?.stop();
        this._lyricsFetcher?.destroy();
        this._mpris?.disconnectObject(this);
        this._clipboard?.disconnectObject(this);
        this._settings?.disconnectObject(this);
        this._notifSettings?.disconnectObject(this);
        this._colorSettings?.disconnectObject(this);
        this._mixer?.disconnectObject(this);
        this._activeSink?.disconnectObject(this);
        this._activeSource?.disconnectObject(this);
        this._brightScale?.disconnectObject(this);
        Main.brightnessManager?.disconnectObject(this);
        super.destroy();
    }
});
