#!/usr/bin/env bash
# Installs or updates the bank mail importer on kilo: a clean checkout of
# origin/main in ~/.local/opt/finance-mail, its unit, and a drop-in that starts
# it after every satchel sync. satchel's own unit file is left as it is.
set -euo pipefail
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
repo=${FINANCE_REPO:-git@github.com:zyx-tw/finance.git}
dir=$HOME/.local/opt/finance-mail
if [ -d "$dir/.git" ]; then
  git -C "$dir" fetch -q origin main && git -C "$dir" reset -q --hard origin/main
else
  git clone -q "$repo" "$dir"
fi
(cd "$dir" && bun install --frozen-lockfile --production --silent)
units=$HOME/.config/systemd/user
mkdir -p "$units/satchel-sync.service.d"
cp "$dir/deploy/kilo/finance-mail.service" "$units/"
cp "$dir/deploy/kilo/after-satchel.conf" "$units/satchel-sync.service.d/finance-mail.conf"
install -d -m 700 "$HOME/.local/state/finance-mail"
systemctl --user daemon-reload
echo "installed $(git -C "$dir" rev-parse --short HEAD)"
