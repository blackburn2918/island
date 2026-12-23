import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import Soup from 'gi://Soup?version=3.0';

const DECODER = new TextDecoder('utf-8');

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const POSITION_DRIFT_US = 400_000;
const COVER_RETRY_US = 5 * 60 * 1_000_000;
const MAX_COVER_FAILURES = 50;

const DBUS_IFACE = `
<node>
  <interface name="org.freedesktop.DBus">
    <method name="ListNames">
      <arg type="as" direction="out"/>
    </method>
    <signal name="NameOwnerChanged">
      <arg type="s"/>
      <arg type="s"/>
      <arg type="s"/>
    </signal>
  </interface>
</node>`;

const MPRIS_ROOT_IFACE = `
<node>
  <interface name="org.mpris.MediaPlayer2">
    <method name="Raise"/>
    <property name="CanRaise" type="b" access="read"/>
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
  </interface>
</node>`;

const MPRIS_PLAYER_IFACE = `
<node>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="PlayPause"/>
    <method name="Next"/>
    <method name="Previous"/>
    <method name="SetPosition">
      <arg type="o" direction="in"/>
      <arg type="x" direction="in"/>
    </method>
    <signal name="Seeked">
      <arg type="x"/>
    </signal>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Position" type="x" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
  </interface>
</node>`;

const PROPS_IFACE = `
<node>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get">
      <arg type="s" direction="in"/>
      <arg type="s" direction="in"/>
      <arg type="v" direction="out"/>
    </method>
  </interface>
</node>`;

const DBusProxy = Gio.DBusProxy.makeProxyWrapper(DBUS_IFACE);
const MprisRootProxy = Gio.DBusProxy.makeProxyWrapper(MPRIS_ROOT_IFACE);
const MprisPlayerProxy = Gio.DBusProxy.makeProxyWrapper(MPRIS_PLAYER_IFACE);
const PropsProxy = Gio.DBusProxy.makeProxyWrapper(PROPS_IFACE);

