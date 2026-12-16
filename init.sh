#!/usr/bin/env bash
set -e

if [[ "${DEBUG-}" == "1" ]]; then
  set -x
fi

die() {
  echo "[init.sh] ERROR: $*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

SUDO_KEEPALIVE_PID=""

stop_sudo_keepalive() {
  if [[ -n "${SUDO_KEEPALIVE_PID-}" ]]; then
    kill "$SUDO_KEEPALIVE_PID" 2>/dev/null || true
    wait "$SUDO_KEEPALIVE_PID" 2>/dev/null || true
    SUDO_KEEPALIVE_PID=""
  fi
}

# Optional: pre-authenticate sudo up front and keep the timestamp warm so the
# later darwin-rebuild does not prompt again. This only helps when sudo actually
# caches credentials. On managed Macs with `timestamp_timeout=0`, or with
# Touch-ID-only auth, the pre-auth cannot be reused and would just add a second
# prompt. So it is opt-in (NIX_HM_SUDO_KEEPALIVE=1); by default darwin-rebuild
# issues the single sudo prompt itself.
start_sudo_keepalive() {
  if [[ "$(id -u)" -eq 0 || "${NIX_HM_SUDO_KEEPALIVE:-0}" != "1" ]]; then
    return 0
  fi

  need_cmd sudo
  echo "[init.sh] macOS activation needs administrator privileges; asking once now." >&2
  sudo -v

  (
    while true; do
      sleep 60
      sudo -n -v 2>/dev/null || exit 0
    done
  ) &
  SUDO_KEEPALIVE_PID="$!"
  trap stop_sudo_keepalive EXIT
  trap 'stop_sudo_keepalive; exit 130' INT
  trap 'stop_sudo_keepalive; exit 143' TERM
}

is_darwin() {
  [[ "$(uname -s)" == "Darwin" ]]
}

is_linux() {
  [[ "$(uname -s)" == "Linux" ]]
}

ensure_proxy_env() {
  local proxy="${PF_proxy:-${PF_PROXY-}}"
  local http="${PF_http_proxy:-${PF_HTTP_PROXY:-${proxy}}}"
  local https="${PF_https_proxy:-${PF_HTTPS_PROXY:-${proxy}}}"
  local no="${PF_no_proxy:-${PF_NO_PROXY-}}"

  if [[ -n "$http" ]]; then
    export http_proxy="$http"
    export HTTP_PROXY="$http"
  fi

  if [[ -n "$https" ]]; then
    export https_proxy="$https"
    export HTTPS_PROXY="$https"
  fi

  if [[ -n "$no" ]]; then
    export no_proxy="$no"
    export NO_PROXY="$no"
  fi
}

ensure_linux_prereqs() {
  local user="$1"

  need_cmd git
  need_cmd curl
  ensure_linux_nix_user_group "$user"
}

ensure_linux_nix_user_group() {
  local user="$1"

  if ! getent group nix-users >/dev/null 2>&1; then
    return 0
  fi

  if id -nG "$user" | tr ' ' '\n' | grep -qx nix-users; then
    return 0
  fi

  echo "[init.sh] WARNING: user '$user' is not in nix-users; adding it may require a new login shell before Nix works reliably" >&2
  if [[ "$(id -u)" -eq 0 ]]; then
    usermod -aG nix-users "$user" || true
  elif command -v sudo >/dev/null 2>&1; then
    sudo usermod -aG nix-users "$user" || true
  fi
}

install_nix_if_needed() {
  if command -v nix >/dev/null 2>&1; then
    return 0
  fi

  if maybe_source_nix_profile && command -v nix >/dev/null 2>&1; then
    return 0
  fi

  need_cmd curl
  ensure_proxy_env

  if is_darwin; then
    case "${NIX_HM_DARWIN_NIX_INSTALLER:-pkg}" in
      pkg)
        install_determinate_pkg_macos
        ;;
      cli)
        install_determinate_cli
        ;;
      *)
        die "unsupported NIX_HM_DARWIN_NIX_INSTALLER: ${NIX_HM_DARWIN_NIX_INSTALLER}"
        ;;
    esac
    return 0
  fi

  install_determinate_cli
}

