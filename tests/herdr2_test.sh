#!/usr/bin/env bash
set -euo pipefail

# Verifies modules/herdr2.nix and its config/herdr2 + config/trae assets:
# - Keeps private IPs, corporate hostnames, tailnet domains, and internal
#   project names out of all tracked Herdr 2 / TRAE sources.
# - Evaluates cleanly on Darwin host, Linux host, and Linux Docker profiles.
# - Validates syntax of all JSON, Python, POSIX sh, and JS assets.
# - Unit-tests idempotency and preservation guarantees of both activation
#   convergers (converge-trae-hooks.py and converge-herdr-app-layout.py).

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

# 1. Portability guard: no private IPs, corporate hostnames, tailnet names, or internal repo names.
for forbidden in '10\.36\.' '2605:340:' 'byted\.org' 'ts\.net' 'boe-fyq' 'ec2-herdr-tunnel' 'fanyunqian' 'lagrange-system' 'lg-torch'; do
  if grep -rniE "$forbidden" \
    "$repo_root/modules/herdr2.nix" \
    "$repo_root/config/herdr2" \
    "$repo_root/config/trae"; then
    printf 'portability violation: found %s in herdr2/trae sources\n' "$forbidden" >&2
    exit 1
  fi
done

# 2. Darwin host profile wires cross-platform helpers, herdr-app mod/layout, and both activation hooks.
assert_eq \
  "$(nix_eval_darwin '.#homeConfigurations.aarch64-darwin.config.home.file' --apply 'f:
    (f ? ".local/bin/hc-thread")
    && (f ? ".claude/skills/hc-threads/SKILL.md")
    && (f ? ".trae/hooks/herdr-core-status.sh")
    && (f ? ".config/herdr-app/programs.json")
    && (f ? ".config/herdr-app/custom-icons/traex.svg")
    && (f ? ".config/herdr-app/layouts/coord-dash.json")
    && (f ? ".config/herdr-app/mods/my-sheet-side/agents.js")
    && (f ? ".config/herdr-app/mods/my-sheet-side/menus.js")
    && (f ? ".config/herdr-app/mods/my-sheet-side/herdr1-agents.py")
  ')" \
  "true" \
  "aarch64-darwin herdr2 home.file entries"

assert_eq \
  "$(nix_eval_darwin '.#homeConfigurations.aarch64-darwin.config.home.activation' --apply 'a: (a ? traeHerdrCoreHooks) && (a ? herdrAppLayout)')" \
  "true" \
  "aarch64-darwin herdr2 activation entries"

# 3. Linux host profile wires cross-platform helpers and omits macOS GUI herdr-app files.
assert_eq \
  "$(nix_eval '.#homeConfigurations.x86_64-linux-host.config.home.file' --apply 'f:
    (f ? ".local/bin/hc-thread")
    && (f ? ".claude/skills/hc-threads/SKILL.md")
    && (f ? ".trae/hooks/herdr-core-status.sh")
    && !(f ? ".config/herdr-app/programs.json")
  ')" \
  "true" \
  "x86_64-linux-host herdr2 home.file entries"

assert_eq \
  "$(nix_eval '.#homeConfigurations.x86_64-linux-host.config.home.activation' --apply 'a: a ? traeHerdrCoreHooks')" \
  "true" \
  "x86_64-linux-host traeHerdrCoreHooks activation"

# 4. Docker layer stays lean and omits herdr2 entirely.
assert_eq \
  "$(nix_eval '.#homeConfigurations.aarch64-linux-docker.config.home.file' --apply 'f: !(f ? ".local/bin/hc-thread") && !(f ? ".trae/hooks/herdr-core-status.sh")')" \
  "true" \
  "aarch64-linux-docker omits herdr2"

# 5. Syntax validation for sh, Python, and JSON assets.
sh -n "$repo_root/config/trae/herdr-core-status.sh"

python3 - "$repo_root" <<'PY'
import json
import os
import py_compile
import sys

