#!/usr/bin/env python3
import hmac
import html
import http.server
import json
import os
import re
import secrets
import socket
import socketserver
import sys
import threading
import time
import urllib.parse
from pathlib import Path

# Minimal pure-Python QR Code SVG generator (Versions 1-4, Byte mode, ECC-L)
GF_EXP = [0] * 512
GF_LOG = [0] * 256
_x = 1
for _i in range(255):
    GF_EXP[_i] = _x
    GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    GF_EXP[_i] = GF_EXP[_i - 255]


def gf_mul(a, b):
    if a == 0 or b == 0:
        return 0
    return GF_EXP[GF_LOG[a] + GF_LOG[b]]


def rs_encode(data, ecc_len):
    gen = [1]
    for i in range(ecc_len):
        nxt = [0] * (len(gen) + 1)
        factor = GF_EXP[i]
        for j, g in enumerate(gen):
            nxt[j] ^= g
            nxt[j + 1] ^= gf_mul(g, factor)
        gen = nxt
    msg = list(data) + [0] * ecc_len
    for i in range(len(data)):
        coef = msg[i]
        if coef != 0:
            for j in range(1, len(gen)):
                msg[i + j] ^= gf_mul(gen[j], coef)
    return msg[len(data):]


# (version, total_data_bytes, ecc_bytes, align_positions)
QR_SPECS = [
    (1, 19, 7, []),
    (2, 34, 10, [6, 18]),
    (3, 55, 15, [6, 22]),
    (4, 80, 20, [6, 26]),
]


def make_qr_matrix(text):
    raw = text.encode("utf-8")
    spec = next((s for s in QR_SPECS if len(raw) + 2 <= s[1]), None)
    if spec is None:
        raw = raw[:78]
        spec = QR_SPECS[-1]

    ver, data_cap, ecc_len, align_pos = spec
    bits = []

    def push_bits(val, count):
        for b in range(count - 1, -1, -1):
            bits.append((val >> b) & 1)

    push_bits(0b0100, 4)  # Byte mode
    push_bits(len(raw), 8)
    for byte in raw:
        push_bits(byte, 8)

    max_bits = data_cap * 8
    push_bits(0, min(4, max_bits - len(bits)))
    while len(bits) % 8 != 0:
        bits.append(0)

    pad_bytes = [0xEC, 0x11]
    pad_idx = 0
    while len(bits) < max_bits:
        push_bits(pad_bytes[pad_idx % 2], 8)
        pad_idx += 1

    data_bytes = [
        int("".join(str(b) for b in bits[i : i + 8]), 2)
        for i in range(0, len(bits), 8)
    ]
    ecc_bytes = rs_encode(data_bytes, ecc_len)
    all_bytes = data_bytes + ecc_bytes

    size = 17 + ver * 4
    grid = [[None] * size for _ in range(size)]
    reserved = [[False] * size for _ in range(size)]

    def set_mod(r, c, val, res=True):
        if 0 <= r < size and 0 <= c < size:
            grid[r][c] = val
            if res:
                reserved[r][c] = True

    def place_finder(r0, c0):
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                r, c = r0 + dr, c0 + dc
                if 0 <= r < size and 0 <= c < size:
                    in_outer = 0 <= dr <= 6 and 0 <= dc <= 6
                    on_border = dr in (0, 6) or dc in (0, 6)
                    in_center = 2 <= dr <= 4 and 2 <= dc <= 4
                    set_mod(r, c, 1 if (in_outer and (on_border or in_center)) else 0)

    place_finder(0, 0)
    place_finder(0, size - 7)
    place_finder(size - 7, 0)

    for i in range(8, size - 8):
        set_mod(6, i, 1 - (i % 2))
        set_mod(i, 6, 1 - (i % 2))

    for ar in align_pos:
        for ac in align_pos:
            if reserved[ar][ac]:
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    val = 1 if (abs(dr) == 2 or abs(dc) == 2 or (dr == 0 and dc == 0)) else 0
                    set_mod(ar + dr, ac + dc, val)

    set_mod(4 * ver + 9, 8, 1)

    for i in range(9):
        if not reserved[8][i]:
            reserved[8][i] = True
        if not reserved[i][8]:
            reserved[i][8] = True
    for i in range(8):
        reserved[8][size - 1 - i] = True
        reserved[size - 1 - i][8] = True

    stream = []
    for byte in all_bytes:
        for b in range(7, -1, -1):
            stream.append((byte >> b) & 1)

    idx = 0
    up = True
    col = size - 1
    while col > 0:
        if col == 6:
            col -= 1
        rows = range(size - 1, -1, -1) if up else range(size)
        for r in rows:
            for dc in (0, -1):
                c = col + dc
                if not reserved[r][c]:
                    bit = stream[idx] if idx < len(stream) else 0
                    idx += 1
                    # Mask pattern 0: (r + c) % 2 == 0
                    grid[r][c] = bit ^ (1 if (r + c) % 2 == 0 else 0)
        up = not up
        col -= 2

    # Format info for ECC-L (01) + Mask 0 (000) -> 15-bit BCH: 0x77C4 -> 111011111000100
    fmt = [int(ch) for ch in "111011111000100"]
    f_idx = 0
    for c in range(9):
        if c != 6:
            grid[8][c] = fmt[f_idx]
            f_idx += 1
    for r in range(7, -1, -1):
        if r != 6:
            grid[r][8] = fmt[f_idx]
            f_idx += 1

    for i in range(7):
        grid[size - 1 - i][8] = fmt[i]
    for i in range(8):
        grid[8][size - 8 + i] = fmt[7 + i]

    return grid