install_determinate_cli() {
  # Determinate Nix Installer CLI path (works on macOS + Linux, non-interactive)
  # Ref: https://install.determinate.systems/nix
  # Pinned to a frozen tag for reproducibility; override with
  # NIX_HM_DETERMINATE_TAG (e.g. latest or a newer release tag) to move ahead.
  local determinate_tag="${NIX_HM_DETERMINATE_TAG:-v3.17.2}"
  local determinate_url="https://install.determinate.systems/nix/tag/${determinate_tag}"
  if [[ "$(id -u)" -eq 0 ]]; then
    curl -fsSL "$determinate_url" | sh -s -- install --no-confirm
  else
    need_cmd sudo
    curl -fsSL "$determinate_url" | sudo -E sh -s -- install --no-confirm
  fi
}

install_determinate_pkg_macos() {
  local pkg
  local pkg_dir
  local pkg_url="${NIX_HM_DETERMINATE_PKG_URL:-https://install.determinate.systems/determinate-pkg/stable/Universal}"

  pkg_dir="$(mktemp -d)"
  pkg="${pkg_dir}/Determinate.pkg"
  curl -fsSL "$pkg_url" -o "$pkg"

  if [[ "$(id -u)" -ne 0 ]]; then
    need_cmd sudo
    sudo installer -pkg "$pkg" -target /
  else
    need_cmd installer
    installer -pkg "$pkg" -target /
  fi

  rm -rf "$pkg_dir"
}

maybe_source_nix_profile() {
  local daemon_profile="${NIX_HM_NIX_DAEMON_PROFILE:-/nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh}"
  # Multi-user (daemon) install
  if [[ -f "$daemon_profile" ]]; then
    # shellcheck disable=SC1091
    . "$daemon_profile"
    return 0
  fi

  # Single-user install
  if [[ -f "$HOME/.nix-profile/etc/profile.d/nix.sh" ]]; then
    # shellcheck disable=SC1090
    . "$HOME/.nix-profile/etc/profile.d/nix.sh"
    return 0
  fi

  return 1
}

source_nix_profile() {
  if maybe_source_nix_profile; then
    return 0
  fi

  die "nix profile script not found; nix may not be installed correctly"
}

managed_nix_conf_block() {
  local user="$1"
  local include_trust="$2"
  local substituters="${NIX_HM_SUBSTITUTERS:-https://mirrors.ustc.edu.cn/nix-channels/store https://cache.nixos.org/}"
  local trusted_public_keys="${NIX_HM_TRUSTED_PUBLIC_KEYS:-cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY=}"

  cat <<EOF
# BEGIN dot-nix managed cache config
extra-substituters = ${substituters}
extra-trusted-public-keys = ${trusted_public_keys}
EOF

  if [[ "$include_trust" == "1" ]]; then
    cat <<EOF
extra-trusted-substituters = ${substituters}
extra-trusted-users = ${user}
EOF
  fi

  cat <<'EOF'
# END dot-nix managed cache config
EOF
}

write_managed_nix_conf() {
  local target="$1"
  local block="$2"
  local dir
  local old_body
  local new_file
  dir="$(dirname "$target")"
  old_body="$(mktemp)"
  new_file="$(mktemp)"

  if [[ -f "$target" ]]; then
    awk '
      /^# BEGIN dot-nix managed cache config$/ { skip = 1; next }
      /^# END dot-nix managed cache config$/ { skip = 0; next }
      !skip { print }
    ' "$target" > "$old_body"
  fi

  {
    cat "$old_body"
    if [[ -s "$old_body" ]]; then
      printf '\n'
    fi
    printf '%s\n' "$block"
  } > "$new_file"

  if [[ -f "$target" ]] && cmp -s "$target" "$new_file"; then
    rm -f "$old_body" "$new_file"
    return 1
  fi

  if [[ -w "$target" || ( ! -e "$target" && -w "$dir" ) ]]; then
    mkdir -p "$dir"
    cp "$new_file" "$target"
  else
    need_cmd sudo
    sudo mkdir -p "$dir"
    sudo cp "$new_file" "$target"
    sudo chmod 0644 "$target"
  fi

  rm -f "$old_body" "$new_file"
  return 0
}