export const MprisPlayer = GObject.registerClass({
    Signals: {
        'changed': {},
        'closed': {},
    },
}, class MprisPlayer extends GObject.Object {
    _init(busName) {
        super._init();

        this._busName = busName;
        this._destroyed = false;
        this._canPlay = false;
        this._trackTitle = '';
        this._trackArtist = '';
        this._trackAlbum = '';
        this._coverUrl = '';
        this._trackId = null;
        this._lengthUs = 0;
        this._positionUs = 0;
        this._lastPositionTick = 0;
        this._wasPlaying = false;
        this._app = null;
        this._identity = '';

        this._rootProxy = new MprisRootProxy(
            Gio.DBus.session, busName, MPRIS_PATH,
            this._onRootReady.bind(this));
        this._playerProxy = new MprisPlayerProxy(
            Gio.DBus.session, busName, MPRIS_PATH,
            this._onPlayerReady.bind(this));
        this._propsProxy = new PropsProxy(
            Gio.DBus.session, busName, MPRIS_PATH,
            () => {});
    }

    get busName() {
        return this._busName;
    }

    get canPlay() {
        return this._canPlay;
    }

    get status() {
        return this._playerProxy?.PlaybackStatus ?? 'Stopped';
    }

    get isPlaying() {
        return this.status === 'Playing';
    }

    get trackTitle() {
        return this._trackTitle;
    }

    get trackArtist() {
        return this._trackArtist;
    }

    get trackAlbum() {
        return this._trackAlbum;
    }

    get coverUrl() {
        return this._coverUrl;
    }

    get lengthUs() {
        return this._lengthUs;
    }

    get canGoNext() {
        return Boolean(this._playerProxy?.CanGoNext);
    }

    get canGoPrevious() {
        return Boolean(this._playerProxy?.CanGoPrevious);
    }

    get canSeek() {
        return Boolean(this._playerProxy?.CanSeek && this._trackId && this._lengthUs > 0);
    }

    get appName() {
        return this._app?.get_name() || this._identity || 'Media';
    }

    get appIcon() {
        return this._app?.get_icon() ?? null;
    }

    get estimatedPositionUs() {
        if (!this.isPlaying || this._lastPositionTick === 0)
            return Math.min(this._positionUs, this._lengthUs || this._positionUs);

        const elapsed = GLib.get_monotonic_time() - this._lastPositionTick;
        const pos = Math.max(0, this._positionUs + elapsed);
        return this._lengthUs > 0 ? Math.min(pos, this._lengthUs) : pos;
    }

    playPause() {
        this._playerProxy?.PlayPauseAsync().catch(e => logError(e));
    }

    next() {
        this._playerProxy?.NextAsync().catch(e => logError(e));
    }

    previous() {
        this._playerProxy?.PreviousAsync().catch(e => logError(e));
    }

    seekRatio(ratio) {
        if (!this.canSeek)
            return;
        const clamped = Math.max(0, Math.min(1, ratio));
        const targetUs = Math.round(clamped * this._lengthUs);
        this._playerProxy?.SetPositionAsync(this._trackId, targetUs).catch(e => logError(e));
        this._positionUs = targetUs;
        this._lastPositionTick = GLib.get_monotonic_time();
        this.emit('changed');
    }

    raise() {
        if (this._app)
            this._app.activate();
        else if (this._rootProxy?.CanRaise)
            this._rootProxy.RaiseAsync().catch(e => logError(e));
    }

    async refreshPosition() {
        if (this._destroyed || !this._propsProxy)
            return;
        try {
            const [variant] = await this._propsProxy.GetAsync(
                'org.mpris.MediaPlayer2.Player', 'Position');
            if (this._destroyed)
                return;
            const pos = variant?.deepUnpack();
            if (typeof pos === 'number' && Number.isFinite(pos)) {
                const drift = Math.abs(pos - this.estimatedPositionUs);
                this._positionUs = Math.max(0, pos);
                this._lastPositionTick = GLib.get_monotonic_time();
                if (drift > POSITION_DRIFT_US)
                    this.emit('changed');
            }
        } catch {
            // Some players do not expose Position reliably
        }
    }

    _onRootReady() {
        if (this._destroyed || !this._rootProxy)
            return;

        this._rootProxy.connectObject(
            'notify::g-name-owner', () => {
                if (!this._rootProxy?.g_name_owner)
                    this.destroy();
            },
            'g-properties-changed', () => this._updateIdentity(),
            this);

        if (!this._rootProxy.g_name_owner) {
            this.destroy();
            return;
        }
        this._updateIdentity();
    }

    _onPlayerReady() {
        if (this._destroyed || !this._playerProxy)
            return;

        this._playerProxy.connectObject(
            'g-properties-changed', (_proxy, changed) => {
                const keys = changed ? Object.keys(changed.deepUnpack()) : [];
                this._updateState(keys.includes('Metadata') || keys.includes('PlaybackStatus'));
            },
            this);

        this._seekedId = this._playerProxy.connectSignal('Seeked', (_proxy, _sender, [posUs]) => {
            if (typeof posUs === 'number') {
                this._positionUs = Math.max(0, posUs);
                this._lastPositionTick = GLib.get_monotonic_time();
                this.emit('changed');
            }
        });

        this._updateState(true);
    }

    _updateIdentity() {
        if (!this._rootProxy)
            return;

        this._identity = this._rootProxy.Identity || '';
        const desktopEntry = this._rootProxy.DesktopEntry;
        if (desktopEntry) {
            this._app = Shell.AppSystem.get_default().lookup_app(`${desktopEntry}.desktop`);
        } else {
            this._app = null;
        }
        this.emit('changed');
    }

    _updateState(shouldFetchPos = false) {
        if (this._destroyed || !this._playerProxy)
            return;

        const rawMeta = this._playerProxy.Metadata ?? {};
        const meta = {};
        for (const key in rawMeta)
            meta[key] = rawMeta[key].deepUnpack();

        const title = typeof meta['xesam:title'] === 'string' ? meta['xesam:title'].trim() : '';
        const album = typeof meta['xesam:album'] === 'string' ? meta['xesam:album'].trim() : '';
        const artists = Array.isArray(meta['xesam:artist'])
            ? meta['xesam:artist'].filter(a => typeof a === 'string' && a.trim().length > 0)
            : [];
        const cover = typeof meta['mpris:artUrl'] === 'string' ? meta['mpris:artUrl'].trim() : '';
        const trackId = typeof meta['mpris:trackid'] === 'string' ? meta['mpris:trackid'] : null;
        const lengthVal = Number(meta['mpris:length'] ?? 0);
        const lengthUs = Number.isFinite(lengthVal) && lengthVal > 0 ? lengthVal : 0;

        const trackChanged = title !== this._trackTitle || trackId !== this._trackId;

        this._trackTitle = title;
        this._trackArtist = artists.join(', ');
        this._trackAlbum = album;
        this._coverUrl = cover;
        this._trackId = trackId;
        this._lengthUs = lengthUs;
        this._canPlay = Boolean(this._playerProxy.CanPlay) && (title.length > 0 || this.isPlaying);

        if (trackChanged) {
            this._positionUs = 0;
            this._lastPositionTick = GLib.get_monotonic_time();
        } else if (this.isPlaying !== this._wasPlaying) {
            // Keep the time played so far when pausing, and restart the clock on
            // resume. The proxy's cached Position is not used here: players never
            // announce changes to it, so it is stale.
            const now = GLib.get_monotonic_time();
            if (this._wasPlaying && this._lastPositionTick > 0)
                this._positionUs += now - this._lastPositionTick;
            this._lastPositionTick = now;
        }
        this._wasPlaying = this.isPlaying;

        if (shouldFetchPos)
            this.refreshPosition();

        this.emit('changed');
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        if (this._seekedId && this._playerProxy)
            this._playerProxy.disconnectSignal(this._seekedId);
        this._seekedId = 0;

        this._rootProxy?.disconnectObject(this);
        this._playerProxy?.disconnectObject(this);
        this._propsProxy?.disconnectObject(this);

        this._rootProxy = null;
        this._playerProxy = null;
        this._propsProxy = null;

        this.emit('closed');
    }
});

