#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="island@sam.local"
DEST_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"

glib-compile-schemas "$SRC_DIR/schemas"

mkdir -p "$DEST_DIR/schemas"
cp "$SRC_DIR/metadata.json" "$DEST_DIR/"
cp "$SRC_DIR/extension.js" "$DEST_DIR/"
cp "$SRC_DIR/mprisManager.js" "$DEST_DIR/"
cp "$SRC_DIR/systemMonitor.js" "$DEST_DIR/"
cp "$SRC_DIR/tokenMonitor.js" "$DEST_DIR/"
cp "$SRC_DIR/pillCard.js" "$DEST_DIR/"
cp "$SRC_DIR/shareServer.js" "$DEST_DIR/"
cp "$SRC_DIR/prefs.js" "$DEST_DIR/"
cp "$SRC_DIR/stylesheet.css" "$DEST_DIR/"
cp "$SRC_DIR/share_server.py" "$DEST_DIR/"
chmod +x "$DEST_DIR/share_server.py"
cp "$SRC_DIR/schemas/"*.xml "$DEST_DIR/schemas/"
cp "$SRC_DIR/schemas/gschemas.compiled" "$DEST_DIR/schemas/"

if gnome-extensions enable "$UUID" 2>/dev/null; then
    echo "Enabled $UUID"
else
    current="$(gsettings get org.gnome.shell enabled-extensions 2>/dev/null || echo '[]')"
    if [[ "$current" != *"'$UUID'"* ]]; then
        if [[ "$current" == "@as []" || "$current" == "[]" ]]; then
            gsettings set org.gnome.shell enabled-extensions "['$UUID']"
        else
            updated="${current%]*}, '$UUID']"
            gsettings set org.gnome.shell enabled-extensions "$updated"
        fi
    fi
    echo "Pre-enabled $UUID in gsettings (Log out and Log back in on Wayland to load)."
fi

echo "Installed $UUID to $DEST_DIR"