ensure_nix_conf_include() {
  local target="$1"
  local include_file="$2"
  local dir
  local old_body
  local new_file
  dir="$(dirname "$target")"
  old_body="$(mktemp)"
  new_file="$(mktemp)"

  if [[ -f "$target" ]]; then
    awk '
      /^# BEGIN dot-nix managed cache config$/ { skip = 1; next }
      /^# END dot-nix managed cache config$/ { skip = 0; next }
      $0 == "!include " include_file { found = 1 }
      !skip { print }
      END {
        if (!found) {
          if (NR > 0) print ""
          print "!include " include_file
        }
      }
    ' include_file="$include_file" "$target" > "$old_body"
  else
    printf '!include %s\n' "$include_file" > "$old_body"
  fi

  cp "$old_body" "$new_file"

  if [[ -f "$target" ]] && cmp -s "$target" "$new_file"; then
    rm -f "$old_body" "$new_file"
    return 1
  fi

  if [[ -w "$target" || ( ! -e "$target" && -w "$dir" ) ]]; then
    mkdir -p "$dir"
    cp "$new_file" "$target"
  else
    need_cmd sudo
    sudo mkdir -p "$dir"
    sudo cp "$new_file" "$target"
    sudo chmod 0644 "$target"
  fi

  rm -f "$old_body" "$new_file"
  return 0
}

restart_nix_daemon() {
  if is_darwin && command -v launchctl >/dev/null 2>&1; then
    if launchctl print system/org.nixos.nix-daemon >/dev/null 2>&1; then
      sudo launchctl kickstart -k system/org.nixos.nix-daemon || echo "[init.sh] WARNING: failed to restart org.nixos.nix-daemon; restart it manually for nix.conf changes to take effect" >&2
    fi
  elif is_linux && command -v systemctl >/dev/null 2>&1; then
    if systemctl list-unit-files nix-daemon.service >/dev/null 2>&1; then
      sudo systemctl restart nix-daemon || echo "[init.sh] WARNING: failed to restart nix-daemon; restart it manually for nix.conf changes to take effect" >&2
    fi
  fi
}

ensure_nix_cache_config() {
  local user="$1"
  local user_conf="$HOME/.config/nix/nix.conf"
  local daemon_conf="/etc/nix/nix.conf"
  local daemon_custom_conf="/etc/nix/nix.custom.conf"
  local daemon_profile_dir="${NIX_HM_NIX_DAEMON_PROFILE_DIR:-/nix/var/nix/profiles/default}"
  local user_block
  local daemon_block
  local daemon_changed=false

  mkdir -p "$(dirname "$user_conf")"
  user_block="$(managed_nix_conf_block "$user" 0)"
  write_managed_nix_conf "$user_conf" "$user_block" || true

  # Multi-user Nix ignores user-provided substituters unless the user is trusted
  # by the daemon or the substituter is trusted daemon-wide.
  if [[ -d "$daemon_profile_dir" ]]; then
    daemon_block="$(managed_nix_conf_block "$user" 1)"
    if write_managed_nix_conf "$daemon_custom_conf" "$daemon_block"; then
      daemon_changed=true
    fi
    if ensure_nix_conf_include "$daemon_conf" "nix.custom.conf"; then
      daemon_changed=true
    fi
    if [[ "$daemon_changed" == "true" ]]; then
      restart_nix_daemon
    fi
  fi
}

prepare_darwin_etc_for_nix_darwin() {
  local etc_dir="${NIX_HM_ETC_DIR:-/etc}"
  local zshenv="${etc_dir}/zshenv"
  local backup="${zshenv}.before-nix-darwin"

  if [[ ! -e "$zshenv" || -L "$zshenv" ]]; then
    return 0
  fi

  if [[ -e "$backup" ]]; then
    backup="${backup}.$(date +%Y%m%d%H%M%S)"
  fi

  echo "[init.sh] moving existing $zshenv to $backup before nix-darwin activation"
  if [[ -w "$zshenv" && -w "$etc_dir" ]]; then
    mv "$zshenv" "$backup"
  else
    need_cmd sudo
    sudo mv "$zshenv" "$backup"
  fi
}

prepare_nix_darwin_activation() {
  if ! is_darwin; then
    return 0
  fi

  prepare_darwin_etc_for_nix_darwin
}

append_env_if_set() {
  local name
  for name in "$@"; do
    if [[ -n "${!name-}" ]]; then
      env_args+=("${name}=${!name}")
    fi
  done
}

