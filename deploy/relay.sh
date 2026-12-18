#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
bun build src/server/relay.ts --compile --target=bun-linux-x64 --outfile "$tmp/relay"
ssh hackers 'mkdir -p ~/.local/share/lunar ~/.config/systemd/user'
scp deploy/lunar.service hackers:.config/systemd/user/lunar.service
gzip -1c "$tmp/relay" | ssh hackers 'set -e
cd ~/.local/share/lunar
gzip -d > relay.new
chmod 755 relay.new
mv relay.new relay
systemctl --user daemon-reload
systemctl --user enable lunar.service
systemctl --user restart lunar.service
curl --retry 5 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:18791/health'
