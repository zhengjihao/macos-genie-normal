#!/usr/bin/env bash
# Install (or uninstall) the macOS Genie GNOME Shell extension for this user.
set -euo pipefail

UUID="macos-genie@thuongvo.dev"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

if [ "${1:-}" = "--uninstall" ]; then
    gnome-extensions disable "$UUID" 2>/dev/null || true
    rm -rf "$DEST"
    echo "Removed $DEST"
    exit 0
fi

command -v glib-compile-schemas >/dev/null || {
    echo "glib-compile-schemas not found (install libglib2.0-bin)"; exit 1; }

mkdir -p "$(dirname "$DEST")"
rm -rf "$DEST"
mkdir -p "$DEST/schemas"
cp "$SRC/extension.js" "$SRC/prefs.js" "$SRC/metadata.json" "$DEST/"
cp "$SRC/schemas/"*.gschema.xml "$DEST/schemas/"
glib-compile-schemas "$DEST/schemas/"

# Enable: gnome-extensions(1) refuses unknown UUIDs before the next login,
# so append to the gsettings list directly.
python3 - << 'EOF'
import ast, subprocess
cur = ast.literal_eval(subprocess.check_output(
    ['gsettings', 'get', 'org.gnome.shell', 'enabled-extensions']).decode())
uuid = 'macos-genie@thuongvo.dev'
if uuid not in cur:
    cur.append(uuid)
    subprocess.run(['gsettings', 'set', 'org.gnome.shell',
                    'enabled-extensions', str(cur)], check=True)
EOF

echo "Installed to $DEST and enabled."
echo "Log out and back in to load it (Wayland scans extensions at login)."
