#!/bin/sh
# POSIX installer. Python JSON parsing when available; scoped awk parser otherwise.
set -u
log() { printf 'nova-cast install: %s\n' "$*"; }
fail() { printf 'nova-cast install: error: %s\n' "$*" >&2; exit 1; }
install_dir=${NOVA_CAST_INSTALL_DIR:-"$HOME/.local/bin"}
base=${NOVA_CAST_BASE_URL:-https://downloads.ardabot.ai}
requested=${NOVA_CAST_VERSION:-latest}
work=
staged=
cleanup() {
    if [ -n "$work" ]; then rm -rf "$work"; fi
    if [ -n "$staged" ]; then rm -f "$staged"; fi
}
trap cleanup EXIT
trap 'fail "Installation interrupted."' HUP INT TERM
case "$install_dir" in
    /*) ;;
    *) fail 'InstallDir must be an absolute path.' ;;
esac
# Reject line breaks so profile entries remain one physical line.
case "$install_dir" in
    *'
'*) fail 'InstallDir must not contain line breaks.' ;;
esac
profile_files() {
    printf '%s\n' "$HOME/.profile"
    login_shell=${SHELL:-}
    case ${login_shell##*/} in
        zsh) printf '%s\n' "$HOME/.zprofile" ;;
        bash)
            [ ! -f "$HOME/.bash_profile" ] || printf '%s\n' "$HOME/.bash_profile"
            [ ! -f "$HOME/.bashrc" ] || printf '%s\n' "$HOME/.bashrc" ;;
        *)
            [ ! -f "$HOME/.zprofile" ] || printf '%s\n' "$HOME/.zprofile"
            [ ! -f "$HOME/.bashrc" ] || printf '%s\n' "$HOME/.bashrc"
            ;;
    esac
    return 0
}
if [ "${NOVA_CAST_UNINSTALL:-0}" = 1 ] || [ "${1:-}" = --uninstall ]; then
    rm -f "$install_dir/nova-cast" 2>/dev/null || fail 'Could not remove installed binary.'
    # Visit all supported profiles, even if the login shell changed.
    for file in "$HOME/.profile" "$HOME/.zprofile" "$HOME/.bash_profile" "$HOME/.bashrc"; do
        [ -f "$file" ] || continue
        # Rewrite through a private sibling without changing profile permissions.
        work=$(mktemp -d "${TMPDIR:-/tmp}/nova-cast.XXXXXXXX") || fail 'Could not create temporary directory.'
        sed '/# nova-cast-cli$/d' "$file" > "$work/profile" || fail 'Could not update shell profile.'
        cat "$work/profile" > "$file" || fail 'Could not update shell profile.'
        rm -rf "$work"; work=
    done
    log 'Uninstalled nova-cast.'
    exit 0
fi
os=$(uname -s) || fail 'Could not detect platform.'
arch=$(uname -m) || fail 'Could not detect platform.'
# Explicit fixture overrides; never used by the documented install commands.
os=${NOVA_CAST_TEST_UNAME_S:-$os}
arch=${NOVA_CAST_TEST_UNAME_M:-$arch}
case "$os/$arch" in
    Darwin/arm64) target=aarch64-apple-darwin ;;
    Darwin/x86_64) target=x86_64-apple-darwin ;;
    Linux/x86_64|Linux/amd64) target=x86_64-unknown-linux-gnu ;;
    Linux/aarch64|Linux/arm64) target=aarch64-unknown-linux-gnu ;;
    *) fail "Unsupported platform: $os/$arch." ;;
esac
if [ "${1:-}" = --print-target ]; then printf '%s\n' "$target"; exit 0; fi
[ "$#" -eq 0 ] || fail 'Unknown argument.'
for tool in curl tar awk sed mktemp; do
    command -v "$tool" >/dev/null 2>&1 || fail "Required command not found: $tool."
done
if command -v sha256sum >/dev/null 2>&1; then hash_tool=sha256sum
elif command -v shasum >/dev/null 2>&1; then hash_tool=shasum
else fail 'Required command not found: sha256sum or shasum.'
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/nova-cast.XXXXXXXX") || fail 'Could not create temporary directory.'
fetch() { curl -fsSL -o "$work/$1" -- "$base/$1" 2>/dev/null || fail "Could not download $1."; }
log "Resolving release for $target."
fetch latest.json
if command -v python3 >/dev/null 2>&1 && python3 -c 'import json' >/dev/null 2>&1; then
    if ! python3 - "$work/latest.json" "$target" > "$work/metadata" 2>/dev/null <<'PY'
