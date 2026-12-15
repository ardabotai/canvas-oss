"""Isolated HTTP fixtures. Run with --shell sh, bash, or dash; no release/device access."""
import argparse
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import threading
import unittest

INSTALLER = Path(__file__).resolve().parents[1] / 'install.sh'
SHELL = 'sh'
TRANSCRIPTS = False

class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

class InstallerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.public = self.root / 'public'
        self.public.mkdir()
        self.home = self.root / "home with 'quote$"
        self.home.mkdir()
        self.install = self.home / '.local/bin'
        self.path = self.root / 'tools'
        self.path.mkdir()
        # Explicit tools allow tests to simulate absent Python/Chrome even on a host with both.
        for tool in ('curl', 'tar', 'gzip', 'awk', 'sed', 'mktemp', 'uname', 'rm', 'cat', 'tr', 'mkdir', 'chmod', 'cp', 'mv', 'sh', 'sha256sum', 'shasum', 'python3'):
            found = shutil.which(tool)
            if found:
                (self.path / tool).symlink_to(found)
        for profile in ('.profile', '.zprofile', '.bashrc'):
            (self.home / profile).write_text('# keep me\n')
        handler = lambda *a, **kw: QuietHandler(*a, directory=str(self.public), **kw)
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.env = dict(os.environ, HOME=str(self.home), PATH=str(self.path), SHELL='/bin/zsh',
                        NOVA_CAST_BASE_URL=f'http://127.0.0.1:{self.server.server_port}',
                        NOVA_CAST_TEST_UNAME_S='Linux', NOVA_CAST_TEST_UNAME_M='x86_64')
        for key in ('NOVA_CAST_VERSION', 'NOVA_CAST_INSTALL_DIR', 'NOVA_CAST_UNINSTALL', 'NOVA_HOST_CHROME'):
            self.env.pop(key, None)
        self.fixture()

    def fixture(self, binary=b'#!/bin/sh\nprintf "nova-cast 0.4.0\\n"\n', target='x86_64-unknown-linux-gnu'):
        self.archive = f'nova-cast-0.4.0-{target}.tar.gz'
        with tarfile.open(self.public / self.archive, 'w:gz') as tar:
            info = tarfile.TarInfo('nova-cast')
            info.mode = 0o755
            info.size = len(binary)
            tar.addfile(info, io.BytesIO(binary))
        self.digest = hashlib.sha256((self.public / self.archive).read_bytes()).hexdigest()
        self.latest = {'native': {'version': '0.4.0', 'binaries': {target: {'archive': self.archive, 'sha256': self.digest}}}}
        self.metadata()
        (self.public / 'SHA256SUMS').write_text(f'{self.digest}  {self.archive}\n')

    def metadata(self, compact=False):
        (self.public / 'latest.json').write_text(json.dumps(self.latest, indent=None if compact else 2))

    def run_install(self, *args, **env):
        return subprocess.run([shutil.which(SHELL), str(INSTALLER), *args], env=dict(self.env, **env), text=True, capture_output=True)

    def assert_failed(self, result, message):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn('nova-cast install: error: ' + message, result.stderr)
        self.assertFalse((self.install / 'nova-cast').exists())
        self.assertFalse(self.install.exists() and list(self.install.glob('.nova-cast.tmp.*')))

    def test_happy_rerun_uninstall_and_profile_refresh(self):
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('nova-cast install: nova-cast 0.4.0', result.stdout)
        # Chrome may exist at a hardcoded application path on this Mac; hide via fixture uname
        # Linux does not inspect macOS application paths.
        self.assertIn('Chrome not found;', result.stdout)
        self.assertEqual(self.run_install().returncode, 0)
        for profile in ('.profile', '.zprofile'):
            self.assertEqual((self.home / profile).read_text().count('# nova-cast-cli'), 1)
        refreshed = subprocess.run(['/bin/sh', '-c', '. "$HOME/.profile"; nova-cast --version'], env=self.env, capture_output=True, text=True)
        self.assertEqual(refreshed.returncode, 0, refreshed.stderr)
        self.assertEqual(refreshed.stdout.strip(), 'nova-cast 0.4.0')
        if TRANSCRIPTS:
            print('\nSUCCESS TRANSCRIPT\n' + result.stdout, end='')
        result = self.run_install('--uninstall')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.install / 'nova-cast').exists())
        for profile in ('.profile', '.zprofile', '.bashrc'):
            text = (self.home / profile).read_text()
            self.assertNotIn('# nova-cast-cli', text)
            self.assertIn('# keep me', text)
        self.assertEqual(self.run_install(NOVA_CAST_UNINSTALL='1').returncode, 0)

    def test_python_stub_falls_back_to_awk(self):
        (self.path / 'python3').unlink()
        (self.path / 'python3').write_text('#!/bin/sh\nexit 1\n')
        (self.path / 'python3').chmod(0o755)
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.install / 'nova-cast').exists())

    def test_zsh_creates_login_profile_idempotently_and_uninstalls(self):
        profile = self.home / '.zprofile'
        profile.unlink()
        for _ in range(2):
            result = self.run_install(SHELL='/bin/zsh')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f'PATH updated; restart shell or source {profile}.', result.stdout)
            self.assertEqual(profile.read_text().count('# nova-cast-cli'), 1)
        self.assertEqual(self.run_install('--uninstall').returncode, 0)
        self.assertNotIn('# nova-cast-cli', profile.read_text())

    def test_bash_updates_existing_login_and_interactive_profiles(self):
        profile = self.home / '.bash_profile'
        profile.write_text('# keep me\n')
        for _ in range(2):
            result = self.run_install(SHELL='/bin/bash')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f'PATH updated; restart shell or source {profile}.', result.stdout)
        for name in ('.profile', '.bash_profile', '.bashrc'):
            self.assertEqual((self.home / name).read_text().count('# nova-cast-cli'), 1)
        self.assertEqual(self.run_install('--uninstall').returncode, 0)
        for name in ('.profile', '.bash_profile', '.bashrc'):
            self.assertEqual((self.home / name).read_text().strip(), '# keep me')

    def test_sums_mismatch(self):
        (self.public / 'SHA256SUMS').write_text(f'{"0" * 64}  {self.archive}\n')
        result = self.run_install()
        self.assert_failed(result, 'Archive checksum does not match SHA256SUMS.')
        if TRANSCRIPTS:
            print('\nCHECKSUM MISMATCH TRANSCRIPT\n' + result.stdout + result.stderr, end='')

    def test_tampered_archive(self):
        with (self.public / self.archive).open('ab') as file:
            file.write(b'tampered')
        self.assert_failed(self.run_install(), 'Archive checksum does not match SHA256SUMS.')

    def test_json_mismatch(self):
        self.latest['native']['binaries']['x86_64-unknown-linux-gnu']['sha256'] = '0' * 64
        self.metadata()
        self.assert_failed(self.run_install(), 'Archive checksum does not match latest.json.')

    def test_target_missing(self):
        self.assert_failed(self.run_install(NOVA_CAST_TEST_UNAME_M='aarch64'), 'Target not published in latest.json: aarch64-unknown-linux-gnu.')

    def test_platform_table(self):
        for os_name, arch, target in [('Darwin', 'arm64', 'aarch64-apple-darwin'), ('Darwin', 'x86_64', 'x86_64-apple-darwin'), ('Linux', 'x86_64', 'x86_64-unknown-linux-gnu'), ('Linux', 'amd64', 'x86_64-unknown-linux-gnu'), ('Linux', 'aarch64', 'aarch64-unknown-linux-gnu'), ('Linux', 'arm64', 'aarch64-unknown-linux-gnu')]:
            result = self.run_install('--print-target', NOVA_CAST_TEST_UNAME_S=os_name, NOVA_CAST_TEST_UNAME_M=arch)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), target)
        for os_name, arch in [('Linux', 'armv7l'), ('FreeBSD', 'x86_64')]:
            self.assert_failed(self.run_install('--print-target', NOVA_CAST_TEST_UNAME_S=os_name, NOVA_CAST_TEST_UNAME_M=arch), f'Unsupported platform: {os_name}/{arch}.')

    def test_awk_fallback_pretty_and_compact_scoped_metadata(self):
        (self.path / 'python3').unlink()
        self.latest['native/binaries/x86_64-unknown-linux-gnu/archive'] = 'slash key must not spoof nested metadata'
        self.latest['decoy'] = {'binaries': {'x86_64-unknown-linux-gnu': {'archive': 'bad', 'sha256': 'bad'}}, 'text': 'escaped " quote'}
        for compact in (False, True):
            self.metadata(compact)
            result = self.run_install()
            self.assertEqual(result.returncode, 0, result.stderr)
        self.latest['native']['binaries'] = {}
        self.metadata()
        self.assertIn('Target not published', self.run_install().stderr)
        (self.public / 'latest.json').write_text('{ invalid }')
        self.assertIn('Invalid latest.json metadata.', self.run_install().stderr)

    def test_failed_upgrade_preserves_existing_binary(self):
        self.assertEqual(self.run_install().returncode, 0)
        original = (self.install / 'nova-cast').read_bytes()
        self.fixture(binary=b'#!/bin/sh\nexit 1\n')
        result = self.run_install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Downloaded binary could not run --version.', result.stderr)
        self.assertEqual((self.install / 'nova-cast').read_bytes(), original)

    def test_pin_and_duplicate_sums(self):
        self.assertEqual(self.run_install(NOVA_CAST_VERSION='0.4.0').returncode, 0)
        self.assertNotEqual(self.run_install(NOVA_CAST_VERSION='0.3.0').returncode, 0)
        sums = self.public / 'SHA256SUMS'
        sums.write_text(sums.read_text() * 2)
        self.assertIn('exactly one matching archive line', self.run_install().stderr)

    def test_fixture_install_for_each_published_platform(self):
        for os_name, arch, target in [('Darwin', 'arm64', 'aarch64-apple-darwin'), ('Darwin', 'x86_64', 'x86_64-apple-darwin'), ('Linux', 'x86_64', 'x86_64-unknown-linux-gnu'), ('Linux', 'aarch64', 'aarch64-unknown-linux-gnu')]:
            self.fixture(target=target)
            result = self.run_install(NOVA_CAST_TEST_UNAME_S=os_name, NOVA_CAST_TEST_UNAME_M=arch)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('nova-cast install: nova-cast 0.4.0', result.stdout)

    def test_unsafe_archive_is_rejected(self):
        # Even verified archives must not extract paths outside the private staging directory.
        with tarfile.open(self.public / self.archive, 'w:gz') as tar:
            info = tarfile.TarInfo('../outside')
            info.size = 3
            tar.addfile(info, io.BytesIO(b'bad'))
        digest = hashlib.sha256((self.public / self.archive).read_bytes()).hexdigest()
        self.latest['native']['binaries']['x86_64-unknown-linux-gnu']['sha256'] = digest
        self.metadata()
        (self.public / 'SHA256SUMS').write_text(f'{digest}  {self.archive}\n')
        self.assert_failed(self.run_install(), 'Archive must contain only the nova-cast binary.')

    def test_piped_execution(self):
        result = subprocess.run([shutil.which(SHELL)], input=INSTALLER.read_text(), env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--shell', default='sh')
    parser.add_argument('--transcripts', action='store_true')
    args, rest = parser.parse_known_args()
    SHELL, TRANSCRIPTS = args.shell, args.transcripts
    unittest.main(argv=['install_sh_test.py', *rest])
