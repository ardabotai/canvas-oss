#!/bin/sh
set -eu
mkdir -p /home/smoke/.ssh
cp /key.pub /home/smoke/.ssh/authorized_keys
chmod 700 /home/smoke/.ssh
chmod 600 /home/smoke/.ssh/authorized_keys
chown -R smoke:smoke /home/smoke/.ssh
ssh-keygen -A
exec /usr/sbin/sshd -D -e
