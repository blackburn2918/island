import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/**
 * Runs share_server.py and reports what it prints.
 *
 * It is separate from the card so the same running server can be handed to a
 * new card: GNOME disables and re-enables extensions around the lock screen.
 * Events that arrive while nobody is listening are kept for the next listener.
 */
export class ShareServer {
    constructor(scriptPath, files) {
        this.url = '';
        this.svgPath = '';
        this._listener = null;
        this._pending = [];
        this._cancellable = new Gio.Cancellable();
        this._proc = Gio.Subprocess.new(
            ['python3', scriptPath, JSON.stringify(files)],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
        );
        this._stream = new Gio.DataInputStream({
            base_stream: this._proc.get_stdout_pipe(),
        });
        this._readLine();
    }

    setListener(listener) {
        this._listener = listener;
        while (this._listener && this._pending.length > 0)
            this._listener(...this._pending.shift());
    }

    _notify(type, payload = '') {
        if (this._listener)
            this._listener(type, payload);
        else
            this._pending.push([type, payload]);
    }

    _readLine() {
        this._stream.read_line_async(GLib.PRIORITY_DEFAULT, this._cancellable, (stream, res) => {
            let line = null;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch {
                // Cancelled or unreadable: handled as closed below
            }
            if (this._cancellable.is_cancelled())
                return;
            if (line === null) {
                this._notify('closed');
                return;
            }
            try {
                this._handleLine(line);
            } catch (e) {
                logError(e);
            }
            if (!this._cancellable.is_cancelled())
                this._readLine();
        });
    }

    _handleLine(line) {
        if (line.startsWith('READY ')) {
            const parts = line.split(' ');
            this.url = parts[1];
            this.svgPath = parts.slice(2).join(' ');
            this._notify('ready');
        } else if (line.startsWith('RECEIVED_TEXT ')) {
            this._notify('text', JSON.parse(line.slice('RECEIVED_TEXT '.length)));
        } else if (line.startsWith('RECEIVED_FILE ')) {
            this._notify('file', line.slice('RECEIVED_FILE '.length));
        }
    }

    stop() {
        this._listener = null;
        this._pending = [];
        this._cancellable.cancel();
        this._proc.force_exit();
    }
}