safe_git_pull() {
  local dir="$1"
  if ! command -v git >/dev/null 2>&1; then
    return
  fi
  if [[ ! -d "$dir/.git" ]]; then
    return
  fi
  # Skip the pull when the worktree has staged, unstaged, or untracked changes.
  if ! git -C "$dir" diff --quiet || ! git -C "$dir" diff --cached --quiet || [[ -n "$(git -C "$dir" status --porcelain | grep '^??')" ]]; then
    echo "[init.sh] WARNING: local changes detected in $dir; skipping git pull" >&2
    echo "[init.sh] commit or stash the changes and run git pull manually" >&2
    return
  fi
  git -C "$dir" pull --rebase >&2 || true
}

early_pull_script_repo() {
  local script_dir="$1"
  shift
  local original_args=("$@")
  local before_head
  local after_head

  if [[ -f "$script_dir/flake.nix" && -d "$script_dir/.git" ]] && command -v git >/dev/null 2>&1; then
    before_head="$(git -C "$script_dir" rev-parse HEAD 2>/dev/null || true)"
    safe_git_pull "$script_dir"
    NIX_HM_EARLY_PULLED_DIR="$script_dir"
    after_head="$(git -C "$script_dir" rev-parse HEAD 2>/dev/null || true)"
    if [[ -n "$before_head" && -n "$after_head" && "$before_head" != "$after_head" && "${NIX_HM_REEXECED_AFTER_PULL-}" != "1" ]]; then
      echo "[init.sh] Repository updated; restarting with the new init.sh." >&2
      exec env NIX_HM_REEXECED_AFTER_PULL=1 bash "$script_dir/init.sh" "${original_args[@]}"
    fi
  fi
}

resolve_nix_hm_dir() {
  local script_dir="$1"
  local nix_hm_dir

  # Prefer using the repository that contains this script (common usage:
  # `git clone ... ~/.config/nix-hm && bash ~/.config/nix-hm/init.sh`).
  if [[ -f "$script_dir/flake.nix" ]]; then
    nix_hm_dir="$script_dir"
    if [[ "${NIX_HM_EARLY_PULLED_DIR-}" != "$nix_hm_dir" ]]; then
      safe_git_pull "$nix_hm_dir"
    fi
  else
    nix_hm_dir="$HOME/.config/nix-hm"
    if [[ -d "$nix_hm_dir/.git" ]]; then
      if [[ "${NIX_HM_EARLY_PULLED_DIR-}" != "$nix_hm_dir" ]]; then
        safe_git_pull "$nix_hm_dir"
      fi
    else
      rm -rf "$nix_hm_dir"
      git clone https://github.com/PannenetsF/dot-nix.git "$nix_hm_dir" >&2
    fi
  fi

  printf '%s\n' "$nix_hm_dir"
}

# Nix's GitHub fetcher does not read the GITHUB_TOKEN env var, so an
# unauthenticated `nix flake update` shares the per-IP api.github.com rate
# limit (60 requests/hour). Reuse a token from GITHUB_TOKEN/GH_TOKEN or the
# GitHub CLI (`gh auth token`) and inject it via NIX_CONFIG instead.
ensure_github_token() {
  local token=""
  local from_gh=false
  local restore_xtrace=false

  # xtrace would log the token on assignment lines (DEBUG=1).
  if [[ -o xtrace ]]; then
    set +x
    restore_xtrace=true
  fi

  token="${GITHUB_TOKEN:-${GH_TOKEN-}}"
  if [[ -z "$token" ]] && command -v gh >/dev/null 2>&1; then
    token="$(gh auth token 2>/dev/null || true)"
    if [[ -n "$token" ]]; then
      from_gh=true
    fi
  fi

  if [[ -z "$token" ]]; then
    if $restore_xtrace; then
      set -x
    fi
    echo "[init.sh] WARNING: no GitHub token available; 'nix flake update' may hit the unauthenticated api.github.com rate limit. Run 'gh auth login' or export GITHUB_TOKEN to avoid this." >&2
    return 0
  fi

  # Respect an access-tokens setting the caller already provided.
  if [[ "${NIX_CONFIG-}" != *access-tokens* ]]; then
    if [[ -n "${NIX_CONFIG-}" ]]; then
      export NIX_CONFIG="access-tokens = github.com=${token};${NIX_CONFIG}"
    else
      export NIX_CONFIG="access-tokens = github.com=${token}"
    fi
  fi

  if $restore_xtrace; then
    set -x
  fi
  if $from_gh; then
    echo "[init.sh] Using GitHub token from 'gh auth token' for authenticated API requests."
  fi
}

