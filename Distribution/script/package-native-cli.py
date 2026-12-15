"""Attach native nova-cast archives to the public CLI download set.

Pass a directory of binaries named `nova-cast-<rust-target>` or already-built
`nova-cast-VERSION-TARGET.tar.gz`. Regenerates index.html from latest.json
and refreshes downloads/public/SKILL.md from the native agent skill.
There is no Node/Python tarball on the install path.
"""
from __future__ import annotations

from pathlib import Path
import argparse, hashlib, json, tarfile, io
from download_index import rewrite_checksums, write_index

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "Distribution" / "downloads" / "public"
CLI = ROOT / "LocalConnector" / "cli"
SKILL = ROOT / "LocalConnector" / "SKILL.md"
HEADERS = ("/*\n  X-Content-Type-Options: nosniff\n  Cache-Control: no-cache\n"
           "/install.ps1\n  Content-Type: text/plain; charset=utf-8\n"
           "/install.sh\n  Content-Type: text/plain; charset=utf-8\n")


def version():
    for line in (CLI / "Cargo.toml").read_text().splitlines():
        if line.startswith("version"):
            return line.split('"')[1]
    raise SystemExit("Could not read LocalConnector/cli/Cargo.toml version")


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def binary_archive_names(filename: str, ver: str):
    """Map a built binary name to (rust-target, archive name, inner file).

    Windows `nova-cast-<target>.exe` must not put `.exe` in the target key,
    and the archive must contain `nova-cast.exe`.
    """
    name = filename
    inner = "nova-cast"
    if name.endswith(".exe"):
        name = name[: -len(".exe")]
        inner = "nova-cast.exe"
    if not name.startswith("nova-cast-"):
        raise ValueError(f"unexpected binary name {filename}")
    target = name[len("nova-cast-") :]
    if target.endswith(".exe"):
        raise ValueError(f"target still has .exe: {target}")
    return target, f"nova-cast-{ver}-{target}.tar.gz", inner


def tar_binary(binary: Path, archive: Path, inner_name="nova-cast"):
    with tarfile.open(archive, "w:gz") as tar:
        info = tarfile.TarInfo(inner_name)
        data = binary.read_bytes()
        info.size = len(data)
        info.mode = 0o755
        info.uid = info.gid = 0
        info.uname = info.gname = ""
        info.mtime = 0
        tar.addfile(info, io.BytesIO(data))


def native_manifest(ver: str, binaries: dict) -> dict:
    return {
        "version": ver,
        "preferred": True,
        "status": "developer-beta",
        "requires": [
            "macOS, Linux, or Windows on the screen network",
            "Chrome",
        ],
        "limitations": [
            "Requires a Canvas server supporting automatic local launch admission.",
            "Requires a supported Google Cast display reachable on the same private IPv4 LAN.",
            "Native nova-cast 0.4.0+ is one Rust binary: JSON CLI, stdio MCP, Chrome capture, and the Cast Streaming sink. Chrome is auto-detected or set with NOVA_HOST_CHROME. Windows mDNS browse may need a firewall allow; pin address if discover is empty.",
        ],
        "binaries": binaries,
    }


def published_latest(ver: str, binaries: dict) -> dict:
    """Native-only installer metadata. Never keep Node archive/requires/version."""
    return {
        "version": ver,
        "status": "developer-beta",
        "native": native_manifest(ver, binaries),
    }


def collect_binaries(bin_dir: Path, out: Path, ver: str) -> dict:
    binaries = {}
    for path in sorted(bin_dir.iterdir()):
        if path.name.startswith(".") or not path.is_file():
            continue
        if path.name.endswith(".tar.gz") and path.name.startswith("nova-cast-"):
            if path.name.startswith("nova-cast-cli-"):
                continue
            archive = out / path.name
            archive.write_bytes(path.read_bytes())
            prefix = f"nova-cast-{ver}-"
            target = (
                path.name[len(prefix) : -len(".tar.gz")]
                if path.name.startswith(prefix)
                else path.stem
            )
            binaries[target] = {"archive": archive.name, "sha256": sha256(archive)}
            continue
        if path.name.startswith("nova-cast-") and not path.name.endswith(".tar.gz"):
            target, archive_name, inner = binary_archive_names(path.name, ver)
            archive = out / archive_name
            tar_binary(path, archive, inner_name=inner)
            binaries[target] = {"archive": archive.name, "sha256": sha256(archive)}
    return binaries


def write_public_skill(out: Path, skill_src: Path):
    text = skill_src.read_text()
    out.joinpath("SKILL.md").write_text(text)


def drop_legacy_node_archives(out: Path):
    for leftover in out.glob("nova-cast-cli-*.tar.gz"):
        leftover.unlink()


def package_native(bin_dir: Path, out: Path, skill_src: Path | None = None) -> dict:
    out.mkdir(parents=True, exist_ok=True)
    ver = version()
    binaries = collect_binaries(bin_dir, out, ver)
    if not binaries:
        raise SystemExit(f"No nova-cast binaries in {bin_dir}")
    latest = published_latest(ver, binaries)
    (out / "latest.json").write_text(json.dumps(latest, indent=2) + "\n")
    write_index(out / "index.html", latest)
    write_public_skill(out, skill_src or SKILL)
    for installer in ("install.sh", "install.ps1"):
        (out / installer).write_bytes((ROOT / "Distribution" / installer).read_bytes())
    rewrite_checksums(out / "SHA256SUMS", latest)
    with (out / "SHA256SUMS").open("a") as checksums:
        for installer in ("install.sh", "install.ps1"):
            checksums.write(f"{sha256(out / installer)}  {installer}\n")
    (out / "_headers").write_text(HEADERS)
    drop_legacy_node_archives(out)
    return latest


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin-dir", type=Path, required=True)
    args = parser.parse_args()
    latest = package_native(args.bin_dir, OUT)
    print(json.dumps(latest["native"], indent=2))


if __name__ == "__main__":
    main()
