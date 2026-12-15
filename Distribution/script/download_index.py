"""Render downloads.ardabot.ai/index.html from latest.json."""

from html import escape

NATIVE_LABELS = {
    "aarch64-apple-darwin": "macOS Apple Silicon",
    "x86_64-apple-darwin": "macOS Intel",
    "aarch64-unknown-linux-gnu": "Linux arm64",
    "x86_64-unknown-linux-gnu": "Linux x86_64",
    "x86_64-pc-windows-msvc": "Windows x86_64",
}

STYLE = (
    "body{max-width:760px;margin:4rem auto;padding:0 1rem;font:18px system-ui;"
    "line-height:1.6;background:#111;color:#eee}a{color:inherit}"
    "pre{overflow:auto;font-size:14px}"
)


def native_binaries(latest):
    native = latest.get("native") or {}
    binaries = native.get("binaries") or {}
    return binaries if isinstance(binaries, dict) else {}


def checksum_lines(latest):
    lines = []
    for spec in native_binaries(latest).values():
        if spec.get("archive") and spec.get("sha256"):
            lines.append(f"{spec['sha256']}  {spec['archive']}")
    return lines


def rewrite_checksums(path, latest):
    path.write_text("\n".join(checksum_lines(latest)) + "\n")


def _native_list_html(binaries):
    items = []
    for target, spec in sorted(binaries.items()):
        archive = spec.get("archive") or ""
        label = NATIVE_LABELS.get(target, target)
        items.append(
            f'<li><a href="/{escape(archive)}">{escape(archive)}</a>'
            f" — {escape(label)} (<code>{escape(target)}</code>)</li>"
        )
    return "<ul>\n" + "\n".join(items) + "\n</ul>"


def _native_section(binaries):
    return f"""<p>Preferred: a compiled <code>nova-cast</code> binary (Rust + Chrome only; no Node). Fetch <a href="/latest.json">latest.json</a> and use <code>native.binaries</code> for this computer. <a href="/SHA256SUMS">SHA-256 checksums</a> · <a href="/SKILL.md">Agent skill</a>.</p>
{_native_list_html(binaries)}
<p>Download the matching archive and SHA256SUMS into the same directory, then:</p>
<pre>shasum -a 256 -c SHA256SUMS
tar -xzf nova-cast-VERSION-TARGET.tar.gz
chmod +x nova-cast
./nova-cast discover &lt;/dev/null</pre>
<p>Native 0.4.0+ is JSON CLI, stdio MCP (<code>nova-cast mcp</code>), Chrome capture on macOS/Linux/Windows, and the Cast Streaming sink. Chrome is auto-detected or set with <code>NOVA_HOST_CHROME</code>. Windows mDNS browse may need a firewall allow; pin a receiver address if discover is empty.</p>"""


def _pending_native_note():
    archives = ", ".join(
        f"nova-cast-VERSION-{target}.tar.gz ({label})"
        for target, label in NATIVE_LABELS.items()
    )
    return (
        "<p>A compiled <code>nova-cast</code> binary (Rust + Chrome, no Node) is published when "
        "<code>latest.json</code> lists <code>native.binaries</code>. Expected archive names: "
        f"{escape(archives)}. Package with <code>package-native-cli.py</code>. "
        "There is no Node/Python tarball on the install path.</p>"
    )


def _footer():
    return (
        "<p>Discovery is read-only. Select a screen before launching. An explicit screen "
        "selection is sufficient. Launch and pairing are automatic; no OAuth, approval page, "
        "QR scan or code copying.</p>"
        "<p><strong>Developer beta:</strong> Canvas TV receiver C7FCF205 is published; device "
        "serial registration is not required. The CLI receives and claims the pairing code "
        "automatically; physical TV support must be verified on the selected device.</p>"
    )


def render_index(latest):
    binaries = native_binaries(latest)
    if binaries:
        body = _native_section(binaries)
    else:
        body = _pending_native_note()
    return (
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\">"
        '<meta name="viewport" content="width=device-width">'
        "<title>Canvas Cast CLI — By ArdaBot</title>"
        f"<style>{STYLE}</style>"
        "<h1>Canvas Cast CLI</h1><p>By ArdaBot</p>"
        "<p>Give your AI agent the power to cast to your home TV and control an interactive canvas.</p>"
        f"{body}{_footer()}</html>"
    )


def write_index(path, latest):
    path.write_text(render_index(latest))
