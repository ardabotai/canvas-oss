"""Node-free tests for Windows-safe native archive names and release metadata."""
import hashlib
import importlib.util
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

_SPEC = importlib.util.spec_from_file_location(
    "package_native_cli",
    Path(__file__).with_name("package-native-cli.py"),
)
_MOD = importlib.util.module_from_spec(_SPEC)
assert _SPEC.loader is not None
_SPEC.loader.exec_module(_MOD)
binary_archive_names = _MOD.binary_archive_names
tar_binary = _MOD.tar_binary
package_native = _MOD.package_native
SKILL = _MOD.SKILL


class PackageNativeCliTest(unittest.TestCase):
    def test_windows_exe_is_not_part_of_the_target_key(self):
        target, archive, inner = binary_archive_names(
            "nova-cast-x86_64-pc-windows-msvc.exe", "0.4.0"
        )
        self.assertEqual(target, "x86_64-pc-windows-msvc")
        self.assertEqual(archive, "nova-cast-0.4.0-x86_64-pc-windows-msvc.tar.gz")
        self.assertEqual(inner, "nova-cast.exe")

    def test_unix_binary_stays_nova_cast(self):
        target, archive, inner = binary_archive_names(
            "nova-cast-x86_64-unknown-linux-gnu", "0.4.0"
        )
        self.assertEqual(target, "x86_64-unknown-linux-gnu")
        self.assertEqual(archive, "nova-cast-0.4.0-x86_64-unknown-linux-gnu.tar.gz")
        self.assertEqual(inner, "nova-cast")

    def test_windows_archive_contains_exe_name(self):
        with tempfile.TemporaryDirectory() as directory:
            src = Path(directory) / "nova-cast-x86_64-pc-windows-msvc.exe"
            src.write_bytes(b"mz")
            archive = Path(directory) / "out.tar.gz"
            _, _, inner = binary_archive_names(src.name, "0.4.0")
            tar_binary(src, archive, inner_name=inner)
            with tarfile.open(archive, "r:gz") as tar:
                names = tar.getnames()
            self.assertEqual(names, ["nova-cast.exe"])

    def test_clean_package_writes_linked_native_skill(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            bins = directory / "bins"
            out = directory / "public"
            bins.mkdir()
            (bins / "nova-cast-x86_64-unknown-linux-gnu").write_bytes(b"elf")
            (bins / "nova-cast-aarch64-unknown-linux-gnu").write_bytes(b"arm-elf")
            latest = package_native(bins, out)
            self.assertIn("aarch64-unknown-linux-gnu", latest["native"]["binaries"])
            for installer in ("install.sh", "install.ps1"):
                self.assertEqual((out / installer).read_bytes(), (_MOD.ROOT / "Distribution" / installer).read_bytes())
            for installer in ("install.ps1", "install.sh"):
                self.assertIn(f"/{installer}\n  Content-Type: text/plain; charset=utf-8\n", (out / "_headers").read_text())
            for installer in ("install.sh", "install.ps1"):
                digest = hashlib.sha256((out / installer).read_bytes()).hexdigest()
                self.assertIn(f"{digest}  {installer}\n", (out / "SHA256SUMS").read_text())
            self.assertTrue((out / "SKILL.md").is_file())
            self.assertEqual((out / "SKILL.md").read_text(), SKILL.read_text())
            self.assertIn("/SKILL.md", (out / "index.html").read_text())
            self.assertEqual(latest["version"], "0.4.0")
            self.assertNotIn("archive", latest)
            self.assertNotIn("sha256", latest)
            self.assertNotIn("requires", latest)
            self.assertNotIn("Node.js", json.dumps(latest))

    def test_packaging_over_node_era_index_replaces_metadata_and_skill(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            bins = directory / "bins"
            out = directory / "public"
            bins.mkdir()
            out.mkdir()
            (bins / "nova-cast-x86_64-unknown-linux-gnu").write_bytes(b"elf")
            (out / "latest.json").write_text(
                json.dumps(
                    {
                        "version": "0.1.4",
                        "archive": "nova-cast-cli-0.1.4.tar.gz",
                        "sha256": "deadbeef",
                        "status": "developer-beta",
                        "requires": [
                            "Node.js 22+",
                            "Python 3.11+",
                            "Mac or Linux on the screen network",
                        ],
                        "native": {
                            "version": "0.3.0",
                            "requires": ["Node.js 22+"],
                        },
                    },
                    indent=2,
                )
                + "\n"
            )
            (out / "SKILL.md").write_text(
                "Install with ./setup.sh then node src/cli.mjs mcp.\n"
                "npm ci && npx nova-cast\n"
            )
            (out / "nova-cast-cli-0.1.4.tar.gz").write_bytes(b"old-node")
            (bins / "nova-cast-aarch64-unknown-linux-gnu").write_bytes(b"arm-elf")
            latest = package_native(bins, out)
            self.assertIn("aarch64-unknown-linux-gnu", latest["native"]["binaries"])
            for installer in ("install.sh", "install.ps1"):
                self.assertEqual((out / installer).read_bytes(), (_MOD.ROOT / "Distribution" / installer).read_bytes())
            data = json.loads((out / "latest.json").read_text())
            self.assertEqual(data, latest)
            self.assertEqual(data["version"], "0.4.0")
            self.assertEqual(data["native"]["version"], "0.4.0")
            self.assertNotIn("archive", data)
            self.assertNotIn("sha256", data)
            self.assertNotIn("requires", data)
            self.assertEqual(
                data["native"]["requires"],
                [
                    "macOS, Linux, or Windows on the screen network",
                    "Chrome",
                ],
            )
            self.assertNotIn("Node.js", json.dumps(data))
            self.assertNotIn("nova-cast-cli-", json.dumps(data))
            self.assertNotIn("Python 3.11", json.dumps(data))
            skill = (out / "SKILL.md").read_text()
            self.assertEqual(skill, SKILL.read_text())
            self.assertIn("nova-cast", skill)
            self.assertIn("0.4.0", skill)
            self.assertIn("NOVA_HOST_CHROME", skill)
            self.assertNotIn("setup.sh", skill)
            self.assertNotIn("cli.mjs", skill)
            self.assertNotIn("npx", skill)
            self.assertNotIn("node src", skill)
            self.assertNotIn("node LocalConnector", skill)
            self.assertNotIn("command node", skill)
            self.assertFalse((out / "nova-cast-cli-0.1.4.tar.gz").exists())
            sums = (out / "SHA256SUMS").read_text()
            self.assertNotIn("nova-cast-cli-", sums)
            self.assertIn("nova-cast-0.4.0-x86_64-unknown-linux-gnu.tar.gz", sums)
            html = (out / "index.html").read_text()
            self.assertIn('href="/SKILL.md"', html)
            for installer in ("install.sh", "install.ps1"):
                digest = hashlib.sha256((out / installer).read_bytes()).hexdigest()
                self.assertIn(f"{digest}  {installer}\n", (out / "SHA256SUMS").read_text())
            self.assertTrue((out / "SKILL.md").is_file())


if __name__ == "__main__":
    unittest.main()