def write_qr_svg(text, svg_path):
    grid = make_qr_matrix(text)
    size = len(grid)
    quiet = 2
    total = size + quiet * 2
    rects = []
    for r, row in enumerate(grid):
        for c, val in enumerate(row):
            if val:
                rects.append(f'<rect x="{c + quiet}" y="{r + quiet}" width="1" height="1"/>')
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" '
        f'shape-rendering="crispEdges">'
        f'<rect width="{total}" height="{total}" rx="2" fill="#ffffff"/>'
        f'<g fill="#09090b">{"".join(rects)}</g>'
        f'</svg>'
    )
    Path(svg_path).write_text(svg, encoding="utf-8")


def get_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


MAX_TEXT_BYTES = 1024 * 1024
MAX_PART_HEADER_BYTES = 16 * 1024
FILENAME_RE = re.compile(r'filename="((?:[^"\\]|\\.)*)"', re.IGNORECASE)


def emit(line):
    # One write per line, so parallel uploads cannot interleave their output
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def clean_filename(raw):
    name = raw.replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(ch for ch in name if ch.isprintable()).strip()
    if name in ("", ".", ".."):
        return "upload.bin"
    stem, ext = os.path.splitext(name)
    ext = ext[:20]
    while len((stem + ext).encode("utf-8")) > 200:
        stem = stem[:-1]
    return stem + ext


def open_unique(directory, name):
    """Create a new file, adding " (1)", " (2)"... rather than overwriting."""
    stem, ext = os.path.splitext(name)
    candidate = directory / name
    count = 0
    while True:
        try:
            return candidate, open(candidate, "xb")
        except FileExistsError:
            count += 1
            candidate = directory / f"{stem} ({count}){ext}"


def save_first_upload(rfile, length, boundary, directory):
    """Stream the first file part of a multipart body to disk, byte for byte.

    Returns the saved path, or None when the form holds no file.
    Raises ValueError when the body is malformed or cut short.
    """
    delim = b"\r\n--" + boundary
    buf = b"\r\n"  # Lets the opening boundary match the same delimiter
    remaining = length

    def fill():
        nonlocal buf, remaining
        chunk = rfile.read(min(65536, remaining)) if remaining > 0 else b""
        remaining -= len(chunk)
        buf += chunk
        return bool(chunk)

    def copy_until_delim(out):
        nonlocal buf
        keep = len(delim) - 1
        while True:
            pos = buf.find(delim)
            if pos >= 0:
                if out:
                    out.write(buf[:pos])
                buf = buf[pos + len(delim):]
                return
            if len(buf) > keep:
                if out:
                    out.write(buf[:-keep])
                buf = buf[-keep:]
            if not fill():
                raise ValueError("upload ended early")

    copy_until_delim(None)
    while True:
        while len(buf) < 2:
            if not fill():
                raise ValueError("upload ended early")
        if buf.startswith(b"--"):
            return None
        while b"\r\n\r\n" not in buf:
            if len(buf) > MAX_PART_HEADER_BYTES or not fill():
                raise ValueError("bad part header")
        head, buf = buf.split(b"\r\n\r\n", 1)
        match = FILENAME_RE.search(head.decode("utf-8", errors="replace"))
        if not match or not match.group(1):
            copy_until_delim(None)
            continue

        dest, out = open_unique(directory, clean_filename(match.group(1)))
        try:
            with out:
                copy_until_delim(out)
        except BaseException:
            dest.unlink(missing_ok=True)
            raise
        return dest


def exit_with_parent():
    """Stop sharing if GNOME Shell goes away without stopping this process."""
    parent = os.getppid()
    while os.getppid() == parent:
        time.sleep(2)
    os._exit(0)


