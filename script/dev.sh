#!/bin/sh
set -eu

repo_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
config_file="$repo_dir/.env.development"
if [ ! -f "$config_file" ]; then
  # Persist one local key alongside the encrypted development state volume.
  (umask 077; set -C; printf 'NOVA_CONTROL_SECRET=%s\nNOVA_DEV_PORT=3000\n' "$(openssl rand -hex 32)" > "$config_file")
fi
if [ "$#" -eq 0 ]; then
  set -- up --build
fi
exec docker compose --env-file "$config_file" -f "$repo_dir/compose.dev.yaml" "$@"
