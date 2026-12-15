#!/bin/sh
set -eu
case "$(uname -s)-$(uname -m)" in
 Linux-x86_64) target=linux-x64;;
 Darwin-arm64) target=macos-arm64;;
 Darwin-x86_64) target=macos-x64;;
 *) echo 'No cloud-display CLI binary for this platform; inspect /display/client/manifest.json.' >&2; exit 1;;
esac
origin=https://canvas.ardabot.ai
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT HUP INT TERM
curl -fSsL "$origin/display/client/$target" -o "$work/nova-cast"
curl -fSsL "$origin/display/client/$target.sha256" -o "$work/expected"
expected=$(cat "$work/expected")
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$work/nova-cast" | cut -d ' ' -f 1)
else actual=$(shasum -a 256 "$work/nova-cast" | cut -d ' ' -f 1); fi
[ "$actual" = "$expected" ] || { echo 'CLI checksum mismatch.' >&2; exit 1; }
mkdir -p "$HOME/.local/bin"
chmod 755 "$work/nova-cast"
mv "$work/nova-cast" "$HOME/.local/bin/canvas"
legacy_alias="$HOME/.local/bin/.nova-cast-$$"
ln "$HOME/.local/bin/canvas" "$legacy_alias"
mv "$legacy_alias" "$HOME/.local/bin/nova-cast"
echo "Installed Canvas: $HOME/.local/bin/canvas (nova-cast compatibility alias retained). Add $HOME/.local/bin to PATH if necessary."
echo 'Next: canvas display-connect --screen NAME --pairing-file PRIVATE_FILE --computer SELECTED_COMPUTER'
