#!/usr/bin/env bash
set -euo pipefail

failures=0
herdi_version="0.8.1"

if [[ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]]; then
  # shellcheck disable=SC1091
  . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh
fi

export PATH="/run/current-system/sw/bin:/etc/profiles/per-user/${USER}/bin:/opt/homebrew/bin:/usr/local/bin:${PATH}"

fail() {
  echo "[FAIL] $*" >&2
  failures=$((failures + 1))
}

pass() {
  echo "[ OK ] $*"
}

require_darwin() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    fail "this acceptance check must run on macOS"
    return 1
  fi
}

check_command() {
  local name="$1"
  if command -v "$name" >/dev/null 2>&1; then
    pass "command available: $name"
  else
    fail "missing command: $name"
  fi
}

check_command_absent() {
  local name="$1"
  if command -v "$name" >/dev/null 2>&1; then
    fail "unexpected command available: $name"
  else
    pass "command absent: $name"
  fi
}

check_app() {
  local app="$1"
  if [[ -d "/Applications/${app}.app" || -d "${HOME}/Applications/${app}.app" ]]; then
    pass "app installed: $app"
  else
    fail "missing app: $app"
  fi
}

check_path() {
  local path="$1"
  if [[ -e "$path" ]]; then
    pass "path exists: $path"
  else
    fail "missing path: $path"
  fi
}

check_http_200() {
  local url="$1"
  local code
  code="$(curl -fsS -o /dev/null -w '%{http_code}' --max-time 3 "$url" 2>/dev/null || true)"
  if [[ "$code" == "200" ]]; then
    pass "HTTP 200: $url"
  else
    fail "service not answering 200: $url (got '${code:-nothing}')"
  fi
}

# The relay puts its index page behind HERDR_RELAY_TOKEN once the machine-local
# config.env sets one, so send it as a Bearer (read without sourcing the file).
check_relay_http_200() {
  local url="$1"
  local config_env="${HOME}/.config/herdr-remote/config.env"
  local token=""
  local code
  if [[ -r "$config_env" ]]; then
    token="$(sed -n 's/^HERDR_RELAY_TOKEN=//p' "$config_env" | tail -n 1 | tr -d "\"'")"
  fi
  if [[ -n "$token" ]]; then
    code="$(curl -fsS -o /dev/null -w '%{http_code}' --max-time 3 \
      -H "Authorization: Bearer ${token}" "$url" 2>/dev/null || true)"
  else
    code="$(curl -fsS -o /dev/null -w '%{http_code}' --max-time 3 "$url" 2>/dev/null || true)"
  fi
  if [[ "$code" == "200" ]]; then
    pass "HTTP 200: $url"
  else
    fail "service not answering 200: $url (got '${code:-nothing}')"
  fi
}

check_binary_contains() {
  local path="$1"
  local expected="$2"
  local label="$3"

  if [[ -x "$path" ]] && /usr/bin/strings "$path" | grep -F "$expected" >/dev/null; then
    pass "$label contains $expected"
  else
    fail "$label does not contain $expected"
  fi
}

check_absent() {
  local path="$1"
  if [[ -e "$path" || -L "$path" ]]; then
    fail "unexpected path exists: $path"
  else
    pass "path absent: $path"
  fi
}

check_default() {
  local domain="$1"
  local key="$2"
  local expected="$3"
  local actual

  actual="$(defaults read "$domain" "$key" 2>/dev/null || true)"
  if [[ "$actual" == "$expected" ]]; then
    pass "default ${domain} ${key} = ${expected}"
  else
    fail "default ${domain} ${key}: expected '${expected}', got '${actual}'"
  fi
}

check_plist_value() {
  local plist="$1"
  local key="$2"
  local expected="$3"
  local actual

  actual="$(/usr/libexec/PlistBuddy -c "Print :${key}" "$plist" 2>/dev/null || true)"
  if [[ "$actual" == "$expected" ]]; then
    pass "plist ${plist} ${key} = ${expected}"
  else
    fail "plist ${plist} ${key}: expected '${expected}', got '${actual}'"
  fi
}

check_launch_agent() {
  local label="$1"
  local uid
  uid="$(id -u)"

  if launchctl print "gui/${uid}/${label}" >/dev/null 2>&1; then
    pass "launch agent loaded: $label"
  else
    fail "launch agent not loaded: $label"
  fi
}

require_darwin || true

window_manager="${NIX_HM_WM:-$(cat /etc/dot-nix/window-manager 2>/dev/null || echo unknown)}"
case "$window_manager" in
omniwm) ;;
*) fail "expected /etc/dot-nix/window-manager to be omniwm, got: $window_manager" ;;
esac

check_command nix
check_command brew
check_command duti
check_command_absent alacritty
check_command_absent wezterm

for app in \
  "1Password" \
  "Firefox" \
  "Herdi" \
  "Karabiner-Elements" \
  "kitty" \
  "Maccy" \
  "Raycast" \
  "Snipaste" \
  "Visual Studio Code" \
  "Zed" \
  "Zotero"; do
  check_app "$app"
done

check_path "${HOME}/.config/skhd/skhdrc"
check_path "${HOME}/.skhdrc"
check_path "${HOME}/.config/skhd/toggle_kitty_dropdown.sh"
check_path "${HOME}/.config/karabiner/karabiner.json"
check_absent "${HOME}/.config/alacritty/alacritty.toml"
check_absent "${HOME}/.config/wezterm/wezterm.lua"
check_path "${HOME}/.config/kitty/kitty.conf"
check_path "${HOME}/.config/kitty/tab_bar.py"
check_path "${HOME}/.config/kitty/theme.conf"
check_absent "/Applications/Nix Apps/Alacritty.app"
check_absent "/Applications/WezTerm.app"
check_path "${HOME}/Pictures/Screenshots"