def main():
    files_json = sys.argv[1] if len(sys.argv) > 1 else "[]"
    shared_files = [Path(p) for p in json.loads(files_json) if os.path.isfile(p)]
    recv_dir = Path.home() / "Downloads" / "IslandShare"
    recv_dir.mkdir(parents=True, exist_ok=True)
    # Only someone who scanned the QR code (or was given the URL) knows this
    token = secrets.token_urlsafe(6)
    home_path = f"/{token}/"
    svg_path = str(Path(os.environ.get("XDG_RUNTIME_DIR", "/tmp")) / "island-share-qr.svg")

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def _route(self):
            """Path after the secret token, or None when the token is wrong."""
            path = urllib.parse.urlparse(self.path).path
            given, _, rest = path.lstrip("/").partition("/")
            if not hmac.compare_digest(given.encode("utf-8", "replace"), token.encode()):
                return None
            return rest

        def do_GET(self):
            route = self._route()
            if route is None:
                self.send_error(404)
                return
            if route.startswith("download/"):
                try:
                    idx = int(route.split("/")[-1])
                    if idx < 0:
                        raise IndexError(idx)
                    fpath = shared_files[idx]
                except Exception:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header(
                    "Content-Disposition",
                    f'attachment; filename="{urllib.parse.quote(fpath.name)}"',
                )
                self.send_header("Content-Length", str(fpath.stat().st_size))
                self.end_headers()
                with open(fpath, "rb") as fh:
                    while chunk := fh.read(65536):
                        self.wfile.write(chunk)
                return

            file_items = "".join(
                f'<a class="item" href="{home_path}download/{i}"><span>{html.escape(f.name)}</span>'
                f'<span class="badge">Download</span></a>'
                for i, f in enumerate(shared_files)
            ) or '<p class="muted">No files on PC shelf right now.</p>'

            body = f"""<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Island PC Deck</title>
<style>
body{{font-family:system-ui,sans-serif;background:#09090b;color:#f4f4f6;margin:0;padding:20px}}
.card{{max-width:460px;margin:0 auto;background:#131318;border:1px solid #27272f;border-radius:20px;padding:18px}}
h2{{margin:0 0 12px;font-size:1.15rem}}
h3{{margin:18px 0 8px;font-size:.92rem;color:#a1a1aa}}
.item{{display:flex;justify-content:space-between;align-items:center;padding:10px 12px;background:#1d1d24;border-radius:12px;color:#fff;text-decoration:none;margin-bottom:8px}}
.badge{{background:#fff;color:#09090b;padding:4px 10px;border-radius:99px;font-size:.78rem;font-weight:700}}
textarea,input[type=file]{{width:100%;box-sizing:border-box;background:#1d1d24;color:#fff;border:1px solid #2c2c36;border-radius:12px;padding:10px;margin-bottom:8px}}
button{{width:100%;padding:11px;border:0;border-radius:99px;background:#fff;color:#09090b;font-weight:700;cursor:pointer}}
.muted{{color:#8b8b96;font-size:.88rem}}
</style></head><body><div class="card">
<h2>Island PC Deck</h2>
<h3>Files from Ubuntu</h3>{file_items}
<h3>Send Text to Ubuntu Clipboard</h3>
<form method="POST" action="{home_path}text"><textarea name="text" rows="2" placeholder="Paste link or note..."></textarea>
<button type="submit">Send Text</button></form>
<h3>Upload File to ~/Downloads/IslandShare</h3>
<form method="POST" action="{home_path}upload" enctype="multipart/form-data">
<input type="file" name="file" required><button type="submit">Upload File</button></form>
</div></body></html>"""
            raw_html = body.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(raw_html)))
            self.end_headers()
            self.wfile.write(raw_html)

        def do_POST(self):
            route = self._route()
            if route not in ("text", "upload"):
                self.send_error(404)
                return
            try:
                length = int(self.headers.get("Content-Length", ""))
                if length < 0:
                    raise ValueError(length)
            except ValueError:
                self.send_error(411)
                return

            if route == "text":
                if length > MAX_TEXT_BYTES:
                    self.send_error(413)
                    return
                raw = self.rfile.read(length)
                form = urllib.parse.parse_qs(raw.decode("utf-8", errors="ignore"))
                txt = (form.get("text") or [""])[0].strip()
                if txt:
                    emit(f"RECEIVED_TEXT {json.dumps(txt)}")
                self._redirect_home()
                return

            boundary = self.headers.get_boundary()
            if not boundary:
                self.send_error(400)
                return
            try:
                dest = save_first_upload(
                    self.rfile, length, boundary.encode("utf-8"), recv_dir
                )
            except ValueError:
                self.send_error(400)
                return
            except OSError:
                self.send_error(500)
                return
            if dest:
                emit(f"RECEIVED_FILE {dest}")
            self._redirect_home()

        def _redirect_home(self):
            self.send_response(303)
            self.send_header("Location", home_path)
            self.end_headers()

    class ReusableServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    server = ReusableServer(("0.0.0.0", 0), Handler)
    port = server.server_address[1]
    url = f"http://{get_lan_ip()}:{port}{home_path}"
    write_qr_svg(url, svg_path)
    emit(f"READY {url} {svg_path}")
    threading.Thread(target=exit_with_parent, daemon=True).start()
    server.serve_forever()


if __name__ == "__main__":
    main()
