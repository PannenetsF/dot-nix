#!/usr/bin/env bash
set -euo pipefail

# Verifies modules/herdr2.nix and its config/herdr2 + config/trae assets:
# - Keeps private IPs, corporate hostnames, tailnet domains, and internal
#   project names out of all tracked Herdr 2 / TRAE sources.
# - Evaluates cleanly on Darwin host, Linux host, and Linux Docker profiles,
#   including launchd / systemd keepalive wiring for herdr-core-ensure.
# - Validates syntax of all JSON, Python, sh/bash assets and coord-dash layout.
# - Unit-tests activation convergers and herdr-core-ensure env scrubbing.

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

# 2. Darwin host profile wires helpers, herdr-app mod/layout, activations, and LaunchAgent.
assert_eq \
  "$(nix_eval_darwin '.#homeConfigurations.aarch64-darwin.config.home.file' --apply 'f:
    (f ? ".local/bin/hc-thread")
    && (f ? ".local/bin/herdr-core-ensure")
    && (f ? ".local/bin/herdr-core-resume-reporter")
    && (f ? ".local/bin/roadboard-daemon-ensure")
    && (f ? ".claude/skills/hc-threads/SKILL.md")
    && (f ? ".trae/hooks/herdr-core-status.sh")
    && (f ? ".config/herdr-app/programs.json")
    && (f ? ".config/herdr-app/custom-icons/traex.svg")
    && (f ? ".config/herdr-app/custom-icons/list-checks.svg")
    && (f ? ".config/herdr-app/custom-icons/lark.svg")
    && (f ? ".config/herdr-app/layouts/coord-dash.json")
    && (f ? ".config/herdr-app/layouts/coord-dash-chat.json")
    && !(f ? ".local/bin/herdr-new-project")
    && !(builtins.any (k: builtins.match "^\\.config/herdr-app/mods/.*" k != null) (builtins.attrNames f))
  ')" \
  "true" \
  "aarch64-darwin herdr2 home.file entries (no symlinked herdr-app mods)"

assert_eq \
  "$(nix_eval_darwin '.#homeConfigurations.aarch64-darwin.config.home.activation' --apply 'a: (a ? traeHerdrCoreHooks) && (a ? herdr2ProjectAgents) && (a ? herdrAppMods) && (a ? herdrAppLayout) && (a ? herdrAppKeys) && (a ? ensureHerdr2Dirs)')" \
  "true" \
  "aarch64-darwin herdr2 activation entries"

assert_eq \
  "$(nix_eval_darwin '.#homeConfigurations.aarch64-darwin.config.launchd.agents.herdr-core-ensure.enable')" \
  "true" \
  "aarch64-darwin herdr-core-ensure LaunchAgent"

assert_eq \
  "$(nix_eval_darwin '.#homeConfigurations.aarch64-darwin.config.launchd.agents.herdr-core-resume-reporter.enable')" \
  "true" \
  "aarch64-darwin herdr-core-resume-reporter LaunchAgent"

assert_eq \
  "$(nix_eval_darwin '.#homeConfigurations.aarch64-darwin.config.launchd.agents.herdr-android-sshd.enable')" \
  "true" \
  "aarch64-darwin herdr-android-sshd LaunchAgent"

assert_eq \
  "$(nix_eval_darwin '.#homeConfigurations.aarch64-darwin.config.launchd.agents.roadboard-daemon-ensure.enable')" \
  "true" \
  "aarch64-darwin roadboard-daemon-ensure LaunchAgent"

# 3. Linux host profile wires helpers + systemd service/timer and omits macOS GUI herdr-app files.
assert_eq \
  "$(nix_eval '.#homeConfigurations.x86_64-linux-host.config.home.file' --apply 'f:
    (f ? ".local/bin/hc-thread")
    && (f ? ".local/bin/herdr-core-ensure")
    && (f ? ".claude/skills/hc-threads/SKILL.md")
    && (f ? ".trae/hooks/herdr-core-status.sh")
    && (f ? ".local/bin/herdr-new-project")
    && !(f ? ".config/herdr-app/programs.json")
  ')" \
  "true" \
  "x86_64-linux-host herdr2 home.file entries"

assert_eq \
  "$(nix_eval '.#homeConfigurations.x86_64-linux-host.config.home.activation' --apply 'a: (a ? traeHerdrCoreHooks) && (a ? herdr2ProjectAgents)')" \
  "true" \
  "x86_64-linux-host herdr2 activations"

assert_eq \
  "$(nix_eval '.#homeConfigurations.x86_64-linux-host.config.systemd.user.services' --apply 's: s ? herdr-core-ensure')" \
  "true" \
  "x86_64-linux-host herdr-core-ensure systemd service"

assert_eq \
  "$(nix_eval '.#homeConfigurations.x86_64-linux-host.config.systemd.user.timers' --apply 't: t ? herdr-core-ensure')" \
  "true" \
  "x86_64-linux-host herdr-core-ensure systemd timer"