maybe_update_flake_inputs() {
  local nix_hm_dir="$1"

  echo "[init.sh] About to update flake inputs (nixpkgs, home-manager, etc.), then upgrade Homebrew formulae/casks."
  read -p "[init.sh] Continue? (y/N): " -n 1 -r
  echo
  if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "[init.sh] Upgrade cancelled."
    exit 0
  fi
  ensure_github_token
  echo "[init.sh] Running nix flake update..."
  (cd "$nix_hm_dir" && nix --extra-experimental-features "nix-command flakes" flake update)
}

assert_flake_has_system() {
  local nix_hm_dir="$1"
  local system="$2"

  if [[ ! -f "$nix_hm_dir/flake.nix" ]]; then
    die "flake.nix not found under $nix_hm_dir"
  fi

  # Early, user-friendly check for the common error:
  #   flake ... does not provide attribute 'homeConfigurations."$system".activationPackage'
  if ! grep -q "\"$system\"" "$nix_hm_dir/flake.nix"; then
    die "flake does not define homeConfigurations for '$system'. Please update $nix_hm_dir (git pull) to a version that includes darwin support."
  fi
}

darwin_env_args() {
  local user="$1"
  env_args=(
    "HOME=/var/root"
    "USER=root"
    "SUDO_USER=$user"
    "NIX_HM_HOME=$HOME"
    "NIX_HM_USER=$user"
    "NIX_HM_DEBUG=${DEBUG-}"
    "PATH=$PATH"
  )
  append_env_if_set \
    PIP_POSTFIX \
    PIP_INDEX_URL \
    PIP_EXTRA_INDEX_URL \
    PIP_TRUSTED_HOST \
    PIP_CONFIG_FILE \
    PIP_CERT \
    PIP_CLIENT_CERT \
    http_proxy \
    https_proxy \
    HTTP_PROXY \
    HTTPS_PROXY \
    no_proxy \
    NO_PROXY
}

activate_nix_darwin() {
  local nix_hm_dir="$1"
  local system="$2"
  local user="$3"

  prepare_nix_darwin_activation
  if [[ "$(id -u)" -ne 0 ]]; then
    need_cmd sudo
    echo "[init.sh] nix-darwin activation needs administrator privileges (password or Touch ID)." >&2
    local env_args
    darwin_env_args "$user"
    sudo env "${env_args[@]}" \
      nix --extra-experimental-features "nix-command flakes" run --impure "$nix_hm_dir#darwin-rebuild" -- \
      switch --flake "$nix_hm_dir/#${system}" --impure
  else
    NIX_HM_HOME="$HOME" NIX_HM_USER="$user" NIX_HM_DEBUG="${DEBUG-}" nix --extra-experimental-features "nix-command flakes" run --impure "$nix_hm_dir#darwin-rebuild" -- \
      switch --flake "$nix_hm_dir/#${system}" --impure
  fi
}

install_homebrew_if_needed() {
  local nix_hm_dir="$1"
  local bootstrap_script="${NIX_HM_BREW_BOOTSTRAP:-$nix_hm_dir/brew/install.sh}"

  if ! is_darwin; then
    return 0
  fi

  bash "$bootstrap_script"
}

# nix-darwin always activates Homebrew with `brew bundle --no-upgrade`, so a
# plain hm-update only converges to "installed". hm-upgrade additionally runs
# the *activated* system's own Brewfile with --upgrade followed by a greedy
# `brew upgrade --greedy --fetch-HEAD` pass after the switch.
current_system_dir() {
  printf '%s\n' "${NIX_HM_CURRENT_SYSTEM:-/run/current-system}"
}

current_system_brewfile() {
  local activate="$1/activate"
  [[ -r "$activate" ]] || return 1
  /usr/bin/grep -oE "/nix/store/[^\"' ]+-Brewfile" "$activate" | /usr/bin/tail -n 1
}