export const MprisManager = GObject.registerClass({
    Signals: {
        'players-changed': {},
    },
}, class MprisManager extends GObject.Object {
    _init() {
        super._init();
        this._players = new Map();
        this._selectedBus = null;
        this._manualSelection = false;
        this._destroyed = false;

        this._dbusProxy = new DBusProxy(
            Gio.DBus.session,
            'org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            this._onDBusReady.bind(this));
    }

    get players() {
        return [...this._players.values()].filter(p => p.canPlay || p.trackTitle.length > 0);
    }

    get activePlayer() {
        const list = this.players;
        if (list.length === 0)
            return null;

        if (this._selectedBus) {
            const selected = list.find(p => p.busName === this._selectedBus);
            if (selected)
                return selected;
        }

        const playing = list.find(p => p.isPlaying);
        return playing ?? list[0];
    }

    cyclePlayer(delta) {
        const list = this.players;
        if (list.length <= 1)
            return;
        const cur = this.activePlayer;
        const idx = Math.max(0, list.indexOf(cur));
        const nextIdx = (idx + delta + list.length) % list.length;
        this._selectedBus = list[nextIdx].busName;
        this._manualSelection = true;
        this.emit('players-changed');
    }

    _addPlayer(busName) {
        if (this._destroyed || this._players.has(busName))
            return;

        const player = new MprisPlayer(busName);
        this._players.set(busName, player);

        let wasPlaying = false;
        player.connectObject(
            'changed', () => {
                if (player.isPlaying !== wasPlaying) {
                    wasPlaying = player.isPlaying;
                    this._onPlayingChanged(player);
                }
                this.emit('players-changed');
            },
            'closed', () => {
                this._removePlayer(busName);
            },
            this);
    }

    // Follow a player when it starts, not on its every update, so a player the
    // user switched to stays selected while another one keeps playing.
    _onPlayingChanged(player) {
        if (player.isPlaying) {
            this._selectedBus = player.busName;
            this._manualSelection = false;
        } else if (this._selectedBus === player.busName && !this._manualSelection) {
            const other = this.players.find(p => p.isPlaying);
            if (other)
                this._selectedBus = other.busName;
        }
    }

    _removePlayer(busName) {
        const player = this._players.get(busName);
        if (!player)
            return;
        this._players.delete(busName);
        player.disconnectObject(this);
        player.destroy();
        if (this._selectedBus === busName)
            this._selectedBus = null;
        this.emit('players-changed');
    }

    async _onDBusReady() {
        if (this._destroyed || !this._dbusProxy)
            return;

        try {
            const [names] = await this._dbusProxy.ListNamesAsync();
            if (this._destroyed)
                return;
            for (const name of names) {
                if (name.startsWith(MPRIS_PREFIX))
                    this._addPlayer(name);
            }
        } catch (e) {
            logError(e);
        }

        this._nameOwnerId = this._dbusProxy.connectSignal(
            'NameOwnerChanged',
            (_proxy, _sender, [name, oldOwner, newOwner]) => {
                if (!name.startsWith(MPRIS_PREFIX))
                    return;
                if (oldOwner)
                    this._removePlayer(name);
                if (newOwner)
                    this._addPlayer(name);
            });
    }

    destroy() {
        this._destroyed = true;
        if (this._nameOwnerId && this._dbusProxy)
            this._dbusProxy.disconnectSignal(this._nameOwnerId);
        this._nameOwnerId = 0;
        this._dbusProxy?.disconnectObject(this);
        this._dbusProxy = null;

        for (const player of this._players.values()) {
            player.disconnectObject(this);
            player.destroy();
        }
        this._players.clear();
    }
});

function encodeQuery(params) {
    return Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null && String(v).length > 0)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join('&');
}

