"""Verify public CLI downloads with Python's unmodified default user agent."""
import hashlib
import json
import urllib.request

ORIGIN = "https://downloads.ardabot.ai/"


def fetch(path):
    with urllib.request.urlopen(ORIGIN + path, timeout=30) as response:
        return response.read()


manifest = json.loads(fetch("latest.json"))
if "archive" in manifest:
    raise ValueError("latest.json still lists a Node/Python tarball")
if "Node.js" in json.dumps(manifest):
    raise ValueError("latest.json still requires Node.js")
native = manifest.get("native") or {}
binaries = native.get("binaries") or {}
if not binaries:
    raise ValueError("latest.json has no native.binaries")
sums = fetch("SHA256SUMS").decode()
for spec in binaries.values():
    archive_name = spec["archive"]
    if "/" in archive_name or not archive_name.endswith(".tar.gz"):
        raise ValueError("Unexpected archive filename")
    if archive_name.startswith("nova-cast-cli-"):
        raise ValueError("Native binaries must not use the Node tarball name")
    archive = fetch(archive_name)
    digest = hashlib.sha256(archive).hexdigest()
    assert digest == spec["sha256"], "Checksum mismatch"
    assert f"{digest}  {archive_name}" in sums
skill = fetch("SKILL.md")
assert b"https://canvas.ardabot.ai/agent#CODE" in skill and b"YOUR_NOVA_ORIGIN" not in skill, "Download skill needs the public Canvas pairing guide"
for needle in (b"setup.sh", b"cli.mjs", b"npx ", b"node src", b"node LocalConnector"):
    assert needle not in skill, f"Published skill still mentions {needle.decode()}"
assert b"nova-cast" in skill and b"NOVA_HOST_CHROME" in skill
assert ORIGIN.encode() in skill, "Skill does not use the canonical download origin"
print(
    f"Verified CLI {manifest.get('version')}: default Python UA, HTTPS, "
    "SHA-256, and native skill."
)