# 4. Docker layer stays lean and omits herdr2 entirely.
assert_eq \
  "$(nix_eval '.#homeConfigurations.aarch64-linux-docker.config.home.file' --apply 'f: !(f ? ".local/bin/hc-thread") && !(f ? ".local/bin/herdr-core-ensure") && !(f ? ".trae/hooks/herdr-core-status.sh")')" \
  "true" \
  "aarch64-linux-docker omits herdr2"

# 5. Syntax & structure validation for sh/bash, Python, JSON, and sidebar mod.
sh -n "$repo_root/config/trae/herdr-core-status.sh"
bash -n "$repo_root/config/herdr2/herdr-core-ensure.sh"
bash -n "$repo_root/config/herdr2/roadboard-daemon-ensure.sh"

python3 - <<'PY'
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

script = Path("config/herdr2/herdr-app/mods/my-sheet-side/project-catalog.py").resolve()
with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    for name in ["demo", "empty", ".hidden"]:
        (root / name).mkdir()
        (root / name / "PROJECT.md").touch()
    (root / "demo" / "PROJECT.md").write_text('name = "Demo"\n[[repos]]\npath = "/tmp/repo one"\n[[repos]]\npath = "/tmp/repo-two"\n')
    env = dict(os.environ, HERDR_PROJECTS_ROOT=folder, PATH="")
    projects = json.loads(subprocess.check_output([sys.executable, script], env=env))
    assert projects == [
        {"slug": "demo", "name": "Demo", "home": str(root / "demo"), "repos": ["/tmp/repo one", "/tmp/repo-two"]},
        {"slug": "empty", "name": "empty", "home": str(root / "empty"), "repos": []},
    ], projects
PY

python3 - "$repo_root" <<'PY'
import json
import os
import py_compile
import sys

root = sys.argv[1]
for rel in (
    "config/herdr2/hc-thread",
    "config/herdr2/herdr-app/mods/my-sheet-side/project-catalog.py",
    "config/trae/converge-trae-hooks.py",
    "config/herdr2/converge-herdr-app-layout.py",
    "config/herdr2/converge-herdr-app-keys.py",
    "config/herdr2/sync-herdr-app-mods.py",
    "config/herdr2/herdr-core-resume-reporter.py",
    "config/herdr2/converge-project-agents.py",
):
    py_compile.compile(os.path.join(root, rel), doraise=True)

for rel in (
    "config/herdr2/herdr-app/programs.json",
    "config/herdr2/herdr-app/layouts/coord-dash.json",
    "config/herdr2/herdr-app/mods/my-sheet-side/mod.json",
    "config/herdr2/herdr-app/mods/my-sheet-tabs/mod.json",
    "config/herdr2/herdr-app/mods/my-picker/mod.json",
    "config/herdr2/herdr-app/mods/roadboard/mod.json",
    "config/herdr2/herdr-app/layouts/coord-dash-chat.json",
    "config/herdr2/herdr-app/mods/coord-chat-tabs/mod.json",
    "config/herdr2/herdr-app/mods/coord-chat/mod.json",
):
    with open(os.path.join(root, rel), encoding="utf-8") as fh:
        json.load(fh)

# coord-dash layout hides Spaces, keeps Agents full-height, and mounts my-sheet-tabs.
with open(os.path.join(root, "config/herdr2/herdr-app/layouts/coord-dash.json"), encoding="utf-8") as fh:
    layout = json.load(fh)

def collect_nodes(node):
    nodes = {}
    if isinstance(node, dict):
        if "id" in node:
            nodes[node["id"]] = node
        for child in node.get("children") or []:
            nodes.update(collect_nodes(child))
    return nodes

nodes = collect_nodes(layout)
assert "agents" in nodes, "coord-dash must include agents block"
assert "spaces" not in nodes, "coord-dash must omit spaces block"
assert nodes["tabs"]["content"]["mod"] == "my-sheet-tabs", "coord-dash tabs must use my-sheet-tabs"

# coord-dash-chat wraps main in main-stack alongside wide-screen coord-chat and mounts coord-chat-tabs.
with open(os.path.join(root, "config/herdr2/herdr-app/layouts/coord-dash-chat.json"), encoding="utf-8") as fh:
    chat_layout = json.load(fh)
chat_nodes = collect_nodes(chat_layout)
assert "agents" in chat_nodes and "spaces" not in chat_nodes
assert chat_nodes["tabs"]["content"]["mod"] == "coord-chat-tabs"
assert chat_nodes["main-stack"]["type"] == "stack"
assert chat_nodes["main-stack"]["active"] == "main"
assert chat_nodes["chat"]["content"]["mod"] == "coord-chat"
assert chat_nodes["chat"]["content"]["props"]["view"] == "chat"

with open(os.path.join(root, "config/herdr2/herdr-app/mods/coord-chat-tabs/main.js"), encoding="utf-8") as fh:
    chat_tabs_js = fh.read()
for token in ('toggle-chat', 'toggle-chat-view', 'main-stack', 'confirmCloseTab'):
    assert token in chat_tabs_js, f"coord-chat-tabs/main.js missing {token}"

with open(os.path.join(root, "config/herdr2/herdr-app/mods/coord-chat/estimate.js"), encoding="utf-8") as fh:
    chat_est_js = fh.read()