upgrade_homebrew_bundle() {
  local brew_bin="${NIX_HM_BREW_BIN:-brew}"
  if ! command -v "$brew_bin" >/dev/null 2>&1; then
    echo "[init.sh] Homebrew not found; skipping formula/cask upgrade." >&2
    return 0
  fi

  local system_path brewfile
  system_path="$(current_system_dir)"
  brewfile="${NIX_HM_SYSTEM_BREWFILE:-$(current_system_brewfile "$system_path" || true)}"
  if [[ -z "$brewfile" || ! -f "$brewfile" ]]; then
    die "could not locate the active system Brewfile from $system_path/activate; aborting Homebrew upgrade"
  fi

  echo "[init.sh] Running brew update to refresh the formula/cask index..."
  "$brew_bin" update
  echo "[init.sh] Upgrading formulae/casks per the active system Brewfile (brew bundle --upgrade)..."
  # A single failing entry must not abort post-switch maintenance (the greedy
  # pass, unquarantine pass, and bundle convergence still need to run). Typical
  # causes: the cask app is running and macOS TCC denies the in-place chgrp
  # (App Management approval, granted once per app), or a tap is temporarily
  # unreachable. Brew itself lists the failures; the user retries after
  # quitting the app or approving the prompt.
  if ! HOMEBREW_NO_AUTO_UPDATE=1 "$brew_bin" bundle --file="$brewfile" --upgrade; then
    echo "[init.sh] WARNING: some Homebrew upgrades failed; see Brew output above (running app or pending App Management approval?). Continuing." >&2
  fi

  echo "[init.sh] Running greedy Homebrew upgrade (brew upgrade --greedy --fetch-HEAD)..."
  # `brew bundle --upgrade` checks casks with `greedy: false` (skipping
  # `version :latest` and `auto_updates true` casks), leaves transitive formula
  # dependencies un-upgraded when their parent Brewfile formula did not bump,
  # and skips HEAD formulae (e.g. tdlib). HOMEBREW_NO_ASK=1 avoids a second
  # interactive confirmation prompt on Homebrew 7 (hm-upgrade already confirmed
  # upfront) while remaining ignored by older Homebrew versions.
  if ! HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ASK=1 "$brew_bin" upgrade --greedy --fetch-HEAD; then
    echo "[init.sh] WARNING: some Homebrew greedy upgrades failed; see Brew output above (running app or pending App Management approval?). Continuing." >&2
  fi

  # Homebrew 7 force-quarantines cask artifacts with no opt-out. The
  # unnotarized bare-binary casks (claude-code, codex) would be re-blocked by
  # Gatekeeper after every upgrade; strip the xattr while the cask tree is
  # fresh. nix-darwin activation runs the same script for hm-update installs.
  local unquarantine_script
  unquarantine_script="${NIX_HM_UNQUARANTINE_SCRIPT:-$(dirname "${BASH_SOURCE[0]}")/brew/unquarantine-casks.sh}"
  if [[ -f "$unquarantine_script" ]]; then
    BREW_BIN="$brew_bin" bash "$unquarantine_script" || true
  fi
}