for removed_cask in wezterm wezterm@nightly; do
  if brew list --cask --versions "$removed_cask" >/dev/null 2>&1; then
    fail "removed cask remains installed: $removed_cask"
  else
    pass "cask absent: $removed_cask"
  fi
done

check_app OmniWM
check_command omniwmctl
check_default com.apple.spaces spans-displays 0
for process in AeroSpace borders; do
  if pgrep -u "$(id -u)" -x "$process" >/dev/null 2>&1; then
    fail "conflicting process still running: $process"
  else
    pass "conflicting process absent: $process"
  fi
done
# First launch, permissions, and monitor setup intentionally remain manual.
if pgrep -u "$(id -u)" -x OmniWM >/dev/null 2>&1; then
  pass "OmniWM is running (verify permissions and tiling manually)"
else
  fail "OmniWM not running; complete manual onboarding before acceptance"
fi
omniwm_settings="${HOME}/.config/omniwm/settings.toml"
if [[ -f "$omniwm_settings" ]] \
    && grep -B1 'id = "focus.left"' "$omniwm_settings" | grep -Fq 'binding = "Option+H"' \
    && grep -B1 'id = "switchWorkspace.next"' "$omniwm_settings" | grep -Fq 'binding = "Option+Period"'; then
  pass "OmniWM curated keybindings seeded"
else
  fail "OmniWM curated keybindings missing; run config/omniwm/apply-hotkey-overrides.sh"
fi
check_launch_agent org.nix-community.home.skhd

check_default -g ApplePressAndHoldEnabled 0
check_default -g KeyRepeat 2
check_default com.apple.dock autohide 1
check_default com.apple.finder ShowPathbar 1
check_default com.raycast.macos raycastPreferredWindowMode compact
check_plist_value "${HOME}/Library/Preferences/org.p0deje.Maccy.plist" historySize 200

# herdr-remote relay (launchd agent) and Ovis bridge: both local
# loopback HTTP services, independent of herdr app UI state.
check_launch_agent org.nix-community.home.herdr-remote
check_relay_http_200 "http://127.0.0.1:8375/"
check_http_200 "http://127.0.0.1:7317/"

herdr_plugins="$(herdr plugin list 2>/dev/null || true)"
for plugin in devswha.ovis herdr-portal herdr.push; do
  if grep -Fq "$plugin" <<<"$herdr_plugins"; then
    pass "herdr plugin installed: $plugin"
  else
    fail "herdr plugin missing: $plugin"
  fi
done

# A healthy old web UI also returns 200. Verify the running source, not only
# the plugin registration, so a competing v0.4.11 process cannot pass acceptance.
if curl --noproxy '*' -fsS --max-time 10 http://127.0.0.1:7317/api/health \
    | python3 -c 'import json,sys; sys.exit(json.load(sys.stdin).get("web_ui", {}).get("revision") != "670ecb1ba06fbc051a42cf7ebe50bde34a0331c8")'; then
  pass "Ovis running the pinned fork revision"
else
  fail "Ovis runtime does not match the pinned fork (check competing web-ui processes)"
fi

# The personal TRAE-enabled Herdr must be the Nix package, not the Homebrew
# core formula: the resolved binary lives in the Nix profile and exposes the
# traex/traecli agent surface (a version string alone does not prove the fork).
herdr_path="$(command -v herdr 2>/dev/null || true)"
if [[ "$herdr_path" == /etc/profiles/per-user/*/bin/herdr || "$herdr_path" == /run/current-system/sw/bin/herdr || "$herdr_path" == "$HOME"/.nix-profile/bin/herdr ]]; then
  pass "herdr resolves to the Nix profile binary: $herdr_path"
else
  fail "herdr must resolve to the Nix profile, got: '${herdr_path:-not found}'"
fi
if [[ "$herdr_path" == /opt/homebrew/* ]]; then
  fail "herdr must not resolve to the Homebrew prefix: $herdr_path"
fi
if herdr agent start --help 2>/dev/null | grep -q traex \
  && herdr integration install --help 2>/dev/null | grep -q traex; then
  pass "herdr binary includes the traex/traecli agent integration"
else
  fail "herdr binary is missing the traex/traecli CLI surface (not the personal fork?)"
fi
if herdr --version 2>/dev/null | grep -Eq '^herdr [0-9]+\.[0-9]+\.[0-9]+'; then
  pass "herdr version: $(herdr --version 2>/dev/null)"
else
  fail "herdr --version did not report a version line"
fi

# Agent session integrations: activation ensures these via
# `herdr integration install`; status reports "current" (never "outdated" or
# "not installed") on machines where the agent itself is present.
if command -v codex >/dev/null 2>&1; then
  if herdr integration status 2>/dev/null | grep -F 'codex:' | grep -Fq 'current'; then
    pass "herdr codex integration current"
  else
    fail "herdr codex integration not current: $(herdr integration status 2>/dev/null | grep -F 'codex:' || true)"
  fi
fi
if herdr integration status 2>/dev/null | grep -F 'claude:' | grep -Fq 'current'; then
  pass "herdr claude integration current"
else
  fail "herdr claude integration not current"
fi

installed_herdi_cask="$(brew list --cask --versions herdi 2>/dev/null || true)"
if [[ "$installed_herdi_cask" == "herdi ${herdi_version}" ]]; then
  pass "Herdi cask version: ${herdi_version}"
else
  fail "Herdi cask: expected '${herdi_version}', got '${installed_herdi_cask}'"
fi

if [[ "$failures" -gt 0 ]]; then
  echo "${failures} acceptance check(s) failed" >&2
  exit 1
fi

echo "macOS acceptance checks passed"