assert "export const READ_W = 1440;" in chat_est_js, "coord-chat/estimate.js must default to wide-screen READ_W = 1440"

# agents.js renders colored status labels alongside glyphs and supports double-click rename.
with open(os.path.join(root, "config/herdr2/herdr-app/mods/my-sheet-side/agents.js"), encoding="utf-8") as fh:
    agents_js = fh.read()
for label in ('"requires"', '"running"', '"done"', '"idle"', '"tab.rename"'):
    assert label in agents_js, f"agents.js missing {label}"
for token in (".pinned", "terminal.pin", "pendingPins", '"Pinned"', "Pin to the top", "pin-off"):
    assert token not in agents_js, f"Session pinning returned to the Agents sidebar: {token}"

# menus.js includes Antigravity (`agy`) in the Project `+` quick-launch menu.
with open(os.path.join(root, "config/herdr2/herdr-app/mods/my-sheet-side/menus.js"), encoding="utf-8") as fh:
    menus_js = fh.read()
for token in ('"New Antigravity"', 'icons/antigravity.svg', 'launch(["agy"])'):
    assert token in menus_js, f"menus.js missing {token}"

# hc-thread registers `agy` / `antigravity` in AGENT_BINS.
with open(os.path.join(root, "config/herdr2/hc-thread"), encoding="utf-8") as fh:
    hc_thread_py = fh.read()
for token in ('"agy": ["agy"]', '"antigravity": ["agy"]'):
    assert token in hc_thread_py, f"hc-thread missing {token}"

# my-sheet-tabs confirms tab closure for button clicks, right-click menu, and Cmd+W.
with open(os.path.join(root, "config/herdr2/herdr-app/mods/my-sheet-tabs/main.js"), encoding="utf-8") as fh:
    tabs_js = fh.read()
for token in ('confirmCloseTab', 'mod: "confirm"', 'nextCommand', 'confirmed: true'):
    assert token in tabs_js, f"my-sheet-tabs/main.js missing {token}"

with open(os.path.join(root, "config/herdr2/herdr-app/mods/my-sheet-side/main.js"), encoding="utf-8") as fh:
    side_js = fh.read()
for token in ("herdr1", "Herdr TUI", '"agent", "attach"'):
    assert token.lower() not in (agents_js + side_js).lower(), f"Legacy TUI dependency: {token}"
for token in ('openRoadboard', 'sheet-roadboard', 'custom-icons/list-checks.svg', 'cmd === "roadboard"', 'run("mod.open", { name: "roadboard" })'):
    assert token in side_js, f"my-sheet-side/main.js missing {token}"

# roadboard native mod provides Linear List + Map modes, real CRUD, and live Herdr session linkage.
with open(os.path.join(root, "config/herdr2/herdr-app/mods/roadboard/main.js"), encoding="utf-8") as fh:
    rb_js = fh.read()
for token in (
    'LINEAR_STATUS_ORDER',
    'renderLinearMode',
    'renderMapMode',
    'renderSessionsSection',
    'renderCreateBar',
    'submitCreate',
    'submitRename',
    'setMark',
    'performDelete',
    'Locate in Map',
):
    assert token in rb_js, f"roadboard/main.js missing {token}"
assert 'SUGGESTED FROM SIDEBAR' not in rb_js, "roadboard/main.js should not render auto-suggestions"
with open(os.path.join(root, "config/herdr2/herdr-app/mods/roadboard/sessions.js"), encoding="utf-8") as fh:
    rb_sess_js = fh.read()
for token in ('collectLiveSessions', 'focusSession', 'resolveTaskSessions', 'suggestSessionsForNode'):
    assert token in rb_sess_js, f"roadboard/sessions.js missing {token}"
PY

# 6. Unit tests for activation convergers and herdr-core-ensure env scrubbing.
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

python3 - "$repo_root" "$tmpdir" <<'PY'
import json
import os
import stat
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

subprocess.run(["python3", trae_converge, hooks_json, script], check=True)
with open(hooks_json, encoding="utf-8") as fh:
    second = json.load(fh)
assert first == second

# 6b. converge-herdr-app-layout.py: defaults unset/"main"/"my-main" to "coord-dash", preserves custom layouts & other keys.
layout_converge = os.path.join(root, "config/herdr2/converge-herdr-app-layout.py")
shared_json = os.path.join(tmpdir, "shared.json")

subprocess.run(["python3", layout_converge, shared_json, "coord-dash"], check=True)
with open(shared_json, encoding="utf-8") as fh:
    assert json.load(fh) == {"layout": "coord-dash"}

with open(shared_json, "w", encoding="utf-8") as fh:
    json.dump({"layout": "main", "sidebar.width": 268}, fh)
subprocess.run(["python3", layout_converge, shared_json, "coord-dash"], check=True)
with open(shared_json, encoding="utf-8") as fh:
    assert json.load(fh) == {"layout": "coord-dash", "sidebar.width": 268}

with open(shared_json, "w", encoding="utf-8") as fh:
    json.dump({"layout": "my-main", "sidebar.width": 268}, fh)