function cleanTrackMeta(artist, title) {
    const cleanArtist = (artist || '')
        .split(',')[0]
        .replace(/\s*-\s*Topic$/i, '')
        .trim();
    const cleanTitle = (title || '')
        .replace(/\s*[\(\[]\s*(official|lyric|audio|music\s*video|hd|4k|remastered)[^\)\]]*[\)\]]/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    return { artist: cleanArtist, title: cleanTitle };
}

function soupGetJson(session, url) {
    return new Promise((resolve, reject) => {
        const msg = Soup.Message.new('GET', url);
        msg.request_headers.append('User-Agent', 'IslandGNOME/2.0');
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
            try {
                const bytes = sess.send_and_read_finish(res);
                if (msg.status_code !== 200 || !bytes) {
                    resolve(null);
                    return;
                }
                resolve(JSON.parse(DECODER.decode(bytes.get_data())));
            } catch (e) {
                reject(e);
            }
        });
    });
}

export class CoverCache {
    constructor() {
        this._session = new Soup.Session({ timeout: 8 });
        this._cache = new Map();
        this._inFlight = new Map();
        this._failedAtUs = new Map();
        this._dirPath = `${GLib.get_user_runtime_dir()}/island-covers`;
        GLib.mkdir_with_parents(this._dirPath, 0o700);
    }

    // The pill asks again on every refresh, so a failed cover waits before a retry
    _failedRecently(key) {
        const at = this._failedAtUs.get(key);
        return at !== undefined && GLib.get_monotonic_time() - at < COVER_RETRY_US;
    }

    _markFailed(key) {
        if (this._failedAtUs.size >= MAX_COVER_FAILURES)
            this._failedAtUs.clear();
        this._failedAtUs.set(key, GLib.get_monotonic_time());
    }

    _playerCacheKey(player) {
        if (!player)
            return '';
        return `meta:${(player.trackArtist || '').toLowerCase()}|${(player.trackTitle || '').toLowerCase()}|${(player.trackAlbum || '').toLowerCase()}`;
    }

    getPlayerCoverUri(player) {
        if (!player)
            return null;
        const direct = this.getCachedUri(player.coverUrl);
        if (direct)
            return direct;
        const metaKey = this._playerCacheKey(player);
        return metaKey ? (this._cache.get(metaKey) ?? null) : null;
    }

