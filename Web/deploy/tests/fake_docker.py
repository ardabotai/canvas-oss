#!/usr/bin/env python3
"""Stateful stand-in for the docker/curl calls nova-update.sh makes.

State lives in $FAKE_DOCKER_STATE (JSON):
  images:      local ref -> image id
  remote:      ref -> image id that `compose pull` fetches
  labels:      image id -> org.opencontainers.image.revision
  health:      image id -> "healthy" | "unhealthy" (default healthy)
  containers:  service -> {"image": id}
  pull_fails:  bool
  calls:       every argv, appended
Invoked as `docker` or (via symlink) `curl`.
"""
import json, os, sys
from pathlib import Path

STATE = Path(os.environ["FAKE_DOCKER_STATE"])
REGISTRY = os.environ.get("NOVA_IMAGE_REGISTRY", "ghcr.io/ardabotai")
TAG = os.environ.get("NOVA_IMAGE_TAG", "production")


def ref(service):
    return f"{REGISTRY}/nova-{service}:{TAG}"


def resolve(state, name):
    if name in state["images"]:
        return state["images"][name]
    if name in state["labels"]:
        return name
    return None


def web_health(state):
    container = state["containers"].get("web")
    if not container:
        return "none"
    return state["health"].get(container["image"], "healthy")


def compose(state, args):
    # Skip global flags: --env-file X, -f X.
    i = 0
    while i < len(args) and args[i] in ("--env-file", "-f"):
        i += 2
    cmd, rest = args[i], args[i + 1 :]
    services = [a for a in rest if not a.startswith("-")]
    if cmd == "ps":
        if services[0] in state["containers"]:
            print(f"c-{services[0]}")
        return 0
    if cmd == "pull":
        if state.get("pull_fails"):
            return 1
        for s in services:
            if ref(s) in state["remote"]:
                state["images"][ref(s)] = state["remote"][ref(s)]
        return 0
    if cmd == "up":
        for s in services:
            image = state["images"].get(ref(s))
            if image is None:
                return 1
            state["containers"][s] = {"image": image}
        return 0
    raise SystemExit(f"fake docker: unsupported compose {cmd}")


def docker(state, args):
    if args[0] == "compose":
        return compose(state, args[1:])
    if args[0] == "inspect":
        fmt, cid = args[2], args[3]
        container = state["containers"].get(cid.removeprefix("c-"))
        if container is None:
            return 1
        if ".State.Health.Status" in fmt:
            print(state["health"].get(container["image"], "healthy"))
        elif ".State.Status" in fmt:
            print("running")
        else:
            print(container["image"])
        return 0
    if args[:2] == ["image", "inspect"]:
        fmt, name = args[3], args[4]
        image = resolve(state, name)
        if image is None:
            return 1
        print(state["labels"].get(image, "") if "Labels" in fmt else image)
        return 0
    if args[0] == "tag":
        image = resolve(state, args[1])
        if image is None:
            return 1
        state["images"][args[2]] = image
        return 0
    if args[:2] == ["image", "prune"]:
        return 0
    raise SystemExit(f"fake docker: unsupported {args}")


def main():
    state = json.loads(STATE.read_text())
    tool = Path(sys.argv[0]).name
    state["calls"].append([tool, *sys.argv[1:]])
    if tool == "curl":
        code = 0 if web_health(state) == "healthy" else 22
    else:
        code = docker(state, sys.argv[1:])
    STATE.write_text(json.dumps(state))
    return code


if __name__ == "__main__":
    sys.exit(main())
