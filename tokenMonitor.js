import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DECODER = new TextDecoder('utf-8');
const HOME = GLib.get_home_dir();
const BRAIN_ROOTS = [
    `${HOME}/.gemini/antigravity/brain`,
    `${HOME}/.gemini/antigravity-ide/brain`,
    `${HOME}/.gemini/antigravity-cli/brain`,
];

const FIVE_H_MS = 5 * 3600 * 1000;
const DAY_24_MS = 24 * 3600 * 1000;
const WEEK_7_MS = 7 * 86400 * 1000;

export function formatCompactTokens(value) {
    const n = Number(value || 0);
    const abs = Math.abs(n);
    if (abs >= 1_000_000_000)
        return `${(n / 1_000_000_000).toFixed(2)}B`;
    if (abs >= 1_000_000)
        return `${(n / 1_000_000).toFixed(abs >= 100_000_000 ? 0 : 1)}M`;
    if (abs >= 1_000)
        return `${(n / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}K`;
    return `${Math.round(n)}`;
}

function enumerateChildrenAsync(dir, attrs, cancellable) {
    return new Promise((resolve, reject) => {
        dir.enumerate_children_async(
            attrs,
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (src, res) => {
                try {
                    const enumerator = src.enumerate_children_finish(res);
                    const items = [];
                    const readNext = () => {
                        enumerator.next_files_async(
                            32,
                            GLib.PRIORITY_DEFAULT,
                            cancellable,
                            (en, r2) => {
                                try {
                                    const batch = en.next_files_finish(r2);
                                    if (!batch || batch.length === 0) {
                                        try {
                                            en.close(null);
                                        } catch {
                                            // Ignore close errors
                                        }
                                        resolve(items);
                                        return;
                                    }
                                    items.push(...batch);
                                    readNext();
                                } catch (e) {
                                    try {
                                        en.close(null);
                                    } catch {
                                        // Ignore close errors
                                    }
                                    reject(e);
                                }
                            }
                        );
                    };
                    readNext();
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function queryInfoAsync(file, attrs, cancellable) {
    return new Promise((resolve, reject) => {
        file.query_info_async(
            attrs,
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (src, res) => {
                try {
                    resolve(src.query_info_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function loadContentsAsync(file, cancellable) {
    return new Promise((resolve, reject) => {
        file.load_contents_async(cancellable, (src, res) => {
            try {
                const [ok, bytes] = src.load_contents_finish(res);
                if (!ok) {
                    reject(new Error('load_contents failed'));
                    return;
                }
                resolve(DECODER.decode(bytes));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function parseTranscriptText(text) {
    const steps = [];
    let start = 0;
    const len = text.length;
    while (start < len) {
        let end = text.indexOf('\n', start);
        if (end < 0)
            end = len;
        const line = text.slice(start, end).trim();
        start = end + 1;

        if (!line || (!line.includes('input_tokens') && !line.includes('output_tokens') && !line.includes('cache_read_tokens')))
            continue;

        let obj;
        try {
            obj = JSON.parse(line);
        } catch {
            continue;
        }
        if (!('input_tokens' in obj) && !('output_tokens' in obj) && !('cache_read_tokens' in obj))
            continue;

        const inp = Number(obj.input_tokens || 0);
        const out = Number(obj.output_tokens || 0);
        const cac = Number(obj.cache_read_tokens || 0);
        const tsMs = obj.created_at ? Date.parse(obj.created_at) : 0;
        const validTs = Number.isFinite(tsMs) ? tsMs : 0;
        steps.push([validTs, inp, out, cac]);
    }
    return { steps };
}

function startOfLocalDayMs(nowMs) {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
}

export class TokenMonitor {
    constructor() {
        this._fileCache = new Map();
        this._cancellable = new Gio.Cancellable();
        this._sampling = false;
        this._lastSnapshot = this._emptySnapshot();
    }

    _emptySnapshot() {
        return {
            fiveH: { input: 0, output: 0, cache: 0, billable: 0, total: 0, steps: 0 },
            today: { input: 0, output: 0, cache: 0, billable: 0, total: 0, steps: 0 },
            day24: { input: 0, output: 0, cache: 0, billable: 0, total: 0, steps: 0 },
            week7: { input: 0, output: 0, cache: 0, billable: 0, total: 0, steps: 0 },
            all: { input: 0, output: 0, cache: 0, billable: 0, total: 0, steps: 0 },
            cacheHitPct: 0,
            chats: 0,
            updatedAtMs: 0,
        };
    }

    get lastSnapshot() {
        return this._lastSnapshot;
    }

    async sample() {
        if (this._sampling || !this._cancellable || this._cancellable.is_cancelled())
            return this._lastSnapshot;

        this._sampling = true;
        try {
            const foundPaths = new Set();
            const toCheck = [];

            for (const rootPath of BRAIN_ROOTS) {
                const rootFile = Gio.File.new_for_path(rootPath);
                if (!rootFile.query_exists(null))
                    continue;
                let entries = [];
                try {
                    entries = await enumerateChildrenAsync(
                        rootFile,
                        'standard::name,standard::type',
                        this._cancellable
                    );
                } catch {
                    continue;
                }
                for (const info of entries) {
                    if (info.get_file_type() !== Gio.FileType.DIRECTORY)
                        continue;
                    const convId = info.get_name();
                    if (!convId || convId === 'tempmediaStorage')
                        continue;
                    const txPath = `${rootPath}/${convId}/.system_generated/logs/transcript.jsonl`;
                    toCheck.push({ convId, txPath });
                }
            }

            const convMap = new Map();
            const batchSize = 6;
            for (let i = 0; i < toCheck.length; i += batchSize) {
                if (!this._cancellable || this._cancellable.is_cancelled())
                    return this._lastSnapshot;
                const slice = toCheck.slice(i, i + batchSize);
                await Promise.all(slice.map(async ({ convId, txPath }) => {
                    const file = Gio.File.new_for_path(txPath);
                    let fInfo;
                    try {
                        fInfo = await queryInfoAsync(
                            file,
                            'standard::size,time::modified,time::modified-usec',
                            this._cancellable
                        );
                    } catch {
                        return;
                    }
                    foundPaths.add(txPath);
                    const size = fInfo.get_size();
                    const mtimeKey = `${fInfo.get_attribute_uint64('time::modified')}:${fInfo.get_attribute_uint32('time::modified-usec')}`;
                    const cached = this._fileCache.get(txPath);
                    let parsed;
                    if (cached && cached.size === size && cached.mtimeKey === mtimeKey) {
                        parsed = cached.parsed;
                    } else {
                        try {
                            const text = await loadContentsAsync(file, this._cancellable);
                            parsed = parseTranscriptText(text);
                            this._fileCache.set(txPath, { size, mtimeKey, parsed });
                        } catch {
                            parsed = cached?.parsed ?? null;
                        }
                    }
                    if (!parsed || parsed.steps.length === 0)
                        return;

                    const prev = convMap.get(convId);
                    if (!prev || parsed.steps.length > prev.steps.length)
                        convMap.set(convId, parsed);
                }));
            }

            for (const key of this._fileCache.keys()) {
                if (!foundPaths.has(key))
                    this._fileCache.delete(key);
            }

            const nowMs = Date.now();
            const cut5h = nowMs - FIVE_H_MS;
            const cutToday = startOfLocalDayMs(nowMs);
            const cut24h = nowMs - DAY_24_MS;
            const cut7d = nowMs - WEEK_7_MS;

            const snap = this._emptySnapshot();
            snap.chats = convMap.size;
            snap.updatedAtMs = nowMs;

            const addTo = (bucket, inp, out, cac) => {
                bucket.input += inp;
                bucket.output += out;
                bucket.cache += cac;
                bucket.billable += inp + out;
                bucket.total += inp + out + cac;
                bucket.steps += 1;
            };

            for (const parsed of convMap.values()) {
                for (const [tsMs, inp, out, cac] of parsed.steps) {
                    addTo(snap.all, inp, out, cac);
                    if (tsMs >= cut7d)
                        addTo(snap.week7, inp, out, cac);
                    if (tsMs >= cut24h)
                        addTo(snap.day24, inp, out, cac);
                    if (tsMs >= cutToday)
                        addTo(snap.today, inp, out, cac);
                    if (tsMs >= cut5h)
                        addTo(snap.fiveH, inp, out, cac);
                }
            }

            const prompt = snap.all.input + snap.all.cache;
            snap.cacheHitPct = prompt > 0 ? Math.round((snap.all.cache / prompt) * 1000) / 10 : 0;

            this._lastSnapshot = snap;
            return snap;
        } finally {
            this._sampling = false;
        }
    }

    destroy() {
        this._cancellable?.cancel();
        this._cancellable = null;
        this._fileCache.clear();
    }
}