subprocess.run(["python3", layout_converge, shared_json, "coord-dash"], check=True)
with open(shared_json, encoding="utf-8") as fh:
    assert json.load(fh) == {"layout": "coord-dash", "sidebar.width": 268}

with open(shared_json, "w", encoding="utf-8") as fh:
    json.dump({"layout": "custom-other", "sidebar.width": 300}, fh)
subprocess.run(["python3", layout_converge, shared_json, "coord-dash"], check=True)
with open(shared_json, encoding="utf-8") as fh:
    assert json.load(fh) == {"layout": "custom-other", "sidebar.width": 300}

# 6b2. converge-herdr-app-keys.py: binds layout:coord-dash cmd-w to my-sheet-tabs.close, preserves custom bindings.
keys_converge = os.path.join(root, "config/herdr2/converge-herdr-app-keys.py")
keys_json = os.path.join(tmpdir, "keys.json")

with open(keys_json, "w", encoding="utf-8") as fh:
    json.dump({"global": {"cmd-w": "tab.close"}, "terminal": {"cmd-c": "terminal.copy"}}, fh)
subprocess.run(["python3", keys_converge, keys_json], check=True)
with open(keys_json, encoding="utf-8") as fh:
    keys_after = json.load(fh)
assert keys_after["global"]["cmd-w"] == "tab.close"
assert keys_after["global"]["ctrl-alt-h"] == "pane.go:left"
assert keys_after["global"]["ctrl-b h"] == "pane.go:left"
assert keys_after["global"]["ctrl-alt-j"] == "pane.go:down"
assert keys_after["global"]["ctrl-b j"] == "pane.go:down"
assert keys_after["global"]["ctrl-alt-k"] == "pane.go:up"
assert keys_after["global"]["ctrl-b k"] == "pane.go:up"
assert keys_after["global"]["ctrl-alt-l"] == "pane.go:right"
assert keys_after["global"]["ctrl-b l"] == "pane.go:right"
assert keys_after["global"]["ctrl-alt-v"] == "pane.split:right"
assert keys_after["global"]["ctrl-b v"] == "pane.split:right"
assert keys_after["global"]["ctrl-alt-s"] == "pane.split:down"
assert keys_after["global"]["ctrl-b s"] == "pane.split:down"
assert keys_after["global"]["ctrl-alt-z"] == "pane.zoom"
assert keys_after["global"]["ctrl-b z"] == "pane.zoom"
assert keys_after["global"]["ctrl-alt-c"] == "tab.new"
assert keys_after["global"]["ctrl-b c"] == "tab.new"
assert keys_after["global"]["ctrl-alt-]"] == "tab.next"
assert keys_after["global"]["ctrl-b n"] == "tab.next"
assert keys_after["global"]["ctrl-alt-["] == "tab.prev"
assert keys_after["global"]["ctrl-b b"] == "tab.prev"
assert keys_after["global"]["ctrl-b p"] == "tab.prev"
assert keys_after["global"]["ctrl-alt-t"] == "tab.rename"
assert keys_after["global"]["ctrl-b shift-t"] == "tab.rename"
assert keys_after["terminal"]["cmd-c"] == "terminal.copy"
assert keys_after["terminal"]["ctrl-b ctrl-b"] == "send:\u0002"
assert keys_after["layout:coord-dash"]["cmd-w"] == "my-sheet-tabs.close"
assert keys_after["global"]["cmd-p"] == "mod.open:my-picker"
assert keys_after["global"]["cmd-shift-r"] == "mod.open:roadboard"
assert "cmd-shift-r" not in keys_after["layout:coord-dash"]

keys_after["global"]["cmd-p"] = "mod.open:picker"
keys_after["layout:coord-dash"]["cmd-shift-r"] = "my-sheet-side.roadboard"
with open(keys_json, "w", encoding="utf-8") as fh:
    json.dump(keys_after, fh)
subprocess.run(["python3", keys_converge, keys_json], check=True)
with open(keys_json, encoding="utf-8") as fh:
    keys_after = json.load(fh)
assert "cmd-shift-r" not in keys_after["layout:coord-dash"]
assert keys_after["global"]["cmd-p"] == "mod.open:my-picker"
assert keys_after["global"]["cmd-shift-r"] == "mod.open:roadboard"

# Preserves user-chosen alternative bindings in global and layout:coord-dash.
keys_after["global"]["ctrl-alt-v"] = "custom.split"
keys_after["global"]["cmd-p"] = "custom.picker"
keys_after["global"]["cmd-shift-r"] = "custom.global"
keys_after["layout:coord-dash"]["cmd-w"] = "custom.action"
keys_after["layout:coord-dash"]["cmd-shift-r"] = "custom.roadboard"
with open(keys_json, "w", encoding="utf-8") as fh:
    json.dump(keys_after, fh)
subprocess.run(["python3", keys_converge, keys_json], check=True)
with open(keys_json, encoding="utf-8") as fh:
    reloaded = json.load(fh)
