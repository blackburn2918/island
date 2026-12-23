import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

const DECODER = new TextDecoder('utf-8');
const MAX_CLIPBOARD_ITEMS = 15;
// Set by password managers such as KeePassXC on text that must not be recorded
const SECRET_MIME_TYPE = 'x-kde-passwordManagerHint';
const WEATHER_CACHE_TTL_US = 20 * 60 * 1_000_000;

function readFileAsync(path, cancellable) {
    return new Promise((resolve, reject) => {
        const file = Gio.File.new_for_path(path);
        file.load_contents_async(cancellable, (src, res) => {
            try {
                const [ok, contents] = src.load_contents_finish(res);
                if (!ok) {
                    reject(new Error(`Failed to read ${path}`));
                    return;
                }
                resolve(DECODER.decode(contents));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function readFileSyncTrim(path) {
    try {
        const [ok, contents] = GLib.file_get_contents(path);
        if (!ok)
            return null;
        return DECODER.decode(contents).trim();
    } catch {
        return null;
    }
}

function discoverCpuTempPath() {
    const hwmonRoot = '/sys/class/hwmon';
    const candidates = { primary: null, secondary: null, fallback: null };

    try {
        const dir = Gio.File.new_for_path(hwmonRoot);
        const enumerator = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const entryPath = `${hwmonRoot}/${info.get_name()}`;
            const sensorName = readFileSyncTrim(`${entryPath}/name`);
            if (!sensorName)
                continue;

            const isIntel = sensorName === 'coretemp';
            const isAmd = sensorName === 'k10temp' || sensorName === 'zenpower';
            const isAcpi = sensorName === 'acpitz';
            if (!isIntel && !isAmd && !isAcpi)
                continue;

            const subDir = Gio.File.new_for_path(entryPath);
            const subEnum = subDir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let firstInput = null;
            let preferredInput = null;
            let subInfo;

            while ((subInfo = subEnum.next_file(null)) !== null) {
                const fname = subInfo.get_name();
                if (!/^temp\d+_input$/.test(fname))
                    continue;

                const inputPath = `${entryPath}/${fname}`;
                if (!firstInput)
                    firstInput = inputPath;

                const label = readFileSyncTrim(`${entryPath}/${fname.replace('_input', '_label')}`) || '';
                if ((isIntel && /package\s*id\s*0/i.test(label)) ||
                    (isAmd && /^(tctl|tdie)$/i.test(label))) {
                    preferredInput = inputPath;
                    break;
                }
            }
            subEnum.close(null);

            const chosen = preferredInput || firstInput;
            if (!chosen)
                continue;

            if (isIntel || isAmd) {
                if (preferredInput && !candidates.primary)
                    candidates.primary = preferredInput;
                else if (!candidates.secondary)
                    candidates.secondary = chosen;
            } else if (isAcpi && !candidates.fallback) {
                candidates.fallback = chosen;
            }
        }
        enumerator.close(null);
    } catch {
        // Fallback below
    }

    if (candidates.primary)
        return candidates.primary;
    if (candidates.secondary)
        return candidates.secondary;
    if (candidates.fallback)
        return candidates.fallback;

    const tz0 = '/sys/class/thermal/thermal_zone0/temp';
    return GLib.file_test(tz0, GLib.FileTest.EXISTS) ? tz0 : null;
}

export function formatSpeedBps(bytesPerSec) {
    if (!Number.isFinite(bytesPerSec) || bytesPerSec < 0)
        return '0 KB/s';
    if (bytesPerSec >= 1024 * 1024)
        return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
    return `${Math.round(bytesPerSec / 1024)} KB/s`;
}

export class SystemMetrics {
    constructor() {
        this._prevCpu = null;
        this._prevNet = null;
        this._cpuTempPath = discoverCpuTempPath();
        this._nvidiaSmiPath = GLib.find_program_in_path('nvidia-smi');
        this._gpuQueryInFlight = false;
        this._lastGpu = { pct: null, tempC: null, vramUsedGB: null, vramTotalGB: null };
    }

    async sample(cancellable = null) {
        const [cpuRes, memRes, tempRes, gpuRes, netRes] = await Promise.allSettled([
            this._readCpuPct(cancellable),
            this._readMemory(cancellable),
            this._readCpuTemp(cancellable),
            this._readGpu(cancellable),
            this._readNetSpeed(cancellable),
        ]);

        return {
            cpuPct: cpuRes.status === 'fulfilled' ? cpuRes.value : null,
            cpuTempC: tempRes.status === 'fulfilled' ? tempRes.value : null,
            ramPct: memRes.status === 'fulfilled' ? memRes.value.pct : null,
            ramUsedGB: memRes.status === 'fulfilled' ? memRes.value.usedGB : null,
            ramTotalGB: memRes.status === 'fulfilled' ? memRes.value.totalGB : null,
            gpuPct: gpuRes.status === 'fulfilled' ? gpuRes.value.pct : null,
            gpuTempC: gpuRes.status === 'fulfilled' ? gpuRes.value.tempC : null,
            netRxBps: netRes.status === 'fulfilled' ? netRes.value.rxBps : 0,
            netTxBps: netRes.status === 'fulfilled' ? netRes.value.txBps : 0,
        };
    }

    async _readCpuPct(cancellable) {
        const text = await readFileAsync('/proc/stat', cancellable);
        const firstLine = text.split('\n', 1)[0];
        const parts = firstLine.trim().split(/\s+/);
        if (parts[0] !== 'cpu' || parts.length < 5)
            return null;

        const nums = parts.slice(1, 9).map(v => Number.parseInt(v, 10) || 0);
        const idle = (nums[3] ?? 0) + (nums[4] ?? 0);
        const total = nums.reduce((acc, v) => acc + v, 0);

        const prev = this._prevCpu;
        this._prevCpu = { idle, total };
        if (!prev)
            return null;

        const dTotal = total - prev.total;
        const dIdle = idle - prev.idle;
        if (dTotal <= 0)
            return 0;
        return Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
    }

    async _readMemory(cancellable) {
        const text = await readFileAsync('/proc/meminfo', cancellable);
        let totalKiB = 0;
        let availKiB = -1;
        for (const line of text.split('\n')) {
            if (line.startsWith('MemTotal:'))
                totalKiB = Number.parseInt(line.slice(9), 10) || 0;
            else if (line.startsWith('MemAvailable:'))
                availKiB = Number.parseInt(line.slice(13), 10) || 0;
        }
        if (totalKiB <= 0 || availKiB < 0)
            return { pct: null, usedGB: null, totalGB: null };

        const usedKiB = Math.max(0, totalKiB - availKiB);
        return {
            pct: Math.round((usedKiB / totalKiB) * 100),
            usedGB: (usedKiB / (1024 * 1024)).toFixed(1),
            totalGB: (totalKiB / (1024 * 1024)).toFixed(1),
        };
    }

    async _readCpuTemp(cancellable) {
        if (!this._cpuTempPath)
            return null;
        const raw = await readFileAsync(this._cpuTempPath, cancellable);
        const milli = Number.parseInt(raw.trim(), 10);
        return Number.isFinite(milli) ? Math.round(milli / 1000) : null;
    }

    async _readNetSpeed(cancellable) {
        const text = await readFileAsync('/proc/net/dev', cancellable);
        let rxBytes = 0;
        let txBytes = 0;
        for (const line of text.split('\n').slice(2)) {
            const idx = line.indexOf(':');
            if (idx < 0)
                continue;
            const iface = line.slice(0, idx).trim();
            if (!iface || iface === 'lo')
                continue;
            const cols = line.slice(idx + 1).trim().split(/\s+/);
            rxBytes += Number.parseInt(cols[0], 10) || 0;
            txBytes += Number.parseInt(cols[8], 10) || 0;
        }

        const nowUs = GLib.get_monotonic_time();
        const prev = this._prevNet;
        this._prevNet = { rxBytes, txBytes, nowUs };
        if (!prev)
            return { rxBps: 0, txBps: 0 };

        const dtSec = Math.max(0.2, (nowUs - prev.nowUs) / 1_000_000);
        return {
            rxBps: Math.max(0, (rxBytes - prev.rxBytes) / dtSec),
            txBps: Math.max(0, (txBytes - prev.txBytes) / dtSec),
        };
    }

    _readGpu(cancellable) {
        if (!this._nvidiaSmiPath || this._gpuQueryInFlight)
            return Promise.resolve(this._lastGpu);

        this._gpuQueryInFlight = true;
        return new Promise(resolve => {
            try {
                const proc = Gio.Subprocess.new(
                    [
                        this._nvidiaSmiPath,
                        '--query-gpu=utilization.gpu,temperature.gpu',
                        '--format=csv,noheader,nounits',
                    ],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                );
                proc.communicate_utf8_async(null, cancellable, (sub, res) => {
                    this._gpuQueryInFlight = false;
                    try {
                        const [, stdout] = sub.communicate_utf8_finish(res);
                        if (sub.get_successful() && stdout) {
                            const cols = stdout.trim().split('\n', 1)[0].split(',').map(s => s.trim());
                            const pct = Number.parseFloat(cols[0]);
                            const tempC = Number.parseFloat(cols[1]);
                            this._lastGpu = {
                                pct: Number.isFinite(pct) ? Math.round(pct) : null,
                                tempC: Number.isFinite(tempC) ? Math.round(tempC) : null,
                            };
                        }
                    } catch {
                        // Keep previous GPU sample
                    }
                    resolve(this._lastGpu);
                });
            } catch {
                this._gpuQueryInFlight = false;
                resolve(this._lastGpu);
            }
        });
    }
}

export const ClipboardManager = GObject.registerClass({
    Signals: {
        'changed': {},
    },
}, class ClipboardManager extends GObject.Object {
    _init(items = []) {
        super._init();
        this._items = items;
        this._clipboard = St.Clipboard.get_default();
        this._selection = global.display.get_selection();
        this._ignoreNext = '';

        this._selection.connectObject('owner-changed', (_sel, selectionType) => {
            if (selectionType === Meta.SelectionType.SELECTION_CLIPBOARD)
                this._captureCurrent();
        }, this);

        this._captureCurrent();
    }

    get items() {
        return this._items;
    }

    _captureCurrent() {
        const mimeTypes = this._selection.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD);
        if (mimeTypes.includes(SECRET_MIME_TYPE))
            return;
        this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (_cb, text) => {
            const clean = typeof text === 'string' ? text.trim() : '';
            if (!clean)
                return;
            if (clean === this._ignoreNext) {
                this._ignoreNext = '';
                return;
            }
            this.pushText(clean);
        });
    }

    pushText(text) {
        const clean = text.trim();
        if (!clean)
            return;

        const existingIdx = this._items.findIndex(item => item.text === clean);
        let pinned = false;
        if (existingIdx >= 0) {
            pinned = this._items[existingIdx].pinned;
            this._items.splice(existingIdx, 1);
        }

        const entry = { text: clean, pinned };
        const pinnedItems = this._items.filter(i => i.pinned);
        const normalItems = this._items.filter(i => !i.pinned);

        if (pinned)
            pinnedItems.unshift(entry);
        else
            normalItems.unshift(entry);

        this._items = [...pinnedItems, ...normalItems].slice(0, MAX_CLIPBOARD_ITEMS);
        this.emit('changed');
    }

    copyItem(index) {
        const item = this._items[index];
        if (!item)
            return;
        this._ignoreNext = item.text;
        this._clipboard.set_text(St.ClipboardType.CLIPBOARD, item.text);
    }

    togglePin(index) {
        const item = this._items[index];
        if (!item)
            return;
        item.pinned = !item.pinned;
        const pinnedItems = this._items.filter(i => i.pinned);
        const normalItems = this._items.filter(i => !i.pinned);
        this._items = [...pinnedItems, ...normalItems];
        this.emit('changed');
    }

    removeItem(index) {
        if (index < 0 || index >= this._items.length)
            return;
        this._items.splice(index, 1);
        this.emit('changed');
    }

    clearUnpinned() {
        this._items = this._items.filter(i => i.pinned);
        this.emit('changed');
    }

    destroy() {
        this._selection?.disconnectObject(this);
        this._selection = null;
    }
});

export class WeatherClient {
    constructor() {
        this._session = new Soup.Session({ timeout: 8 });
        this._cached = null;
        this._cachedCity = null;
        this._cachedAtUs = 0;
    }

    async fetch(city = '') {
        const cleanCity = (city || '').trim();
        const nowUs = GLib.get_monotonic_time();
        if (this._cached && this._cachedCity === cleanCity &&
            nowUs - this._cachedAtUs < WEATHER_CACHE_TTL_US) {
            return this._cached;
        }

        const pathCity = cleanCity ? encodeURIComponent(cleanCity) : '';
        const url = `https://wttr.in/${pathCity}?format=j1`;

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
                return this._cached;

            const data = JSON.parse(DECODER.decode(bytes.get_data()));
            const current = data.current_condition?.[0];
            const area = data.nearest_area?.[0];
            if (!current)
                return this._cached;

            const cityLabel = cleanCity || area?.areaName?.[0]?.value || 'Local';
            const tempC = current.temp_C ?? '--';
            const desc = current.weatherDesc?.[0]?.value ?? '';
            this._cached = { city: cityLabel, tempC, desc };
            this._cachedCity = cleanCity;
            this._cachedAtUs = nowUs;
            return this._cached;
        } catch {
            return this._cached;
        }
    }

    destroy() {
        this._session?.abort();
        this._session = null;
    }
}
