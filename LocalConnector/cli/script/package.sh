#!/bin/sh
# Build a nova-cast archive for the host target.
set -eu
root="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
version="$(sed -n 's/^version = "\(.*\)"/\1/p' "$root/Cargo.toml" | head -n1)"
target="$(rustc -vV | awk '/^host:/{print $2}')"
cargo build --release --manifest-path "$root/Cargo.toml"
out="${NATIVE_CLI_OUT:-$root/dist}"
mkdir -p "$out"
dest="$out/nova-cast-${version}-${target}.tar.gz"
tar -C "$root/target/release" -czf "$dest" nova-cast
echo "$dest"