import json, sys
try:
    data = json.load(open(sys.argv[1]))
    native = data['native']
    spec = native['binaries'].get(sys.argv[2])
    if spec is None:
        print('MISSING')
    else:
        fields = [native['version'], spec['archive'], spec['sha256']]
        if any(not isinstance(v, str) or '\n' in v or '\r' in v for v in fields):
            raise ValueError()
        print('\n'.join(fields))
except (ValueError, KeyError, TypeError, AttributeError):
    sys.exit(1)
PY
    then fail 'Invalid latest.json metadata.'; fi
else
    # Recursive JSON grammar: never search globally for a matching target/string.
    # SUBSEP prevents slash-containing JSON keys from spoofing nested paths.
    # Escaped strings are accepted elsewhere, but rejected in selected safe fields.
    awk -v target="$target" '
    function whitespace() { while (substr(s,p,1) ~ /[ \t\r\n]/ && p<=length(s)) p++ }
    function string(   start,c) {
        if (substr(s,p++,1)!="\"") bad=1
        start=p
        while(p<=length(s)) {
            c=substr(s,p++,1)
            if(c=="\"") return substr(s,start,p-start-1)
            if(c=="\\") {
                c=substr(s,p++,1)
                if(c=="u") { if(substr(s,p,4)!~/^[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]$/) bad=1; p+=4 }
                else if(c!~/^["\\\/bfnrt]$/) bad=1
            } else if(c ~ /[[:cntrl:]]/) bad=1
        }
        bad=1; return ""
    }
    function value(path,   c,k,v,start) {
        whitespace(); c=substr(s,p,1)
        if(c=="{" || c=="[") {
            p++; whitespace()
            if(substr(s,p,1)==(c=="{" ? "}" : "]")) {p++;return}
            while(p<=length(s) && !bad) {
                if(c=="{") { k=string(); whitespace(); if(substr(s,p++,1)!=":") bad=1; value(path SUBSEP k) }
                else value(path SUBSEP "[]")
                whitespace(); v=substr(s,p++,1)
                if(v==(c=="{" ? "}" : "]")) return
                if(v!=",") bad=1
                whitespace()
            }
            bad=1
        } else if(c=="\"") {
            v=string()
            if(path==SUBSEP "native" SUBSEP "version" || path==SUBSEP "native" SUBSEP "binaries" SUBSEP target SUBSEP "archive" || path==SUBSEP "native" SUBSEP "binaries" SUBSEP target SUBSEP "sha256") {
                if(path in fields || v ~ /\\/) bad=1
                fields[path]=v
            }
        } else {
            start=p
            while(p<=length(s) && substr(s,p,1)!~/[ \t\r\n,}\]]/) p++
            v=substr(s,start,p-start)
            if(v!~/^(true|false|null|-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?)$/) bad=1
        }
    }
    { s=s $0 "\n" }
    END {
        p=1; value(""); whitespace()
        if(bad || p<=length(s)) exit 1
        prefix=SUBSEP "native" SUBSEP "binaries" SUBSEP target
        if(!(prefix SUBSEP "archive" in fields) && !(prefix SUBSEP "sha256" in fields)) print "MISSING"
        else print fields[SUBSEP "native" SUBSEP "version"] "\n" fields[prefix SUBSEP "archive"] "\n" fields[prefix SUBSEP "sha256"]
    }' "$work/latest.json" > "$work/metadata" || fail 'Invalid latest.json metadata.'
fi
version=$(sed -n '1p' "$work/metadata")
[ "$version" != MISSING ] || fail "Target not published in latest.json: $target."
archive=$(sed -n '2p' "$work/metadata")
expected=$(sed -n '3p' "$work/metadata" | tr 'ABCDEF' 'abcdef')
case "$version" in ''|*[!A-Za-z0-9._-]*) fail 'Invalid latest.json metadata.' ;; esac
[ "$archive" = "nova-cast-$version-$target.tar.gz" ] || fail 'Invalid latest.json metadata.'
[ "${#expected}" -eq 64 ] || fail 'Invalid latest.json metadata.'
case "$expected" in *[!0-9a-f]*) fail 'Invalid latest.json metadata.' ;; esac
[ "$requested" = latest ] || [ "$requested" = "$version" ] || fail "Requested version not published in latest.json: $requested."
log "Downloading $archive."
fetch "$archive"
fetch SHA256SUMS
sum=$(awk -v name="$archive" '$2==name { count++; hash=$1; if ($0 != hash "  " name) invalid=1 } END { if(count!=1 || invalid) exit 1; print tolower(hash) }' "$work/SHA256SUMS") || fail 'SHA256SUMS must contain exactly one matching archive line.'
case "$sum" in *[!0-9a-f]*|'') fail 'Invalid SHA256SUMS hash.' ;; esac
[ "${#sum}" -eq 64 ] || fail 'Invalid SHA256SUMS hash.'
if [ "$hash_tool" = sha256sum ]; then
    actual=$(sha256sum "$work/$archive" 2>/dev/null) || fail 'Could not hash archive.'