# Strictly declarative brew set: uninstall formulae/casks not listed in the
# activated system Brewfile, then purge stale versions and download caches.
# Runs after every darwin switch (both hm-update and hm-upgrade).
#
# Homebrew 7 removed `brew bundle install --cleanup` ("disabled, no
# replacement"), and nix-darwin's onActivation.cleanup="uninstall" now emits
# that dead flag; the supported path is the standalone `brew bundle cleanup`
# subcommand. It is destructive by design: anything that must survive belongs
# in nix-darwin/homebrew.nix.
#
# Three quirks this wraps:
#  - `cleanup --force` REPLACES the whole tap trust store with Brewfile
#    `trusted:` entries, which the nix-darwin-generated Brewfile cannot
#    express, so trust is wiped every run; re-trust the Brewfile's taps
#    immediately after.
#  - with the store wiped, formula metadata from third-party taps fails the
#    trust gate, so cleanup's recursive-dependency protection silently omits
#    the dep trees of Brewfile formulae that live in such taps (e.g.
#    emacs-plus from d12frosted/emacs-plus): the formula keg survives but
#    gdk-pixbuf/pango/librsvg/gcc/... get uninstalled as "orphans". Run the
#    pass with HOMEBREW_NO_REQUIRE_TAP_TRUST=1 — the Brewfile is generated in
#    the read-only Nix store and is itself the trusted input here.
#  - the same wiped-store gate aborts cleanup's internal `brew cleanup` cache
#    sweep; rerun it once trust is restored.
converge_homebrew_bundle() {
  local brew_bin="${NIX_HM_BREW_BIN:-brew}"
  if ! command -v "$brew_bin" >/dev/null 2>&1; then
    echo "[init.sh] Homebrew not found; skipping brew bundle cleanup." >&2
    return 0
  fi

  local system_path brewfile
  system_path="$(current_system_dir)"
  brewfile="${NIX_HM_SYSTEM_BREWFILE:-$(current_system_brewfile "$system_path" || true)}"
  if [[ -z "$brewfile" || ! -f "$brewfile" ]]; then
    echo "[init.sh] could not locate the active system Brewfile; skipping brew bundle cleanup." >&2
    return 0
  fi

  # Trust first: loading the Brewfile itself requires its third-party taps to
  # be trusted, and the local dot-nix tap casks come from a custom remote.
  echo "[init.sh] Trusting Brewfile taps..."
  local tap
  while IFS= read -r tap; do
    [[ -n "$tap" ]] && "$brew_bin" trust --quiet "$tap" || true
  done < <(/usr/bin/sed -n 's/^tap[[:space:]]*"\([^"]*\)".*/\1/p' "$brewfile")

  # Uninstalls land here. NO_REQUIRE_TAP_TRUST keeps dependency metadata for
  # third-party-tap formulae loadable after cleanup replaces the trust store
  # (see quirk #2 above). The pass may still exit nonzero on its trailing
  # cache sweep, which is why a second cache pass runs after re-trust.
  echo "[init.sh] Removing Homebrew formulae/casks not in the system Brewfile..."
  HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_REQUIRE_TAP_TRUST=1 \
    "$brew_bin" bundle --file="$brewfile" cleanup --force || true

  echo "[init.sh] Re-trusting Brewfile taps (cleanup reset the trust store)..."
  while IFS= read -r tap; do
    [[ -n "$tap" ]] && "$brew_bin" trust --quiet "$tap" || true
  done < <(/usr/bin/sed -n 's/^tap[[:space:]]*"\([^"]*\)".*/\1/p' "$brewfile")

  echo "[init.sh] Purging old Homebrew versions and download caches..."
  HOMEBREW_NO_AUTO_UPDATE=1 "$brew_bin" cleanup || true
}

activate_home_manager() {
  local nix_hm_dir="$1"
  local system="$2"
  local user="$3"

  set +e
  HOME="$HOME" USER="$user" NIX_HM_DEBUG="${DEBUG-}" nix --extra-experimental-features "nix-command flakes" run nixpkgs#home-manager -- \
    --extra-experimental-features "nix-command flakes" \
    switch -b backup --flake "$nix_hm_dir/#${system}" --impure
  local rc=$?
  set -e

  if [[ $rc -ne 0 ]]; then
    HOME="$HOME" USER="$user" NIX_HM_DEBUG="${DEBUG-}" nix --extra-experimental-features "nix-command flakes" run nixpkgs#home-manager -- \
      --extra-experimental-features "nix-command flakes" \
      switch -b backup --flake "$nix_hm_dir/#${system}"
  fi
}

restore_environment() {
  local nix_hm_dir="$1"
  local system="$2"
  local user="$3"
  local use_home_manager="$4"

  assert_flake_has_system "$nix_hm_dir" "$system"

  # flake.nix derives username/homeDirectory from USER/HOME, SUDO_USER, or
  # NIX_HM_*. Darwin activation keeps --impure on both nix run and
  # darwin-rebuild switch so nix-darwin can evaluate those values.
  if [[ "${DEBUG-}" == "1" ]]; then
    echo "[init.sh][debug] system=$system"
    echo "[init.sh][debug] nix_hm_dir=$nix_hm_dir"
    echo "[init.sh][debug] USER=$user"
    echo "[init.sh][debug] HOME=$HOME"
  fi

  if is_darwin && [[ "$use_home_manager" != true ]]; then
    install_homebrew_if_needed "$nix_hm_dir"
    activate_nix_darwin "$nix_hm_dir" "$system" "$user"
    return
  fi

  activate_home_manager "$nix_hm_dir" "$system" "$user"
}

