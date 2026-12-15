#!/bin/sh
# A fresh Linux machine with SSH, real Chrome, and no display server.
# --internal prevents the runtime container from contacting a physical TV.
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
release=${1:?Usage: headless-release-gate.sh PACKAGE_DIR EVIDENCE_DIR}
evidence=${2:?Usage: headless-release-gate.sh PACKAGE_DIR EVIDENCE_DIR}
mkdir -p "$evidence"
work=$(mktemp -d)
network="nova-headless-$$"
container="nova-headless-$$"
cleanup() {
    docker cp "$container:/home/smoke/evidence/." "$evidence/" 2>/dev/null || true
    docker logs "$container" > "$evidence/sshd.log" 2>&1 || true
    docker rm -f "$container" >/dev/null 2>&1 || true
    docker network rm "$network" >/dev/null 2>&1 || true
    rm -rf "$work"
}
trap cleanup EXIT
ssh-keygen -q -t ed25519 -N '' -f "$work/key"
docker build -t nova-headless-gate "$root/script/headless-gate"
docker network create --internal "$network" >/dev/null
docker run -d --name "$container" --network "$network" --cap-add SYS_ADMIN \
    -v "$work/key.pub:/key.pub:ro" -v "$release:/release:ro" \
    -v "$root/script:/gate:ro" nova-headless-gate >/dev/null
# Internal networks do not publish host ports. SSH directly from the Linux
# runner to the isolated bridge address; the container still has no LAN route.
address=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$container")
test -n "$address"
# Trust only this ephemeral container's generated host key.
tries=0
until docker exec "$container" test -f /etc/ssh/ssh_host_ed25519_key.pub; do
    tries=$((tries + 1)); test "$tries" -lt 30; sleep 1
done
docker exec "$container" cat /etc/ssh/ssh_host_ed25519_key.pub | \
    awk -v host="$address" '{ print host, $1, $2 }' > "$work/known_hosts"
tries=0
until ssh -T -x -i "$work/key" -o BatchMode=yes \
    -o UserKnownHostsFile="$work/known_hosts" -o StrictHostKeyChecking=yes \
    "smoke@$address" true; do
    tries=$((tries + 1)); test "$tries" -lt 30; sleep 1
done
ssh -T -x -i "$work/key" -o BatchMode=yes \
    -o UserKnownHostsFile="$work/known_hosts" -o StrictHostKeyChecking=yes \
    "smoke@$address" 'sh /gate/headless-gate/remote.sh'
