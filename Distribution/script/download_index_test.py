"""Unit tests for latest.json → index.html rendering."""

import json
import tempfile
import unittest
from pathlib import Path

from download_index import native_binaries, render_index, rewrite_checksums, write_index

NATIVE = {
    "version": "0.4.0",
    "preferred": True,
    "binaries": {
        "aarch64-apple-darwin": {
            "archive": "nova-cast-0.4.0-aarch64-apple-darwin.tar.gz",
            "sha256": "aaa",
        },
        "x86_64-apple-darwin": {
            "archive": "nova-cast-0.4.0-x86_64-apple-darwin.tar.gz",
            "sha256": "bbb",
        },
        "x86_64-unknown-linux-gnu": {
            "archive": "nova-cast-0.4.0-x86_64-unknown-linux-gnu.tar.gz",
            "sha256": "ccc",
        },
        "aarch64-unknown-linux-gnu": {
            "archive": "nova-cast-0.4.0-aarch64-unknown-linux-gnu.tar.gz",
            "sha256": "eee",
        },
        "x86_64-pc-windows-msvc": {
            "archive": "nova-cast-0.4.0-x86_64-pc-windows-msvc.tar.gz",
            "sha256": "ddd",
        },
    },
}


class DownloadIndexTest(unittest.TestCase):
    def test_pending_native_names_without_node_tarball(self):
        html = render_index({})
        self.assertIn("native.binaries", html)
        self.assertIn("nova-cast-VERSION-aarch64-apple-darwin.tar.gz", html)
        self.assertIn("x86_64-pc-windows-msvc", html)
        self.assertIn("package-native-cli.py", html)
        self.assertNotIn("node src/cli.mjs", html)
        self.assertNotIn("Legacy Node", html)

    def test_native_present_lists_archives_and_no_node_cli(self):
        html = render_index({"native": NATIVE})
        self.assertIn("nova-cast-0.4.0-aarch64-apple-darwin.tar.gz", html)
        self.assertIn("chmod +x nova-cast", html)
        self.assertIn("./nova-cast discover", html)
        self.assertIn("macOS Apple Silicon", html)
        self.assertIn("macOS Intel", html)
        self.assertIn("Linux x86_64", html)
        self.assertIn("Linux arm64", html)
        self.assertIn("Windows x86_64", html)
        self.assertIn("pin a receiver address", html)
        self.assertIn("aarch64-apple-darwin", html)
        self.assertIn("x86_64-apple-darwin", html)
        self.assertIn("x86_64-unknown-linux-gnu", html)
        self.assertIn("nova-cast mcp", html)
        self.assertIn("stdio MCP", html)
        self.assertNotIn("Legacy Node/Python CLI", html)
        self.assertNotIn("stdio MCP is not in the native binary yet", html)
        self.assertNotIn("node src/cli.mjs", html)

    def test_rewrite_checksums_includes_native(self):
        latest = {"native": NATIVE}
        self.assertEqual(list(native_binaries(latest)), list(NATIVE["binaries"]))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "SHA256SUMS"
            rewrite_checksums(path, latest)
            text = path.read_text()
            self.assertNotIn("nova-cast-cli-", text)
            self.assertIn("aaa  nova-cast-0.4.0-aarch64-apple-darwin.tar.gz", text)
            self.assertIn("ddd  nova-cast-0.4.0-x86_64-pc-windows-msvc.tar.gz", text)
            index = Path(directory) / "index.html"
            write_index(index, latest)
            self.assertIn("native.binaries", index.read_text())
            json.dumps(latest)

    def test_rewrite_checksums_ignores_legacy_node_archive(self):
        latest = {
            "archive": "nova-cast-cli-0.1.4.tar.gz",
            "sha256": "old",
            "requires": ["Node.js 22+"],
            "native": NATIVE,
        }
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "SHA256SUMS"
            rewrite_checksums(path, latest)
            text = path.read_text()
            self.assertNotIn("nova-cast-cli-", text)
            self.assertNotIn("old  ", text)
            self.assertIn("aaa  nova-cast-0.4.0-aarch64-apple-darwin.tar.gz", text)


if __name__ == "__main__":
    unittest.main()