else
    actual=$(shasum -a 256 "$work/$archive" 2>/dev/null) || fail 'Could not hash archive.'
fi
actual=${actual%% *}
[ "$actual" = "$sum" ] || fail 'Archive checksum does not match SHA256SUMS.'
[ "$actual" = "$expected" ] || fail 'Archive checksum does not match latest.json.'
log 'Verified archive against latest.json and SHA256SUMS.'
# Published archives have exactly one regular file; reject paths, links and extras.
entries=$(tar -tzf "$work/$archive" 2>/dev/null) || fail 'Could not extract archive.'
[ "$entries" = nova-cast ] || fail 'Archive must contain only the nova-cast binary.'
kind=$(tar -tvzf "$work/$archive" 2>/dev/null) || fail 'Could not extract archive.'
case "$kind" in -*) ;; *) fail 'Archive must contain only the nova-cast binary.' ;; esac
mkdir "$work/extracted" || fail 'Could not extract archive.'
tar -xzf "$work/$archive" -C "$work/extracted" 2>/dev/null || fail 'Could not extract archive.'
binary=$work/extracted/nova-cast
if [ ! -f "$binary" ] || [ -L "$binary" ]; then fail 'Archive must contain only the nova-cast binary.'; fi
chmod 755 "$binary" || fail 'Could not prepare binary.'
output=$("$binary" --version 2>/dev/null) || fail 'Downloaded binary could not run --version.'
mkdir -p "$install_dir" 2>/dev/null || fail 'InstallDir is not writable.'
[ -w "$install_dir" ] || fail 'InstallDir is not writable.'
# Private sibling staging makes replacement atomic and avoids following a tmp symlink.
staged=$(mktemp "$install_dir/.nova-cast.tmp.XXXXXXXX") || fail 'InstallDir is not writable.'
if ! cp "$binary" "$staged" || ! chmod 755 "$staged" || ! mv -f "$staged" "$install_dir/nova-cast"; then fail 'Could not install binary.'; fi
staged=
log "Installed $install_dir/nova-cast."
case ":${PATH:-}:" in
    *":$install_dir:"*) ;;
    *)
        # Single-quote paths safely, including spaces, quotes and shell metacharacters.
        quoted=$(printf '%s' "$install_dir" | sed "s/'/'\\\\''/g")
        profile_files > "$work/profiles"
        while IFS= read -r file; do
            line="export PATH='$quoted':\"\$PATH\" # nova-cast-cli"
            if [ ! -f "$file" ] || ! NOVA_PROFILE_LINE="$line" awk '$0==ENVIRON["NOVA_PROFILE_LINE"] {found=1} END {exit !found}' "$file"; then
                printf '\n%s\n' "$line" >> "$file" || fail 'Could not update shell profile.'
            fi
        done < "$work/profiles"
        source_profile=$HOME/.profile
        login_shell=${SHELL:-}
        case ${login_shell##*/} in
            zsh) source_profile=$HOME/.zprofile ;;
            bash) [ ! -f "$HOME/.bash_profile" ] || source_profile=$HOME/.bash_profile ;;
        esac
        log "PATH updated; restart shell or source $source_profile."
        ;;
esac
chrome=0
if [ -n "${NOVA_HOST_CHROME:-}" ] && [ -x "$NOVA_HOST_CHROME" ]; then chrome=1; fi
for browser in google-chrome google-chrome-stable chromium chromium-browser; do
    if command -v "$browser" >/dev/null 2>&1; then chrome=1; fi
done
if [ "$os" = Darwin ]; then
for browser in '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' '/Applications/Chromium.app/Contents/MacOS/Chromium' "$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; do
    if [ -x "$browser" ]; then chrome=1; fi
done
fi
[ "$chrome" -eq 1 ] || log 'Chrome not found; install Chrome/Chromium or set NOVA_HOST_CHROME to its executable.'
output=$("$install_dir/nova-cast" --version 2>/dev/null) || fail 'Installed binary could not run --version.'
log "$output"