assert reloaded["global"]["ctrl-alt-v"] == "custom.split"
assert reloaded["global"]["cmd-p"] == "custom.picker"
assert reloaded["global"]["cmd-shift-r"] == "custom.global"
assert reloaded["layout:coord-dash"]["cmd-w"] == "custom.action"
assert reloaded["layout:coord-dash"]["cmd-shift-r"] == "custom.roadboard"
assert keys_after["layout:coord-dash-chat"]["cmd-w"] == "coord-chat-tabs.close"

# Baseline keys.json seeds missing file and fills missing sections/bindings while keeping custom overrides.
keys_baseline = os.path.join(root, "config/herdr2/herdr-app/keys.json")
with open(keys_baseline, encoding="utf-8") as fh:
    baseline_data = json.load(fh)
fresh_keys = os.path.join(tmpdir, "fresh-keys.json")
subprocess.run(["python3", keys_converge, fresh_keys, keys_baseline], check=True)
with open(fresh_keys, encoding="utf-8") as fh:
    fresh_loaded = json.load(fh)
assert fresh_loaded == baseline_data
stock_keys = os.path.join(tmpdir, "stock-keys.json")
with open(stock_keys, "w", encoding="utf-8") as fh:
    json.dump({"global": {"cmd-p": "mod.open:picker", "cmd-w": "tab.close", "ctrl-alt-v": "custom.split"}, "terminal": {"cmd-c": "terminal.copy"}}, fh)
subprocess.run(["python3", keys_converge, stock_keys, keys_baseline], check=True)
with open(stock_keys, encoding="utf-8") as fh:
    stock_loaded = json.load(fh)
assert stock_loaded["global"]["cmd-p"] == "mod.open:my-picker"
assert stock_loaded["global"]["cmd-shift-r"] == "mod.open:roadboard"
assert stock_loaded["global"]["ctrl-alt-v"] == "custom.split"
assert stock_loaded["terminal"]["ctrl-b ctrl-b"] == "send:\u0002"
assert stock_loaded["layout:coord-dash-chat"]["cmd-w"] == "coord-chat-tabs.close"
assert stock_loaded["layout:flockbook"]["ctrl-`"] == "flockbook.terminal"

# 6b3. converge-project-agents.py: replaces legacy herdr-projects AGENTS.md, preserves custom AGENTS.md, skips backups/skeletons.
proj_converge = os.path.join(root, "config/herdr2/converge-project-agents.py")
proj_root = os.path.join(tmpdir, "projects")
demo = os.path.join(proj_root, "demo-app")
custom = os.path.join(proj_root, "custom-app")
skel = os.path.join(proj_root, "demo-app.skeleton-20260101")
os.makedirs(demo)
os.makedirs(custom)
os.makedirs(skel)

with open(os.path.join(demo, "PROJECT.md"), "w", encoding="utf-8") as fh:
    fh.write('+++\nname = "Demo App"\ngoal = "Ship reliable tooling."\n\n[[repos]]\npath = "/tmp/repo-a"\n+++\n\n# Instructions\n\nAlways run unit tests before creating a PR.\n')
with open(os.path.join(demo, "AGENTS.md"), "w", encoding="utf-8") as fh:
    fh.write('# Demo App\n\nThis folder is the home of the Herdr project "Demo App". Written by herdr-projects; `doctor --fix` refreshes it.\n')

with open(os.path.join(custom, "PROJECT.md"), "w", encoding="utf-8") as fh:
    fh.write('+++\nname = "Custom App"\n+++\n')
with open(os.path.join(custom, "AGENTS.md"), "w", encoding="utf-8") as fh:
    fh.write("# Custom Hand-Written Rules\nDo not overwrite me.\n")

with open(os.path.join(skel, "PROJECT.md"), "w", encoding="utf-8") as fh:
    fh.write('+++\nname = "Skeleton"\n+++\n')
with open(os.path.join(skel, "AGENTS.md"), "w", encoding="utf-8") as fh:
    fh.write("Written by herdr-projects;\n")

subprocess.run(["python3", proj_converge, proj_root], check=True)
with open(os.path.join(demo, "AGENTS.md"), encoding="utf-8") as fh:
    demo_agents = fh.read()
assert "<!-- managed-by: hc-threads -->" in demo_agents
assert "# Demo App" in demo_agents
assert "/tmp/repo-a" in demo_agents
assert "hc-thread spawn --project demo-app" in demo_agents
assert "Read `PROJECT.md`" in demo_agents
assert "herdr-projects" not in demo_agents
assert os.path.islink(os.path.join(demo, "CLAUDE.md"))
assert os.readlink(os.path.join(demo, "CLAUDE.md")) == "AGENTS.md"

# Idempotent second run
subprocess.run(["python3", proj_converge, proj_root], check=True)
with open(os.path.join(demo, "AGENTS.md"), encoding="utf-8") as fh:
    assert fh.read() == demo_agents

# Custom AGENTS.md and skeleton dir untouched
with open(os.path.join(custom, "AGENTS.md"), encoding="utf-8") as fh:
    assert fh.read() == "# Custom Hand-Written Rules\nDo not overwrite me.\n"