    getCachedUri(rawUrl) {
        if (!rawUrl)
            return null;
        if (rawUrl.startsWith('file://')) {
            try {
                const file = Gio.File.new_for_uri(rawUrl);
                return file.query_exists(null) ? rawUrl : null;
            } catch {
                return null;
            }
        }
        if (rawUrl.startsWith('/')) {
            return GLib.file_test(rawUrl, GLib.FileTest.EXISTS)
                ? Gio.File.new_for_path(rawUrl).get_uri()
                : null;
        }
        return this._cache.get(rawUrl) ?? null;
    }

    async resolveForPlayer(player) {
        if (!player)
            return null;

        const existing = this.getPlayerCoverUri(player);
        if (existing)
            return existing;

        const direct = await this.resolve(player.coverUrl);
        if (direct)
            return direct;

        const metaKey = this._playerCacheKey(player);
        if (!metaKey || (!player.trackTitle && !player.trackArtist))
            return null;
        if (this._cache.has(metaKey))
            return this._cache.get(metaKey);
        if (this._inFlight.has(metaKey))
            return this._inFlight.get(metaKey);
        if (this._failedRecently(metaKey))
            return null;

        const promise = (async () => {
            const { artist, title } = cleanTrackMeta(player.trackArtist, player.trackTitle);
            const term = [artist, title].filter(Boolean).join(' ').trim();
            if (!term)
                return null;

            try {
                const searchUrl = `https://itunes.apple.com/search?${encodeQuery({
                    term,
                    media: 'music',
                    limit: 1,
                })}`;
                const data = await soupGetJson(this._session, searchUrl);
                const art100 = data?.results?.[0]?.artworkUrl100;
                if (!art100) {
                    this._cache.set(metaKey, null);
                    return null;
                }
                const art300 = art100.replace('100x100bb', '300x300bb');
                const uri = await this._downloadHttpUri(art300);
                if (uri)
                    this._cache.set(metaKey, uri);
                else
                    this._markFailed(metaKey);
                return uri;
            } catch {
                this._markFailed(metaKey);
                return null;
            }
        })();

        this._inFlight.set(metaKey, promise);
        try {
            return await promise;
        } finally {
            this._inFlight.delete(metaKey);
        }
    }

    async resolve(rawUrl) {
        const clean = (rawUrl || '').trim();
        if (!clean)
            return null;

        const existing = this.getCachedUri(clean);
        if (existing !== null)
            return existing;

        if (this._cache.has(clean))
            return this._cache.get(clean);

        if (this._inFlight.has(clean))
            return this._inFlight.get(clean);
        if (this._failedRecently(clean))
            return null;

        const promise = (async () => {
            if (clean.startsWith('data:image/'))
                return this._saveDataUri(clean);

            if (clean.startsWith('http://') || clean.startsWith('https://')) {
                const uri = await this._downloadHttpUri(clean);
                if (!uri)
                    this._markFailed(clean);
                return uri;
            }

            return null;
        })();

        this._inFlight.set(clean, promise);
        try {
            return await promise;
        } finally {
            this._inFlight.delete(clean);
        }
    }

    _saveDataUri(dataUri) {
        const comma = dataUri.indexOf(',');
        if (comma < 0)
            return null;
        const header = dataUri.slice(0, comma);
        if (!header.includes(';base64'))
            return null;

        try {
            const bytes = GLib.base64_decode(dataUri.slice(comma + 1));
            const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, dataUri, -1);
            const destPath = `${this._dirPath}/${hash.slice(0, 24)}.img`;
            const file = Gio.File.new_for_path(destPath);
            file.replace_contents(bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            const uri = file.get_uri();
            this._cache.set(dataUri, uri);
            return uri;
        } catch {
            return null;
        }
    }