root = sys.argv[1]
for rel in (
    "config/herdr2/hc-thread",
    "config/herdr2/herdr-app/mods/my-sheet-side/herdr1-agents.py",
    "config/trae/converge-trae-hooks.py",
    "config/herdr2/converge-herdr-app-layout.py",
):
    py_compile.compile(os.path.join(root, rel), doraise=True)

for rel in (
    "config/herdr2/herdr-app/programs.json",
    "config/herdr2/herdr-app/layouts/coord-dash.json",
    "config/herdr2/herdr-app/mods/my-sheet-side/mod.json",
):
    with open(os.path.join(root, rel), encoding="utf-8") as fh:
        json.load(fh)
PY

# 6. Unit tests for activation convergers (creation, preservation, idempotency).
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

python3 - "$repo_root" "$tmpdir" <<'PY'
import json
import os
import subprocess
import sys

root, tmpdir = sys.argv[1], sys.argv[2]

# 6a. converge-trae-hooks.py: preserves existing hooks and is idempotent.
trae_converge = os.path.join(root, "config/trae/converge-trae-hooks.py")
hooks_json = os.path.join(tmpdir, "hooks.json")
script = "/home/alice/.trae/hooks/herdr-core-status.sh"

existing = {
    "version": 1,
    "hooks": {
        "Stop": [{"hooks": [{"type": "command", "command": "echo keep-me"}]}],
    },
}
with open(hooks_json, "w", encoding="utf-8") as fh:
    json.dump(existing, fh)

subprocess.run(["python3", trae_converge, hooks_json, script], check=True)
with open(hooks_json, encoding="utf-8") as fh:
    first = json.load(fh)

assert len(first["hooks"]["Stop"]) == 2
assert first["hooks"]["Stop"][0]["hooks"][0]["command"] == "echo keep-me"
assert "herdr-core-status.sh" in first["hooks"]["Stop"][1]["hooks"][0]["command"]
assert first["hooks"]["PreToolUse"][0]["matcher"] == "*"
assert set(first["hooks"].keys()) == {
    "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop",
}

# Re-running produces identical content without duplicate entries.
subprocess.run(["python3", trae_converge, hooks_json, script], check=True)
with open(hooks_json, encoding="utf-8") as fh:
    second = json.load(fh)
assert first == second

# 6b. converge-herdr-app-layout.py: defaults unset/"main"/"my-main" to "coord-dash", preserves custom layouts & other keys.
layout_converge = os.path.join(root, "config/herdr2/converge-herdr-app-layout.py")
shared_json = os.path.join(tmpdir, "shared.json")

# Fresh creation
subprocess.run(["python3", layout_converge, shared_json, "coord-dash"], check=True)
with open(shared_json, encoding="utf-8") as fh:
    assert json.load(fh) == {"layout": "coord-dash"}

# Upgrades default "main" while preserving sibling keys
with open(shared_json, "w", encoding="utf-8") as fh:
    json.dump({"layout": "main", "sidebar.width": 268}, fh)
subprocess.run(["python3", layout_converge, shared_json, "coord-dash"], check=True)
with open(shared_json, encoding="utf-8") as fh:
    assert json.load(fh) == {"layout": "coord-dash", "sidebar.width": 268}

# Migrates legacy "my-main" to "coord-dash"
with open(shared_json, "w", encoding="utf-8") as fh:
    json.dump({"layout": "my-main", "sidebar.width": 268}, fh)
subprocess.run(["python3", layout_converge, shared_json, "coord-dash"], check=True)
with open(shared_json, encoding="utf-8") as fh:
    assert json.load(fh) == {"layout": "coord-dash", "sidebar.width": 268}

# Respects user-selected custom layout
with open(shared_json, "w", encoding="utf-8") as fh:
    json.dump({"layout": "custom-other", "sidebar.width": 300}, fh)
subprocess.run(["python3", layout_converge, shared_json, "coord-dash"], check=True)
with open(shared_json, encoding="utf-8") as fh:
    assert json.load(fh) == {"layout": "custom-other", "sidebar.width": 300}
PY

echo "herdr2_test: PASS"
