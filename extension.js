import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

import { CoverCache, MprisManager } from './mprisManager.js';
import {
    EqualizerBars,
    IslandCard,
    formatCountdownSec,
} from './pillCard.js';
import {
    ClipboardManager,
    SystemMetrics,
    WeatherClient,
} from './systemMonitor.js';
import {
    TokenMonitor,
    formatCompactTokens,
} from './tokenMonitor.js';

const HOVER_POLL_MS = 90;
const HOVER_OPEN_TICKS = 2;
const HOVER_CLOSE_TICKS = 3;
const NOTIF_PEEK_DURATION_MS = 4000;
const PILL_PERF_TICK_SEC = 2;
const PILL_TOKENS_TICK_SEC = 10;

function pointInRect(px, py, rect, padX = 0, padTop = 0, padBottom = 0) {
    return (
        px >= rect.x - padX &&
        px <= rect.x + rect.w + padX &&
        py >= rect.y - padTop &&
        py <= rect.y + rect.h + padBottom
    );
}

const IslandPill = GObject.registerClass({
    Signals: {
        'primary-clicked': {},
        'secondary-clicked': {},
        'hover-entered': {},
    },
}, class IslandPill extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'Island', true);
        this.add_style_class_name('island-panel-btn');

        this._pill = new St.BoxLayout({
            style_class: 'island-pill',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._pill);

        this._statusDot = new St.Widget({
            style_class: 'island-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pill.add_child(this._statusDot);

        this._recChip = new St.BoxLayout({
            style_class: 'island-pill-rec',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._recChip.add_child(new St.Widget({
            style_class: 'island-rec-dot',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._recChip.add_child(new St.Label({
            text: 'REC',
            style_class: 'island-rec-label',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._pill.add_child(this._recChip);

        this._pillArt = new St.Bin({
            style_class: 'island-pill-art-box',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._pill.add_child(this._pillArt);

        this._leadIcon = new St.Icon({
            style_class: 'island-pill-icon',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._pill.add_child(this._leadIcon);

        this._activityLabel = new St.Label({
            style_class: 'island-pill-activity',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._activityLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._pill.add_child(this._activityLabel);

        this._eqBars = new EqualizerBars(true);
        this._eqBars.visible = false;
        this._pill.add_child(this._eqBars);

        this._timerChip = new St.BoxLayout({
            style_class: 'island-pill-timer',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._timerChip.add_child(new St.Icon({
            icon_name: 'alarm-symbolic',
            style_class: 'island-pill-timer-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._timerChipLabel = new St.Label({
            style_class: 'island-pill-timer-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._timerChip.add_child(this._timerChipLabel);
        this._pill.add_child(this._timerChip);

        this._tokenChip = new St.BoxLayout({
            style_class: 'island-pill-tokens',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._tokenChip.add_child(new St.Widget({
            style_class: 'island-pill-token-dot',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._tokenChipLabel = new St.Label({
            style_class: 'island-pill-token-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tokenChip.add_child(this._tokenChipLabel);
        this._pill.add_child(this._tokenChip);

        this._perfLabel = new St.Label({
            style_class: 'island-pill-perf',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._pill.add_child(this._perfLabel);

        this._sepLabel = new St.Label({
            text: '·',
            style_class: 'island-pill-sep',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._pill.add_child(this._sepLabel);

        this._clockLabel = new St.Label({
            style_class: 'island-pill-clock',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._clockLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._pill.add_child(this._clockLabel);

        const leftClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_PRIMARY,
            recognize_on_press: true,
        });
        leftClick.connect('recognize', () => this.emit('primary-clicked'));
        this.add_action(leftClick);

        const rightClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_SECONDARY,
            recognize_on_press: true,
        });
        rightClick.connect('recognize', () => this.emit('secondary-clicked'));
        this.add_action(rightClick);

        this.connect('notify::hover', () => {
            if (this.hover)
                this.emit('hover-entered');
        });
    }

    setAppearance(styleVariant, notchMode) {
        if (styleVariant === 'frosted')
            this._pill.add_style_class_name('island-pill-frosted');
        else
            this._pill.remove_style_class_name('island-pill-frosted');

        if (notchMode === 'notch')
            this._pill.add_style_class_name('island-pill-notch');
        else
            this._pill.remove_style_class_name('island-pill-notch');
    }

    setExpandedState(expanded) {
        if (expanded)
            this._pill.add_style_class_name('island-pill-expanded');
        else
            this._pill.remove_style_class_name('island-pill-expanded');
    }

    updateView({
        clockText,
        showClock,
        notifPeek,
        player,
        coverCache,
        showVisualizer,
        timerState,
        recording,
        perfText,
        tokenText,
    }) {
        if (this._destroyed || !this._pill)
            return;
        const hasTimer = timerState.active;
        const hasNotif = Boolean(notifPeek);
        const hasMedia = Boolean(player) && !hasNotif;
        const hasPerf = Boolean(perfText) && !hasNotif;
        const hasTokens = Boolean(tokenText) && !hasNotif;

        this._pill.remove_style_class_name('island-pill-notif');
        this._pill.remove_style_class_name('island-pill-playing');
        this._leadIcon.remove_style_class_name('island-pill-art');

        this._recChip.visible = Boolean(recording);

        if (hasNotif) {
            this._pill.add_style_class_name('island-pill-notif');
            this._statusDot.hide();
            this._pillArt.hide();
            this._pillArt.set_style(null);
            this._eqBars.setActive(false);
            this._eqBars.hide();
            this._timerChip.hide();
            this._tokenChip.hide();
            this._perfLabel.hide();

            if (notifPeek.gicon) {
                this._leadIcon.gicon = notifPeek.gicon;
            } else {
                this._leadIcon.gicon = new Gio.ThemedIcon({
                    name: notifPeek.iconName || 'preferences-system-notifications-symbolic',
                });
            }
            this._leadIcon.show();

            const summary = notifPeek.body
                ? `${notifPeek.title} — ${notifPeek.body}`
                : notifPeek.title;
            this._activityLabel.text = summary;
            this._activityLabel.show();
        } else if (hasMedia) {
            if (player.isPlaying)
                this._pill.add_style_class_name('island-pill-playing');

            this._statusDot.hide();
            const cachedUri = coverCache?.getPlayerCoverUri(player) ?? null;
            if (cachedUri) {
                const safeUri = cachedUri.replace(/"/g, '%22');
                this._pillArt.set_style(
                    `background-image: url("${safeUri}"); background-size: cover;`
                );
                this._pillArt.show();
                this._leadIcon.hide();
            } else {
                this._pillArt.hide();
                this._pillArt.set_style(null);
                this._leadIcon.gicon = player.appIcon ?? new Gio.ThemedIcon({
                    name: 'audio-x-generic-symbolic',
                });
                this._leadIcon.show();
            }

            this._activityLabel.text = player.trackTitle || player.appName;
            this._activityLabel.show();

            const eqOn = showVisualizer && player.isPlaying;
            this._eqBars.visible = showVisualizer;
            this._eqBars.setActive(eqOn);

            if (hasTimer) {
                this._timerChipLabel.text = formatCountdownSec(timerState.remainingSec);
                this._timerChip.show();
            } else {
                this._timerChip.hide();
            }

            if (hasTokens) {
                this._tokenChipLabel.text = tokenText;
                this._tokenChip.show();
            } else {
                this._tokenChip.hide();
            }

            if (hasPerf) {
                this._perfLabel.text = perfText;
                this._perfLabel.show();
            } else {
                this._perfLabel.hide();
            }
        } else {
            this._eqBars.setActive(false);
            this._eqBars.hide();
            this._pillArt.hide();
            this._pillArt.set_style(null);
            this._leadIcon.hide();
            this._activityLabel.hide();

            if (hasTimer) {
                this._timerChipLabel.text = formatCountdownSec(timerState.remainingSec);
                this._timerChip.show();
            } else {
                this._timerChip.hide();
            }

            if (hasTokens) {
                this._tokenChipLabel.text = tokenText;
                this._tokenChip.show();
            } else {
                this._tokenChip.hide();
            }

            if (hasPerf) {
                this._perfLabel.text = perfText;
                this._perfLabel.show();
            } else {
                this._perfLabel.hide();
            }

            this._statusDot.visible = !hasTimer && !hasTokens && !hasPerf && !recording;
        }

        const hasActivity = hasNotif || hasMedia || hasTimer || hasTokens || hasPerf || recording;
        if (showClock) {
            this._clockLabel.text = clockText;
            this._clockLabel.show();
            this._sepLabel.visible = hasActivity;
        } else if (!hasActivity) {
            this._clockLabel.text = 'Island';
            this._clockLabel.show();
            this._sepLabel.hide();
        } else {
            this._clockLabel.hide();
            this._sepLabel.hide();
        }
    }

    destroy() {
        this._destroyed = true;
        this._eqBars?.stop();
        super.destroy();
    }
});

export default class IslandExtension extends Extension {
    enable() {
        this._destroyed = false;
        this._settings = this.getSettings();
        this._mpris = new MprisManager();
        this._coverCache = new CoverCache();
        // Left by disable() when the screen was locked
        const kept = this._keptOverLock ?? null;
        this._keptOverLock = null;

        this._clipboard = new ClipboardManager(kept?.clipboardItems);
        this._metrics = new SystemMetrics();
        this._tokenMonitor = new TokenMonitor();
        this._weather = new WeatherClient();

        this._pill = new IslandPill();
        this._card = new IslandCard({
            mpris: this._mpris,
            coverCache: this._coverCache,
            clipboard: this._clipboard,
            metrics: this._metrics,
            weather: this._weather,
            settings: this._settings,
            extensionDir: this.path,
        });

        Main.uiGroup.add_child(this._card);
        this._card.reactive = false;
        this._card.hide();
        Main.panel.addToStatusArea('island', this._pill, 0, 'center');

        this._hoverMonitorId = 0;
        this._insideTicks = 0;
        this._outsideTicks = 0;
        this._suppressHoverUntilExit = false;

        this._notifPeek = null;
        this._notifTimeoutId = 0;
        this._notifSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.notifications' });

        this._timerState = { active: false, running: false, remainingSec: 0 };
        this._timerTickId = 0;

        this._perfText = '';
        this._perfTickId = 0;

        this._tokenText = '';
        this._tokenTickId = 0;
        this._tokenSnap = null;

        this._wallClock = new GnomeDesktop.WallClock();
        this._wallClock.connectObject('notify::clock', () => this._refreshAll(), this);

        this._bindSignals();
        this._registerShortcuts();
        this._watchNotifications();
        this._syncClockIntegration();
        this._syncAppearance();
        this._syncFullscreen();
        this._syncPerfLoop();
        this._startTokenLoop();
        if (kept) {
            this._card.restoreShelfState(kept.shelf);
            this._restoreTimer(kept.timer, kept.lockedAtUs);
        }
        this._refreshAll();
    }

    _restoreTimer(timer, sinceUs) {
        if (!timer.active)
            return;
        this._timerState = timer;
        if (timer.running) {
            const elapsedSec = Math.round((GLib.get_real_time() - sinceUs) / 1_000_000);
            timer.remainingSec -= Math.max(0, elapsedSec);
            if (timer.remainingSec <= 0) {
                this._onTimerFinished();
                return;
            }
            this._startTimerTick();
        }
        this._syncTimerUI();
    }

    _bindSignals() {
        this._mpris.connectObject('players-changed', () => this._refreshPill(), this);

        this._settings.connectObject(
            'changed::integrate-clock', () => {
                this._syncClockIntegration();
                this._refreshPill();
            },
            'changed::show-visualizer', () => this._refreshPill(),
            'changed::pill-style', () => this._syncAppearance(),
            'changed::notch-mode', () => this._syncAppearance(),
            'changed::hide-in-fullscreen', () => this._syncFullscreen(),
            'changed::perf-in-pill', () => this._syncPerfLoop(),
            'changed::show-tokens-in-pill', () => this._updateTokenText(),
            'changed::tokens-pill-mode', () => this._updateTokenText(),
            this);

        this._pill.connectObject(
            'primary-clicked', () => this._onPrimaryClick(),
            'secondary-clicked', () => this._toggleNativeCalendar(),
            'hover-entered', () => this._startHoverMonitor(),
            this);

        this._card.connectObject(
            'calendar-requested', () => {
                this._closeCard();
                this._toggleNativeCalendar();
            },
            'prefs-requested', () => {
                this._closeCard();
                this.openPreferences();
            },
            'close-requested', () => this._closeCard(),
            'mic-toggle-requested', () => this._toggleMicMute(false),
            'peek-requested', (_card, title, body, iconName) => {
                this._showPeek({ title, body, iconName, gicon: null, notification: null });
            },
            'timer-start', (_card, mins) => this._startTimer(mins),
            'timer-toggle', () => this._toggleTimer(),
            'timer-add-minute', () => this._addTimerMinute(),
            'timer-reset', () => this._resetTimer(),
            this);

        Main.screenshotUI?.connectObject('notify::screencast-in-progress', () => {
            this._refreshPill();
        }, this);

        global.display.connectObject('in-fullscreen-changed', () => this._syncFullscreen(), this);
        Main.overview.connectObject('showing', () => this._closeCard(), this);
        Main.sessionMode.connectObject('updated', () => {
            if (Main.sessionMode.isLocked)
                this._closeCard();
            this._syncClockIntegration();
        }, this);
    }

    _registerShortcuts() {
        Main.wm.addKeybinding(
            'toggle-island-shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.ALL,
            () => {
                if (this._card.isOpen)
                    this._closeCard();
                else
                    this._openCard();
            }
        );

        Main.wm.addKeybinding(
            'mute-mic-shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.ALL,
            () => this._toggleMicMute(true)
        );
    }

    _toggleMicMute(showPeek) {
        const source = Volume.getMixerControl().get_default_source();
        if (!source)
            return;
        const nextMuted = !source.is_muted;
        source.change_is_muted(nextMuted);

        if (showPeek && !this._card.isOpen) {
            this._showPeek({
                title: nextMuted ? 'Mic Muted' : 'Mic Live',
                body: '',
                iconName: nextMuted
                    ? 'microphone-sensitivity-muted-symbolic'
                    : 'audio-input-microphone-symbolic',
                gicon: null,
                notification: null,
            });
        }
    }

    _syncAppearance() {
        const style = this._settings.get_string('pill-style');
        const notchMode = this._settings.get_string('notch-mode');
        this._pill.setAppearance(style, notchMode);
    }

    _syncFullscreen() {
        const hideFs = this._settings.get_boolean('hide-in-fullscreen');
        const inFs = Boolean(Main.layoutManager.primaryMonitor?.inFullscreen);
        if (hideFs && inFs) {
            this._closeCard();
            this._pill.container.hide();
        } else {
            this._pill.container.show();
        }
    }

    _syncClockIntegration() {
        const dateMenu = Main.panel.statusArea.dateMenu;
        if (!dateMenu)
            return;

        if (this._settings.get_boolean('integrate-clock'))
            dateMenu.container.hide();
        else
            dateMenu.container.show();
    }

    _toggleNativeCalendar() {
        const dateMenu = Main.panel.statusArea.dateMenu;
        if (!dateMenu?.menu)
            return;

        if (dateMenu.menu.isOpen) {
            dateMenu.menu.close(true);
            return;
        }

        dateMenu.menu.open(true);
        if (this._settings.get_boolean('integrate-clock'))
            dateMenu.menu._boxPointer?.setPosition(this._pill, 0.5);
    }

    _onPrimaryClick() {
        if (this._notifPeek) {
            const notif = this._notifPeek.notification;
            this._clearNotifPeek();
            try {
                notif?.activate();
            } catch {
                // Notification closed
            }
            return;
        }

        if (this._card.isOpen) {
            this._suppressHoverUntilExit = true;
            this._closeCard();
        } else {
            this._suppressHoverUntilExit = false;
            this._openCard();
        }
    }

    _getActorRect(actor) {
        const [x, y] = actor.get_transformed_position();
        const [w, h] = actor.get_transformed_size();
        return { x, y, w, h };
    }

    _isPointerInsideHotZone(mx, my) {
        const pillRect = this._getActorRect(this._pill);
        if (pointInRect(mx, my, pillRect, 8, 6, 8))
            return true;

        if (!this._card.isOpen)
            return false;

        const cardRect = this._getActorRect(this._card);
        if (pointInRect(mx, my, cardRect, 12, 8, 12))
            return true;

        // Bridge rectangle connecting pill bottom to card top so diagonal movement never drops
        const bridgeTop = pillRect.y + pillRect.h;
        const bridgeBottom = cardRect.y;
        if (my >= bridgeTop - 2 && my <= bridgeBottom + 4) {
            const left = Math.min(pillRect.x, cardRect.x) - 10;
            const right = Math.max(pillRect.x + pillRect.w, cardRect.x + cardRect.w) + 10;
            if (mx >= left && mx <= right)
                return true;
        }

        return false;
    }

    _startHoverMonitor() {
        if (this._hoverMonitorId)
            return;

        this._insideTicks = 0;
        this._outsideTicks = 0;

        this._hoverMonitorId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_POLL_MS, () => {
            if (!this._pill || !this._card) {
                this._hoverMonitorId = 0;
                return GLib.SOURCE_REMOVE;
            }

            const [mx, my] = global.get_pointer();

            if (this._card.isOpen) {
                if (this._isPointerInsideHotZone(mx, my) || this._card.hasFocusedInput()) {
                    this._outsideTicks = 0;
                } else {
                    this._outsideTicks += 1;
                    if (this._outsideTicks >= HOVER_CLOSE_TICKS) {
                        this._closeCard();
                        this._hoverMonitorId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                }
                return GLib.SOURCE_CONTINUE;
            }

            const pillRect = this._getActorRect(this._pill);
            const inPill = pointInRect(mx, my, pillRect, 6, 4, 4);

            if (!inPill) {
                this._suppressHoverUntilExit = false;
                this._insideTicks = 0;
                this._hoverMonitorId = 0;
                return GLib.SOURCE_REMOVE;
            }

            if (this._suppressHoverUntilExit || !this._settings.get_boolean('expand-on-hover'))
                return GLib.SOURCE_CONTINUE;

            this._insideTicks += 1;
            if (this._insideTicks >= HOVER_OPEN_TICKS) {
                this._insideTicks = 0;
                this._outsideTicks = 0;
                this._openCard();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopHoverMonitor() {
        if (this._hoverMonitorId) {
            GLib.source_remove(this._hoverMonitorId);
            this._hoverMonitorId = 0;
        }
        this._insideTicks = 0;
        this._outsideTicks = 0;
    }

    _openCard() {
        this._clearNotifPeek();
        this._pill.setExpandedState(true);
        this._card.openAnimated(this._pill);
        this._startHoverMonitor();
        this._sampleTokens();
    }

    _closeCard() {
        this._pill.setExpandedState(false);
        this._card.closeAnimated();
        this._outsideTicks = 0;
    }

    _syncPerfLoop() {
        if (this._perfTickId) {
            GLib.source_remove(this._perfTickId);
            this._perfTickId = 0;
        }
        if (this._destroyed || !this._settings)
            return;
        if (!this._settings.get_boolean('perf-in-pill')) {
            this._perfText = '';
            this._refreshPill();
            return;
        }

        const sample = async () => {
            if (this._destroyed || !this._metrics)
                return;
            const s = await this._metrics.sample();
            if (this._destroyed)
                return;
            const parts = [];
            if (s.cpuPct !== null)
                parts.push(`C ${s.cpuPct}%`);
            if (s.gpuPct !== null)
                parts.push(`G ${s.gpuPct}%`);
            if (s.ramPct !== null)
                parts.push(`R ${s.ramPct}%`);
            this._perfText = parts.join(' ');
            this._refreshPill();
        };

        sample();
        this._perfTickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, PILL_PERF_TICK_SEC, () => {
            if (this._destroyed || !this._settings?.get_boolean('perf-in-pill')) {
                this._perfTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            sample();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _startTokenLoop() {
        this._sampleTokens();
        if (this._tokenTickId)
            return;
        this._tokenTickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, PILL_TOKENS_TICK_SEC, () => {
            if (this._destroyed || !this._tokenMonitor) {
                this._tokenTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._sampleTokens();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _sampleTokens() {
        if (this._destroyed || !this._tokenMonitor)
            return;
        try {
            const snap = await this._tokenMonitor.sample();
            if (this._destroyed)
                return;
            this._tokenSnap = snap;
            this._card?.updateTokenSnapshot(snap);
            this._updateTokenText();
        } catch {
            // Keep last valid snapshot
        }
    }

    _updateTokenText() {
        if (this._destroyed || !this._settings)
            return;
        if (!this._settings.get_boolean('show-tokens-in-pill') || !this._tokenSnap) {
            this._tokenText = '';
            this._refreshPill();
            return;
        }
        const mode = this._settings.get_string('tokens-pill-mode');
        const bucket = mode === 'today'
            ? this._tokenSnap.today
            : (mode === 'all' ? this._tokenSnap.all : this._tokenSnap.fiveH);
        this._tokenText = formatCompactTokens(bucket.billable);
        this._refreshPill();
    }

    _watchNotifications() {
        for (const source of Main.messageTray.getSources())
            this._connectNotifSource(source);

        Main.messageTray.connectObject(
            'source-added', (_tray, source) => this._connectNotifSource(source),
            this);
    }

    _connectNotifSource(source) {
        if (!source)
            return;
        source.connectObject(
            'notification-added', (_src, notification) => {
                if (!this._settings.get_boolean('show-notifications'))
                    return;
                if (!this._notifSettings.get_boolean('show-banners'))
                    return;
                if (this._card.isOpen)
                    return;

                const title = notification?.title?.trim() || source?.title?.trim() || '';
                const body = notification?.body?.trim() || '';
                if (!title)
                    return;

                this._showPeek({
                    title,
                    body,
                    gicon: notification?.gicon ?? source?.icon ?? null,
                    iconName: null,
                    notification,
                });
            },
            this);
    }

    _showPeek(peek) {
        if (this._notifTimeoutId) {
            GLib.source_remove(this._notifTimeoutId);
            this._notifTimeoutId = 0;
        }
        this._notifPeek = peek;
        this._refreshPill();

        this._notifTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, NOTIF_PEEK_DURATION_MS, () => {
            this._notifTimeoutId = 0;
            this._notifPeek = null;
            this._refreshPill();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearNotifPeek() {
        if (this._notifTimeoutId) {
            GLib.source_remove(this._notifTimeoutId);
            this._notifTimeoutId = 0;
        }
        if (this._notifPeek) {
            this._notifPeek = null;
            this._refreshPill();
        }
    }

    _startTimer(minutes) {
        this._stopTimerTick();
        this._timerState = { active: true, running: true, remainingSec: Math.max(1, minutes * 60) };
        this._startTimerTick();
        this._syncTimerUI();
    }

    _toggleTimer() {
        if (!this._timerState.active)
            return;
        this._timerState.running = !this._timerState.running;
        if (this._timerState.running)
            this._startTimerTick();
        else
            this._stopTimerTick();
        this._syncTimerUI();
    }

    _addTimerMinute() {
        if (!this._timerState.active)
            return;
        this._timerState.remainingSec += 60;
        this._syncTimerUI();
    }

    _resetTimer() {
        this._stopTimerTick();
        this._timerState = { active: false, running: false, remainingSec: 0 };
        this._syncTimerUI();
    }

    _startTimerTick() {
        if (this._timerTickId)
            return;
        this._timerTickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (!this._timerState.active || !this._timerState.running) {
                this._timerTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._timerState.remainingSec -= 1;
            if (this._timerState.remainingSec <= 0) {
                this._onTimerFinished();
                return GLib.SOURCE_REMOVE;
            }
            this._syncTimerUI();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTimerTick() {
        if (this._timerTickId) {
            GLib.source_remove(this._timerTickId);
            this._timerTickId = 0;
        }
    }

    _onTimerFinished() {
        this._timerTickId = 0;
        this._timerState = { active: false, running: false, remainingSec: 0 };
        this._syncTimerUI();

        try {
            global.display.get_sound_player().play_from_theme('complete', 'Focus timer finished', null);
        } catch {
            // Optional sound
        }

        if (!this._card.isOpen) {
            this._showPeek({
                title: 'Focus Complete',
                body: 'Timer finished',
                iconName: 'alarm-symbolic',
                gicon: null,
                notification: null,
            });
        }
    }

    _syncTimerUI() {
        this._card.updateTimerState({ ...this._timerState });
        this._refreshPill();
    }

    _getClockText() {
        const clockStr = this._wallClock.clock?.trim();
        if (clockStr)
            return clockStr;
        return GLib.DateTime.new_now_local().format('%b %-d  %H:%M') ?? '';
    }

    _refreshPill() {
        if (this._destroyed || !this._pill || !this._mpris || !this._coverCache)
            return;
        const player = this._mpris.activePlayer;
        if (player && !this._coverCache.getPlayerCoverUri(player)) {
            const trackKey = `${player.coverUrl || ''}|${player.trackArtist}|${player.trackTitle}`;
            this._coverCache.resolveForPlayer(player).then(resolvedUri => {
                if (this._destroyed || !resolvedUri || !this._mpris)
                    return;
                const cur = this._mpris.activePlayer;
                if (!cur)
                    return;
                const curKey = `${cur.coverUrl || ''}|${cur.trackArtist}|${cur.trackTitle}`;
                if (curKey === trackKey)
                    this._refreshPill();
            }).catch(() => {});
        }

        this._pill.updateView({
            clockText: this._getClockText(),
            showClock: this._settings.get_boolean('integrate-clock'),
            notifPeek: this._notifPeek,
            player,
            coverCache: this._coverCache,
            showVisualizer: this._settings.get_boolean('show-visualizer'),
            timerState: this._timerState,
            recording: Boolean(Main.screenshotUI?.screencast_in_progress),
            perfText: this._perfText,
            tokenText: this._tokenText,
        });
    }

    _refreshAll() {
        if (this._destroyed || !this._pill)
            return;
        this._refreshPill();
        if (this._card?.isOpen)
            this._card.updateDateText(GLib.DateTime.new_now_local());
    }

    disable() {
        this._destroyed = true;
        // GNOME also disables extensions when the screen locks. Keep what the user
        // would expect to find again after unlocking; a real disable clears it all.
        this._keptOverLock = Main.sessionMode.isLocked ? {
            clipboardItems: this._clipboard.items,
            shelf: this._card.takeShelfState(),
            timer: this._timerState,
            lockedAtUs: GLib.get_real_time(),
        } : null;

        Main.wm.removeKeybinding('toggle-island-shortcut');
        Main.wm.removeKeybinding('mute-mic-shortcut');

        this._stopHoverMonitor();
        this._stopTimerTick();
        if (this._perfTickId) {
            GLib.source_remove(this._perfTickId);
            this._perfTickId = 0;
        }
        if (this._tokenTickId) {
            GLib.source_remove(this._tokenTickId);
            this._tokenTickId = 0;
        }
        if (this._notifTimeoutId) {
            GLib.source_remove(this._notifTimeoutId);
            this._notifTimeoutId = 0;
        }

        for (const source of Main.messageTray.getSources())
            source.disconnectObject(this);
        Main.messageTray.disconnectObject(this);
        Main.screenshotUI?.disconnectObject(this);
        global.display.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);

        this._wallClock?.disconnectObject(this);
        this._wallClock = null;

        this._settings?.disconnectObject(this);
        this._mpris?.disconnectObject(this);
        this._pill?.disconnectObject(this);
        this._card?.disconnectObject(this);

        if (Main.panel.statusArea.dateMenu)
            Main.panel.statusArea.dateMenu.container.show();

        if (this._card) {
            if (this._card.get_parent() === Main.uiGroup)
                Main.uiGroup.remove_child(this._card);
            this._card.destroy();
            this._card = null;
        }

        this._pill?.destroy();
        this._pill = null;

        this._coverCache?.destroy();
        this._coverCache = null;

        this._clipboard?.destroy();
        this._clipboard = null;

        this._weather?.destroy();
        this._weather = null;

        this._mpris?.destroy();
        this._mpris = null;

        this._tokenMonitor?.destroy();
        this._tokenMonitor = null;

        this._metrics = null;
        this._notifSettings = null;
        this._settings = null;
    }
}