    async _downloadHttpUri(url) {
        try {
            const msg = Soup.Message.new('GET', url);
            msg.request_headers.append('User-Agent', 'IslandGNOME/2.0');
            const bytes = await new Promise((resolve, reject) => {
                this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
                    try {
                        resolve(sess.send_and_read_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            if (msg.status_code !== 200 || !bytes)
                return null;

            const raw = bytes.get_data();
            if (!raw || raw.length === 0)
                return null;

            const ctype = msg.response_headers?.get_content_type?.()?.[0] ?? '';
            const ext = ctype.includes('png') ? 'png' : 'jpg';
            const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, url, -1);
            const destPath = `${this._dirPath}/${hash.slice(0, 24)}.${ext}`;
            const file = Gio.File.new_for_path(destPath);
            await new Promise((resolve, reject) => {
                file.replace_contents_bytes_async(
                    bytes,
                    null,
                    false,
                    Gio.FileCreateFlags.REPLACE_DESTINATION,
                    null,
                    (f, res) => {
                        try {
                            f.replace_contents_finish(res);
                            resolve();
                        } catch (e) {
                            reject(e);
                        }
                    }
                );
            });

            if (this._cache.size >= 30) {
                const oldestKey = this._cache.keys().next().value;
                this._cache.delete(oldestKey);
            }
            const uri = file.get_uri();
            this._cache.set(url, uri);
            return uri;
        } catch {
            return null;
        }
    }

    destroy() {
        this._session?.abort();
        this._session = null;
        this._inFlight.clear();
        for (const uri of this._cache.values()) {
            if (uri?.startsWith('file://')) {
                try {
                    Gio.File.new_for_uri(uri).delete(null);
                } catch {
                    // Ignore cleanup errors
                }
            }
        }
        this._cache.clear();
    }
}

export function parseLrc(lrcText) {
    if (!lrcText)
        return [];
    const lines = [];
    const regex = /^\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$/;
    for (const raw of lrcText.split('\n')) {
        const match = raw.trim().match(regex);
        if (!match)
            continue;
        const mins = Number.parseInt(match[1], 10);
        const secs = Number.parseInt(match[2], 10);
        const fracRaw = match[3] ?? '0';
        const ms = Number.parseInt(fracRaw.padEnd(3, '0').slice(0, 3), 10);
        const text = match[4].trim();
        if (!text)
            continue;
        const timeUs = ((mins * 60 + secs) * 1000 + ms) * 1000;
        lines.push({ timeUs, text });
    }
    lines.sort((a, b) => a.timeUs - b.timeUs);
    return lines;
}

export class LyricsFetcher {
    constructor() {
        this._session = new Soup.Session({ timeout: 8 });
        this._cache = new Map();
    }

    async fetch(artist, title, album = '', durationSec = 0) {
        const cleaned = cleanTrackMeta(artist, title);
        const rawTitle = (title || '').trim();
        const cleanTitle = cleaned.title || rawTitle;
        const cleanArtist = cleaned.artist;
        if (!cleanTitle)
            return { synced: [], plain: '' };

        const key = `${cleanArtist.toLowerCase()}|${cleanTitle.toLowerCase()}`;
        if (this._cache.has(key))
            return this._cache.get(key);

        try {
            const getParams = {
                track_name: cleanTitle,
                artist_name: cleanArtist,
                album_name: (album || '').trim(),
            };
            if (durationSec > 0)
                getParams.duration = Math.round(durationSec);

            let match = await soupGetJson(
                this._session,
                `https://lrclib.net/api/get?${encodeQuery(getParams)}`
            );

            if (!match || (!match.syncedLyrics && !match.plainLyrics)) {
                const query = [cleanArtist, cleanTitle].filter(Boolean).join(' ');
                const list = await soupGetJson(
                    this._session,
                    `https://lrclib.net/api/search?${encodeQuery({ q: query })}`
                );
                if (Array.isArray(list) && list.length > 0) {
                    match = list.find(item => item.syncedLyrics)
                        ?? list.find(item => item.plainLyrics)
                        ?? null;
                }
            }

            if (!match) {
                const empty = { synced: [], plain: '' };
                this._cache.set(key, empty);
                return empty;
            }

            const synced = parseLrc(match.syncedLyrics || '');
            const plain = (match.plainLyrics || '').trim();
            const result = { synced, plain };
            this._cache.set(key, result);
            return result;
        } catch {
            return { synced: [], plain: '' };
        }
    }

    destroy() {
        this._session?.abort();
        this._session = null;
        this._cache.clear();
    }
}