with open(os.path.join(skel, "AGENTS.md"), encoding="utf-8") as fh:
    assert fh.read() == "Written by herdr-projects;\n"

# 6b4. sync-herdr-app-mods.py: replaces /nix/store symlinks with real files, keeps realpath inside mod dir, preserves gpui-kit.d.ts.
mods_sync = os.path.join(root, "config/herdr2/sync-herdr-app-mods.py")
src_mods = os.path.join(tmpdir, "nix-store-mods")
dst_mods = os.path.join(tmpdir, "herdr-app-mods")
os.makedirs(os.path.join(src_mods, "my-sheet-side", "__pycache__"))
with open(os.path.join(src_mods, "my-sheet-side", "agents.js"), "w", encoding="utf-8") as fh:
    fh.write("export const ok = true;\n")
with open(os.path.join(src_mods, "my-sheet-side", "__pycache__", "skip.pyc"), "wb") as fh:
    fh.write(b"\x00")
os.makedirs(os.path.join(dst_mods, "my-sheet-side"))
os.symlink(
    os.path.join(src_mods, "my-sheet-side", "agents.js"),
    os.path.join(dst_mods, "my-sheet-side", "agents.js"),
)
with open(os.path.join(dst_mods, "my-sheet-side", "gpui-kit.d.ts"), "w", encoding="utf-8") as fh:
    fh.write("// generated by herdr-app\n")
subprocess.run(["python3", mods_sync, src_mods, dst_mods], check=True)
synced_agents = os.path.join(dst_mods, "my-sheet-side", "agents.js")
assert not os.path.islink(synced_agents), "synced mod file must be a regular file, not a symlink"
assert os.path.realpath(synced_agents).startswith(os.path.realpath(os.path.join(dst_mods, "my-sheet-side")) + os.sep)
assert not os.path.exists(os.path.join(dst_mods, "my-sheet-side", "__pycache__"))
with open(os.path.join(dst_mods, "my-sheet-side", "gpui-kit.d.ts"), encoding="utf-8") as fh:
    assert fh.read() == "// generated by herdr-app\n"
mtime_before = os.stat(synced_agents).st_mtime_ns
subprocess.run(["python3", mods_sync, src_mods, dst_mods], check=True)
assert os.stat(synced_agents).st_mtime_ns == mtime_before, "unchanged mod file should not be rewritten"

# 6c. herdr-core-ensure.sh: no-op when hc missing, no-op when running, clean env when starting.
ensure = os.path.join(root, "config/herdr2/herdr-core-ensure.sh")
env_missing = dict(os.environ, HERDR_CORE_BIN=os.path.join(tmpdir, "does-not-exist"))
subprocess.run(["bash", ensure], env=env_missing, check=True)

stub_hc = os.path.join(tmpdir, "stub-hc")
log_file = os.path.join(tmpdir, "hc.log")
with open(stub_hc, "w", encoding="utf-8") as fh:
    fh.write("""#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STUB_LOG"
if [ "$1" = "server" ] && [ "$2" = "status" ]; then
  [ "${STUB_RUNNING:-0}" = "1" ] && exit 0 || exit 1
fi
if [ "$1" = "server" ] && [ "$2" = "start" ]; then
  printf 'CLAUDE_CODE_CHILD_SESSION=%s\\n' "${CLAUDE_CODE_CHILD_SESSION:-}" >> "$STUB_LOG"
  printf 'CLAUDECODE=%s\\n' "${CLAUDECODE:-}" >> "$STUB_LOG"
  printf 'HERDR_PANE_ID=%s\\n' "${HERDR_PANE_ID:-}" >> "$STUB_LOG"
  printf 'HC_TERMINAL_ID=%s\\n' "${HC_TERMINAL_ID:-}" >> "$STUB_LOG"
  printf 'AI_AGENT=%s\\n' "${AI_AGENT:-}" >> "$STUB_LOG"
  exit 0
fi
exit 0
""")
os.chmod(stub_hc, os.stat(stub_hc).st_mode | stat.S_IXUSR)

# Running -> must not call `server start`
base_env = dict(
    os.environ,
    HERDR_CORE_BIN=stub_hc,
    STUB_LOG=log_file,
    CLAUDE_CODE_CHILD_SESSION="1",
    CLAUDECODE="1",
    HERDR_PANE_ID="w1:p1",
    HC_TERMINAL_ID="t99",
    AI_AGENT="claude-code",
)
subprocess.run(["bash", ensure], env=dict(base_env, STUB_RUNNING="1"), check=True)
with open(log_file, encoding="utf-8") as fh:
    lines = fh.read().splitlines()
assert lines == ["server status"], f"unexpected calls when running: {lines}"

# Stopped -> calls `server start` with scrubbed environment
os.unlink(log_file)
subprocess.run(["bash", ensure], env=dict(base_env, STUB_RUNNING="0"), check=True)
with open(log_file, encoding="utf-8") as fh:
    text = fh.read()
assert "server start\n" in text
for var in ("CLAUDE_CODE_CHILD_SESSION=", "CLAUDECODE=", "HERDR_PANE_ID=", "HC_TERMINAL_ID=", "AI_AGENT="):
    assert f"{var}\n" in text, f"{var} was not scrubbed: {text}"

