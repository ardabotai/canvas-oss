#!/usr/bin/env python3
"""Behavioural tests for nova-update.sh against a fake docker/curl."""
import json, os, re, subprocess, tempfile, unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]
SCRIPT = DEPLOY / "nova-update.sh"
FAKE = Path(__file__).resolve().parent / "fake_docker.py"
SERVICES = ("connections", "web")


def ref(service):
    return f"ghcr.io/ardabotai/nova-{service}:production"


class NovaUpdateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.bin = root / "bin"
        self.bin.mkdir()
        for tool in ("docker", "curl"):
            (self.bin / tool).symlink_to(FAKE)
        self.state_file = root / "fake.json"
        self.update_state = root / "state"
        self.app = root / "app"
        self.app.mkdir()
        # Release "old" is running and is what :production names locally.
        self.state = {
            "images": {ref(s): f"old-{s}" for s in SERVICES},
            "remote": {ref(s): f"old-{s}" for s in SERVICES},
            "labels": {f"old-{s}": "a" * 40 for s in SERVICES},
            "health": {},
            "containers": {s: {"image": f"old-{s}"} for s in SERVICES},
            "pull_fails": False,
            "calls": [],
        }

    def tearDown(self):
        self.tmp.cleanup()

    def promote(self, rev, services=SERVICES, healthy=True):
        for s in services:
            image = f"{rev[:3]}-{s}"
            self.state["remote"][ref(s)] = image
            self.state["labels"][image] = rev
            if not healthy and s == "web":
                self.state["health"][image] = "unhealthy"

    def run_update(self):
        self.state["calls"] = []
        self.state_file.write_text(json.dumps(self.state))
        env = {
            "PATH": f"{self.bin}:/usr/bin:/bin",
            "FAKE_DOCKER_STATE": str(self.state_file),
            "NOVA_UPDATE_CONFIG": "/nonexistent",
            "NOVA_APP_DIR": str(self.app),
            "NOVA_ENV_FILE": "/dev/null",
            "NOVA_UPDATE_STATE_DIR": str(self.update_state),
            "NOVA_HEALTH_ATTEMPTS": "2",
            "NOVA_HEALTH_INTERVAL": "0",
        }
        proc = subprocess.run(["bash", str(SCRIPT)], env=env, capture_output=True, text=True)
        self.state = json.loads(self.state_file.read_text())
        return proc

    def compose_calls(self, cmd):
        return [c for c in self.state["calls"] if c[:2] == ["docker", "compose"] and cmd in c]

    def running(self, service):
        return self.state["containers"][service]["image"]

    def test_no_new_release_is_a_no_op(self):
        proc = self.run_update()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.compose_calls("up"), [])

    def test_deploys_a_consistent_healthy_release(self):
        self.promote("b" * 40)
        proc = self.run_update()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        for s in SERVICES:
            self.assertEqual(self.running(s), f"bbb-{s}")
            self.assertEqual(self.state["images"][f"nova-rollback/{s}:last-good"], f"old-{s}")
        self.assertEqual((self.update_state / "current").read_text().strip(), "b" * 40)
        (up,) = self.compose_calls("up")
        self.assertIn("--no-build", up)
        self.assertIn("--no-deps", up)
        self.assertEqual(up[-2:], list(SERVICES))

    def test_waits_while_promotion_is_half_done(self):
        self.promote("b" * 40, services=("web",))
        proc = self.run_update()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.compose_calls("up"), [])
        self.assertIn("one revision", proc.stderr)
        # Local deploy tags point back at the running release.
        for s in SERVICES:
            self.assertEqual(self.state["images"][ref(s)], f"old-{s}")

    def test_unhealthy_release_rolls_back_and_is_not_retried(self):
        self.promote("c" * 40, healthy=False)
        proc = self.run_update()
        self.assertEqual(proc.returncode, 1)
        self.assertIn("rolled back", proc.stderr)
        self.assertEqual(len(self.compose_calls("up")), 2)
        for s in SERVICES:
            self.assertEqual(self.running(s), f"old-{s}")
            self.assertEqual(self.state["images"][ref(s)], f"old-{s}")
        self.assertIn("c" * 40, (self.update_state / "failed").read_text().split())
        self.assertFalse((self.update_state / "current").exists())

        proc = self.run_update()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("failed before", proc.stderr)
        self.assertEqual(self.compose_calls("up"), [])

        # A newer promotion deploys normally.
        self.promote("d" * 40)
        proc = self.run_update()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.running("web"), "ddd-web")

    def test_pull_failure_leaves_the_stack_alone(self):
        self.promote("b" * 40)
        self.state["pull_fails"] = True
        proc = self.run_update()
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(self.compose_calls("up"), [])
        self.assertEqual(self.running("web"), "old-web")

    def test_first_migration_from_host_built_images_can_roll_back(self):
        # Before CI images, containers run host-built images with no label.
        for s in SERVICES:
            self.state["containers"][s] = {"image": f"local-{s}"}
            self.state["labels"][f"local-{s}"] = ""
        self.promote("e" * 40, healthy=False)
        proc = self.run_update()
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(self.running("web"), "local-web")

    def test_preview_is_managed_only_when_its_compose_file_is(self):
        proc = self.run_update()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        (pull,) = self.compose_calls("pull")
        self.assertNotIn("preview", pull)

    def test_lock_held_skips_without_touching_docker(self):
        self.update_state.mkdir(mode=0o700)
        with open(self.update_state / "lock", "w") as lock:
            holder = subprocess.Popen(["flock", str(self.update_state / "lock"), "sleep", "5"])
            try:
                subprocess.run(["sleep", "0.2"])
                proc = self.run_update()
            finally:
                holder.kill()
                holder.wait()
        del lock
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("another update", proc.stderr)
        self.assertEqual(self.state["calls"], [])

    def test_never_destructive(self):
        self.promote("c" * 40, healthy=False)
        self.run_update()
        flat = [" ".join(c) for c in self.state["calls"]]
        for forbidden in ("down", "--volumes", "--remove-orphans", "build", "rm", "edge", "tunnel", "direct"):
            self.assertFalse(
                any(re.search(rf"(^|\s){re.escape(forbidden)}(\s|$)", c) for c in flat),
                f"{forbidden}: {flat}",
            )

    def test_image_refs_match_the_compose_overrides(self):
        pattern = "${NOVA_IMAGE_REGISTRY:-ghcr.io/ardabotai}/nova-%s:${NOVA_IMAGE_TAG:-production}"
        images = (DEPLOY / "compose.images.yaml").read_text()
        for s in SERVICES:
            self.assertIn(f"image: {pattern % s}", images)
        self.assertNotIn("preview", images.split("services:")[1])
        preview = (DEPLOY / "compose.preview-images.yaml").read_text()
        self.assertIn(f"image: {pattern % 'preview'}", preview)
        script = SCRIPT.read_text()
        self.assertIn("printf '%s/nova-%s:%s' \"$REGISTRY\" \"$1\" \"$TAG\"", script)


if __name__ == "__main__":
    unittest.main()