system_from_host() {
  local arch
  local os
  os="$(uname -s)"
  arch="$(uname -m)"

  case "$os" in
    Linux)
      case "$arch" in
        x86_64) echo "x86_64-linux" ;;
        aarch64|arm64) echo "aarch64-linux" ;;
        *) die "unsupported architecture on Linux: $arch" ;;
      esac
      ;;
    Darwin)
      case "$arch" in
        x86_64) echo "x86_64-darwin" ;;
        arm64) echo "aarch64-darwin" ;;
        *) die "unsupported architecture on macOS: $arch" ;;
      esac
      ;;
    *)
      die "unsupported OS: $os"
      ;;
  esac
}

main() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

  local original_args=("$@")
  local do_upgrade=false
  local use_host=false
  local use_docker=false
  local use_home_manager=false
  if [[ "${NIX_HM_PROFILE-}" == "host" ]]; then
    use_host=true
  fi
  if [[ "${NIX_HM_PROFILE-}" == "docker" ]]; then
    use_docker=true
  fi
  if [[ "${NIX_HM_USE_HOME_MANAGER-}" == "1" ]]; then
    use_home_manager=true
  fi

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --upgrade)
        do_upgrade=true
        ;;
      --host)
        use_host=true
        ;;
      --docker)
        use_docker=true
        ;;
      --home-manager)
        use_home_manager=true
        ;;
      *)
        die "unknown argument: $1"
        ;;
    esac
    shift
  done

  if [[ "$use_host" == true && "$use_docker" == true ]]; then
    die "--host and --docker are mutually exclusive"
  fi

  ensure_proxy_env
  early_pull_script_repo "$script_dir" "${original_args[@]}"

  if is_darwin && [[ "$use_home_manager" != true ]]; then
    start_sudo_keepalive
  fi

  # 1. Install Nix when it is missing.
  install_nix_if_needed
  source_nix_profile
  need_cmd nix
  local user
  user="$(whoami)"

  # Keep host prerequisites narrow: command availability and Nix user group only.
  if is_linux; then
    ensure_linux_prereqs "$user"
  elif is_darwin; then
    need_cmd git
    need_cmd curl
  else
    die "unsupported OS: $(uname -s)"
  fi

  ensure_nix_cache_config "$user"

  # Optional: keep old behavior behind an opt-in env to avoid weakening SSH security by default.
  if [[ "${NIX_HM_DISABLE_STRICT_SSH-}" == "1" ]]; then
    git config --global core.sshCommand 'ssh -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=no'
  fi

  # 2. Use the repo containing this script, or clone nix-hm when curl-installed.
  local nix_hm_dir
  nix_hm_dir="$(resolve_nix_hm_dir "$script_dir")"

  local system
  system="$(system_from_host)"
  if [[ "$system" == *-linux ]]; then
    if [[ "$use_docker" == true ]]; then
      system="${system}-docker"
    elif [[ "$use_host" == true ]]; then
      system="${system}-host"
    fi
  elif [[ "$use_docker" == true ]]; then
    die "--docker is only supported on Linux"
  fi

  if [[ "$do_upgrade" == true ]]; then
    maybe_update_flake_inputs "$nix_hm_dir"
  fi

  # 3. Restore the declarative environment through Nix.
  # 4. Python/nvim dependencies are handled by Home Manager activation scripts.
  restore_environment "$nix_hm_dir" "$system" "$user" "$use_home_manager"

  # hm-upgrade also refreshes Homebrew packages against the freshly activated
  # system's Brewfile; plain hm-update leaves installed brews/casks untouched.
  if [[ "$do_upgrade" == true ]] && is_darwin \
     && [[ "$use_home_manager" != true ]]; then
    upgrade_homebrew_bundle
  fi

  # Converge the brew set to the activated Brewfile on every darwin switch
  # (hm-update and hm-upgrade): uninstall undeclared formulae/casks and purge
  # stale caches. Homebrew 7 removed bundle's --cleanup switch, so this cannot
  # live in nix-darwin's onActivation; see converge_homebrew_bundle.
  if is_darwin && [[ "$use_home_manager" != true ]]; then
    converge_homebrew_bundle
  fi
}

main "$@"