# 6d. roadboard-daemon-ensure.sh: no-op when binary or config missing, clean env on `daemon kick`.
rb_ensure = os.path.join(root, "config/herdr2/roadboard-daemon-ensure.sh")
subprocess.run(
    ["bash", rb_ensure],
    env=dict(os.environ, ROADBOARD_BIN=os.path.join(tmpdir, "no-rb"), ROADBOARD_CFG=os.path.join(tmpdir, "no-cfg")),
    check=True,
)
rb_stub = os.path.join(tmpdir, "stub-rb")
rb_cfg = os.path.join(tmpdir, "rb.toml")
rb_log = os.path.join(tmpdir, "rb.log")
with open(rb_cfg, "w", encoding="utf-8") as fh:
    fh.write('herdr_bin = "hc"\n')
with open(rb_stub, "w", encoding="utf-8") as fh:
    fh.write("""#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$RB_LOG"
printf 'CLAUDE_CODE_CHILD_SESSION=%s\\n' "${CLAUDE_CODE_CHILD_SESSION:-}" >> "$RB_LOG"
printf 'HERDR_SOCKET_PATH=%s\\n' "${HERDR_SOCKET_PATH:-}" >> "$RB_LOG"
printf 'HC_TERMINAL_ID=%s\\n' "${HC_TERMINAL_ID:-}" >> "$RB_LOG"
""")
os.chmod(rb_stub, os.stat(rb_stub).st_mode | stat.S_IXUSR)
subprocess.run(
    ["bash", rb_ensure],
    env=dict(
        os.environ,
        ROADBOARD_BIN=rb_stub,
        ROADBOARD_CFG=rb_cfg,
        RB_LOG=rb_log,
        CLAUDE_CODE_CHILD_SESSION="1",
        HERDR_SOCKET_PATH="/tmp/old.sock",
        HC_TERMINAL_ID="t7",
    ),
    check=True,
)
with open(rb_log, encoding="utf-8") as fh:
    rb_text = fh.read()
assert "daemon kick\n" in rb_text, rb_text
for var in ("CLAUDE_CODE_CHILD_SESSION=", "HERDR_SOCKET_PATH=", "HC_TERMINAL_ID="):
    assert f"{var}\n" in rb_text, f"{var} was not scrubbed: {rb_text}"

# 6e. herdr-core-resume-reporter.py: OSC 7577 MAC, ps eww parsing, Claude/Codex argv builders, SQLite matcher.
import base64
import hashlib
import importlib.util
import sqlite3

rep_spec = importlib.util.spec_from_file_location(
    "herdr_core_resume_reporter",
    os.path.join(root, "config/herdr2/herdr-core-resume-reporter.py"),
)
rep = importlib.util.module_from_spec(rep_spec)
rep_spec.loader.exec_module(rep)

tok = "0123456789abcdef0123456789abcdef"
seq = rep.format_osc7577(1234, 1700000000, tok, argv=["claude", "--resume", "11111111-2222-3333-4444-555555555555"], cwd="/tmp/demo")
assert seq is not None and seq.startswith("\x1b]7577;") and seq.endswith("\x1b\\")
inner = seq[len("\x1b]7577;"):-len("\x1b\\")]
body, mac_part = inner.rsplit(":mac=", 1)
assert mac_part == hashlib.sha256(f"{body}:{tok}".encode()).hexdigest()
assert f"argv={base64.b64encode(b'claude').decode()}," in body
assert rep.format_osc7577(1234, 1700000000, "short", argv=["claude"], cwd="/tmp") is None
assert rep.format_osc7577(1234, 1700000000, tok, argv=["claude"], cwd="relative") is None
clear_seq = rep.format_osc7577(1234, 1700000000, tok, clear=True)
assert clear_seq is not None and ":clear=1:mac=" in clear_seq

parsed_env = rep.parse_ps_eww_env(
    "claude --resume abc PATH=/usr/bin:/bin OSC7577_TOKEN=0123456789abcdef0123456789abcdef CLAUDE_CONFIG_DIR=/tmp/my dir/cfg USER=alice"
)
assert parsed_env["OSC7577_TOKEN"] == tok
assert parsed_env["CLAUDE_CONFIG_DIR"] == "/tmp/my dir/cfg"
assert parsed_env["USER"] == "alice"

sid = "11111111-2222-3333-4444-555555555555"
assert rep.build_claude_resume_argv(
    ["claude", "--model", "opus", "--resume", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "--dangerously-skip-permissions"],
    sid,
) == ["claude", "--model", "opus", "--dangerously-skip-permissions", "--resume", sid]
assert rep.build_claude_resume_argv(["claude", "-p", "hello"], sid) is None
assert rep.build_claude_resume_argv(["claude"], sid, "/tmp/cc") == [
    "/usr/bin/env", "CLAUDE_CONFIG_DIR=/tmp/cc", "claude", "--resume", sid,
]

