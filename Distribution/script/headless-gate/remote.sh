#!/bin/sh
set -eu
test -n "${SSH_CONNECTION:-}"
test -z "${DISPLAY:-}"
test -z "${WAYLAND_DISPLAY:-}"
test ! -t 0
test ! -e "$HOME/.local/bin/nova-cast"
test ! -e "$HOME/.nova-local"
test ! -e /usr/bin/Xorg
test ! -e /usr/bin/Xvfb
unset NOVA_HOST_HELPER NOVA_SINK NOVA_LOCAL_STATE_DIR NOVA_ORIGIN
unset NOVA_CAST_INSTALL_DIR NOVA_CAST_VERSION NOVA_CAST_TEST_UNAME_S NOVA_CAST_TEST_UNAME_M
export NOVA_HOST_CHROME=/opt/chrome-linux64/chrome
mkdir -p "$HOME/evidence"
"$NOVA_HOST_CHROME" --version > "$HOME/evidence/chrome-version.txt"
# Distinguish a machine/sandbox prerequisite failure from nova-cast startup.
timeout 30 "$NOVA_HOST_CHROME" --headless=new --no-first-run \
    --user-data-dir="$HOME/chrome-preflight" --dump-dom \
    'data:text/html,<body><script>document.body.textContent="headless-preflight-ready"</script>' \
    > "$HOME/evidence/chrome-preflight.html" 2> "$HOME/evidence/chrome-preflight.log"
python3 -c 'import pathlib; assert "<body>headless-preflight-ready</body>" in pathlib.Path.home().joinpath("evidence/chrome-preflight.html").read_text()'
python3 -m http.server 8080 --bind 127.0.0.1 --directory /release > "$HOME/evidence/http.log" 2>&1 &
download_pid=$!
trap 'kill "$download_pid"' EXIT
tries=0
until curl -fsS http://127.0.0.1:8080/install.sh -o "$HOME/install.sh"; do
    tries=$((tries + 1)); test "$tries" -lt 20; sleep 1
done
NOVA_CAST_BASE_URL=http://127.0.0.1:8080 sh "$HOME/install.sh" > "$HOME/evidence/install.log" 2>&1
"$HOME/.local/bin/nova-cast" --version > "$HOME/evidence/cli-version.txt"
python3 /gate/headless_render_smoke.py --binary "$HOME/.local/bin/nova-cast" --evidence "$HOME/evidence/render.json"
