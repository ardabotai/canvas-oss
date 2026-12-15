#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ "$#" -ne 1 ] || [ "${#1}" -gt 253 ] ||
   ! printf '%s' "$1" | LC_ALL=C grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'; then
  echo 'Usage: ./init.sh canvas.example.org (lowercase hostname only)' >&2
  exit 1
fi
case "$1" in
  *[!a-z0-9.-]*) echo 'Invalid hostname' >&2; exit 1 ;;
esac
if [ -e .env ] || [ -L .env ]; then
  echo 'Keeping existing .env. Back up the file and volumes together.' >&2
  exit 1
fi
umask 077
set -C
secret=$(openssl rand -hex 32)
printf 'CANVAS_DOMAIN=%s\nNOVA_CONTROL_SECRET=%s\n' "$1" "$secret" > .env
echo 'Saved self-host/.env. Keep it private and back it up with your volumes.'
