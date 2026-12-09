#!/usr/bin/env bash
set -euo pipefail

# Verifies modules/tailscale-user.nix:
# - Evaluates cleanly on macOS and Linux host profiles (and stays off Docker).
# - Wires user-space tailscaled LaunchAgent (Darwin) and systemd user unit (Linux).
# - Exposes ~/.local/bin/tailscale-user and ~/.local/bin/ssh-direct-probe.
# - Compiles and tests ssh-direct-probe against live IPv4/IPv6 listeners and a
#   closed port.
# - Keeps machine-local IPs/hostnames/tailnet domains out of the tracked module.

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

nix_eval() {
  NIX_HM_USER=alice NIX_HM_HOME=/home/alice XDG_CACHE_HOME=/tmp/nix-hm-eval-cache \
    nix --extra-experimental-features 'nix-command flakes' eval --impure "$@" 2>/dev/null
}

nix_eval_darwin() {
  NIX_HM_USER=alice NIX_HM_HOME=/Users/alice XDG_CACHE_HOME=/tmp/nix-hm-eval-cache \
    nix --extra-experimental-features 'nix-command flakes' eval --impure "$@" 2>/dev/null
}

assert_eq() {
  local actual="$1" expected="$2" context="$3"
  if [[ "$actual" != "$expected" ]]; then
    printf 'expected %s to be %s, got %s\n' "$context" "$expected" "$actual" >&2
    exit 1
  fi
}

# 1. Portability guard: no private IPs, internal hostnames, or tailnet names.
for forbidden in '10\.36\.' '2605:340:' 'byted\.org' 'ts\.net' 'boe-fyq' 'ec2-herdr-tunnel'; do
  if grep -Eq "$forbidden" "$repo_root/modules/tailscale-user.nix" "$repo_root/config/ssh/ssh-direct-probe.c"; then
    printf 'portability violation: found %s in tailscale-user sources\n' "$forbidden" >&2
    exit 1
  fi
done

# 2. Darwin host profile enables LaunchAgent and ~/.local/bin helpers.
assert_eq \
  "$(nix_eval_darwin .#homeConfigurations.aarch64-darwin.config.launchd.agents.tailscaled-user.enable)" \
  "true" \
  "aarch64-darwin tailscaled-user launchd agent"

assert_eq \
  "$(nix_eval_darwin '.#homeConfigurations.aarch64-darwin.config.home.file' --apply 'f: (f ? ".local/bin/tailscale-user") && (f ? ".local/bin/ssh-direct-probe")')" \
  "true" \
  "aarch64-darwin ~/.local/bin tailscale helpers"

# 3. Linux host profile enables systemd user units and ~/.local/bin helpers.
assert_eq \
  "$(nix_eval '.#homeConfigurations.x86_64-linux-host.config.systemd.user.services' --apply 's: (s ? tailscaled-user) && (s ? tailscale-user-sshd)')" \
  "true" \
  "x86_64-linux-host tailscale systemd user services"

assert_eq \
  "$(nix_eval '.#homeConfigurations.x86_64-linux-host.config.home.file' --apply 'f: (f ? ".local/bin/tailscale-user") && (f ? ".local/bin/ssh-direct-probe")')" \
  "true" \
  "x86_64-linux-host ~/.local/bin tailscale helpers"

# 4. Docker layer stays lean and omits tailscaled-user.
assert_eq \
  "$(nix_eval '.#homeConfigurations.aarch64-linux-docker.config.systemd.user.services' --apply 's: s ? tailscaled-user')" \
  "false" \
  "aarch64-linux-docker omits tailscaled-user"

# 5. Functional test of ssh-direct-probe (IPv4 open, IPv6 open, closed port).
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
cc -O2 -Wall -Wextra -Werror "$repo_root/config/ssh/ssh-direct-probe.c" -o "$tmpdir/ssh-direct-probe"

python3 - "$tmpdir/ssh-direct-probe" <<'PY'
import socket
import subprocess
import sys

probe = sys.argv[1]

# IPv4 listener -> exit 0
s4 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s4.bind(("127.0.0.1", 0))
s4.listen(1)
p4 = s4.getsockname()[1]
assert subprocess.run([probe, "127.0.0.1", str(p4), "500"]).returncode == 0
s4.close()

# Closed IPv4 port -> exit 1
assert subprocess.run([probe, "127.0.0.1", str(p4), "500"]).returncode == 1

# IPv6 listener -> exit 0 (skip gracefully if IPv6 loopback unavailable)
try:
    s6 = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
    s6.bind(("::1", 0))
    s6.listen(1)
    p6 = s6.getsockname()[1]
    assert subprocess.run([probe, "::1", str(p6), "500"]).returncode == 0
    s6.close()
    assert subprocess.run([probe, "::1", str(p6), "500"]).returncode == 1
except OSError:
    pass
PY

echo "tailscale_user_test: PASS"