claude_cfg = os.path.join(tmpdir, "claude-cfg")
os.makedirs(os.path.join(claude_cfg, "sessions"))
with open(os.path.join(claude_cfg, "sessions", "4242.json"), "w", encoding="utf-8") as fh:
    json.dump({"pid": 4242, "sessionId": sid, "cwd": "/tmp/work"}, fh)
assert rep.resolve_claude_session(4242, ["claude"], claude_cfg) == (sid, "/tmp/work")
assert rep.resolve_claude_session(9999, ["claude", "--resume", sid], claude_cfg) == (sid, None)

assert rep.build_codex_resume_argv(["codex", "-m", "gpt-5", "--full-auto", "-C", "/tmp"], sid) == [
    "codex", "resume", "-m", "gpt-5", "--full-auto", sid,
]
assert rep.build_codex_resume_argv(["codex", "exec", "hi"], sid) is None
assert rep.build_codex_resume_argv(["codex", "resume", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"], sid, "/tmp/cx") == [
    "/usr/bin/env", "CODEX_HOME=/tmp/cx", "codex", "resume", sid,
]

cx_home = os.path.join(tmpdir, "codex-home")
os.makedirs(cx_home)
con = sqlite3.connect(os.path.join(cx_home, "state_5.sqlite"))
con.execute("CREATE TABLE threads (id TEXT, title TEXT, name TEXT, cwd TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER)")
tid1 = "01a26b81-a953-7d62-b8fb-6cd4d0650aa1"
tid2 = "01a27065-7790-7702-828c-f4abc6d6d343"
con.execute("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, 0)", (tid1, "Fix auth retry", "Auth retry fix", "/tmp/proj", 1700000010, 1700000050))
con.execute("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, 0)", (tid2, "Long research prompt about distributed training", "Long research prompt…", "/tmp/proj", 1700000500, 1700000600))
con.commit()
con.close()
assert rep.match_codex_state_sqlite(cx_home, "/tmp/proj", "Auth retry fix | proj", None) == tid1
assert rep.match_codex_state_sqlite(cx_home, "/tmp/proj", "Long research prompt... | proj", None) == tid2
assert rep.match_codex_state_sqlite(cx_home, "/tmp/proj", "", 1700000005) == tid1
assert rep.match_codex_state_sqlite(cx_home, "/tmp/proj", "Ambiguous", None) is None

# Antigravity (`agy`) argv builder & conversation_summaries.db matcher
assert rep.is_agy_process("agy", ["agy"]) is True
assert rep.is_agy_process("bash", ["/Users/bytedance/.local/bin/agy", "--model", "gemini-2.5-pro"]) is True
assert rep.is_agy_process("claude", ["claude"]) is False
assert rep.extract_agy_resume_from_argv(["agy", "-r", sid]) == (True, sid)
assert rep.extract_agy_resume_from_argv(["agy", "--conversation", sid]) == (True, sid)
assert rep.extract_agy_resume_from_argv(["agy", "-p", "one-shot"]) == (False, None)
assert rep.extract_agy_resume_from_argv(["agy", "acp"]) == (False, None)
assert rep.build_agy_resume_argv(
    ["agy", "--model", "gemini-2.5-pro", "--dangerously-skip-permissions", "--conversation", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"],
    sid,
) == ["agy", "--model", "gemini-2.5-pro", "--dangerously-skip-permissions", "--conversation", sid]
assert rep.build_agy_resume_argv(["agy", "-p", "hello"], sid) is None
assert rep.build_agy_resume_argv(["agy", "conversations"], sid) is None

agy_home = os.path.join(tmpdir, "agy-home")
os.makedirs(agy_home)
agy_proj = os.path.join(tmpdir, "agy-proj")
os.makedirs(agy_proj)
con = sqlite3.connect(os.path.join(agy_home, "conversation_summaries.db"))
con.execute(
    "CREATE TABLE conversation_summaries ("
    "conversation_id TEXT, title TEXT, status TEXT, workspace_uris TEXT, last_modified_time INTEGER)"
)
aid1 = "7d622c17-25e8-4bd6-a9d9-8b807279c15e"
aid2 = "8e733d28-36f9-4ce7-b0e0-9c918380d26f"
aid_root = "4f772b72-0f41-44c4-ad29-47d618e4adef"
uris_json = json.dumps([f"file://{agy_proj}"])
con.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)", (aid1, "Herdr agy integration", "CASCADE_RUN_STATUS_RUNNING", uris_json, 1700000200))
con.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)", (aid2, "Older task", "CASCADE_RUN_STATUS_IDLE", uris_json, 1700000100))
con.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)", (aid_root, "", "CASCADE_RUN_STATUS_IDLE", json.dumps(["file:///"]), "0001-01-01 00:00:00+00:00"))
con.commit()
con.close()
assert rep.match_agy_summaries_sqlite(agy_home, agy_proj, None) == aid1
assert rep.match_agy_summaries_sqlite(agy_home, agy_proj, "Older task") == aid2
assert rep.match_agy_summaries_sqlite(agy_home, agy_proj, None, proc_start_epoch=1700000150) == aid1
PY

echo "herdr2_test: PASS"
