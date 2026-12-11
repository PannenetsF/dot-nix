#!/usr/bin/env bash
# Behavior tests for install-herdr-plugins.sh: the shared herdr post-activation
# body used by nix-darwin (macOS) and Home Manager (Linux). A stub `herdr`
# records its argv; nothing here touches the real config or server.
set -euo pipefail

# Never inherit a real CLI override into the stubbed activation cases.
unset HERDR_CLI

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# Stub herdr: append every invocation to $STUB_LOG. Replies are chosen by the
# STUB_MODE env the individual scenarios export.
make_stub() {
  local dir="$1"
  mkdir -p "$dir/bin"
  cat >"$dir/bin/herdr" <<'SH'
#!/usr/bin/env bash
printf '%q ' "$@" >>"$STUB_LOG"
printf '\n' >>"$STUB_LOG"
case "$1" in
  status)
    if [ "$STUB_MODE" = down ]; then
      echo '{}'
    else
      printf '{"server":{"version":"%s"}}\n' "$STUB_VERSION"
    fi
    ;;
  plugin)
    case "$2" in
      list)
        if [ "$3" = "--json" ]; then
          # STUB_NO_JSON=1 simulates a pre-JSON herdr that cannot name the
          # active install; the activation must then fall back to scanning the
          # known plugin directory layouts itself.
          if [ "${STUB_NO_JSON:-}" = 1 ]; then
            echo 'plugin list: unknown option'
          elif [ -n "${STUB_PROJECTS_ROOT:-}" ]; then
            owner="${STUB_PROJECTS_OWNER:-PannenetsF}"
            printf '{"type":"plugin_list","result":{"plugins":[{"plugin_id":"herdr-projects","plugin_root":"%s","source":{"kind":"github","owner":"%s","repo":"herdr-projects","managed_path":"%s"}}]}}\n' \
              "$STUB_PROJECTS_ROOT" "$owner" "$STUB_PROJECTS_ROOT"
          else
            echo '{"type":"plugin_list","result":{"plugins":[]}}'
          fi
        # STUB_PROJECTS_PIN simulates an already-registered projects plugin,
        # e.g. eliasstravik/herdr-projects@v1.2.13 for the rolloff case.
        elif [ -n "${STUB_PROJECTS_PIN:-}" ]; then
          printf -- '- herdr-projects (Projects) enabled [github:%s]\n' "$STUB_PROJECTS_PIN"
        else
          echo '[]'
        fi
        if [ "$3" != "--json" ]; then
          [ "${STUB_LEGACY_OVIS:-}" = 1 ] && printf '%s\n' '- devswha.herdr-web-ui (old) enabled [github:devswha/herdr-web-ui@v0.4.11]'
          [ -n "${STUB_OVIS_PIN:-}" ] && printf -- '- devswha.ovis (Ovis) enabled [github:PannenetsF/ovis@%s]\n' "$STUB_OVIS_PIN"
        fi
        ;;
      install)
        if [ "${@: -1}" = PannenetsF/ovis ]; then
          printf 'ovis_from_source=%s\n' "${OVIS_FROM_SOURCE:-}" >>"$STUB_LOG"
          [ "${STUB_OVIS_INSTALL_FAIL:-}" = 1 ] && exit 1
        fi
        ;;
      log)
        status=succeeded
        if [ "${STUB_OVIS_STOP_FAIL:-}" = 1 ]; then status=failed; fi
        if [ "${STUB_OVIS_ASYNC:-}" = 1 ] && [ ! -f "$HOME/action-polled" ]; then
          status=running
          touch "$HOME/action-polled"
        fi
        printf '{"result":{"logs":[{"log_id":"ovis-job","status":"%s"}]}}\n' "$status"
        ;;
      config-dir)
        # Real herdr prints the plugin's config dir and creates it on demand.
        d="$HOME/.config/herdr/plugins/config/$3"
        mkdir -p "$d"
        printf '%s\n' "$d"
        ;;
      action)
        if [ "$6" = devswha.ovis ] || [ "$6" = devswha.herdr-web-ui ]; then
          printf '%s\n' '{"result":{"log":{"log_id":"ovis-job"}}}'
        fi
        # `radar configure` writes its sidebar fence into the live config; mimic
        # that so the convergence guard sees a converged file and stays silent.
        # Without this the guard would (correctly) detect missing group rows on
        # every stubbed run and fire a repair, adding a second configure call.
        if [ "$3" = "invoke" ] && [ "$4" = "configure" ] && [ "$6" = "hhdebb.herdr-radar" ]; then
          cfg="${HERDR_CONFIG_DIR:-$HOME/.config/herdr}/config.toml"
          if ! grep -q 'herdr-radar sidebar block' "$cfg" 2>/dev/null; then
            printf '# >>> herdr-radar sidebar block\n[ui.sidebar.agents]\nrows = [[{ token = "$group" }]]\n# <<< herdr-radar sidebar block\n' >>"$cfg"
          fi
        fi
        ;;
    esac
    ;;
  integration)
    # The real installer self-gates with rc=1 ("install codex first") when
    # the target agent's config directory does not exist.
    [ "${STUB_INTEGRATION_FAIL:-}" = 1 ] && exit 1
    ;;
esac
exit 0
SH
  # Stub pkill so the 1.2 rolloff case never signals real daemons on the test
  # machine; log argv for pattern assertions.
  cat >"$dir/bin/pkill" <<'SH'
#!/usr/bin/env bash
printf 'pkill ' >>"$STUB_LOG"
printf '%q ' "$@" >>"$STUB_LOG"
printf '\n' >>"$STUB_LOG"
exit 0
SH
  cat >"$dir/bin/systemctl" <<'SH'
#!/usr/bin/env bash
[ "${STUB_OVIS_SYSTEMD:-}" = 1 ]
SH
  chmod +x "$dir/bin/herdr" "$dir/bin/pkill" "$dir/bin/systemctl"
}

template="$tmp/template.toml"
printf '# herdr template marker = 1\n' >"$template"

run_case() {
  local home="$1"; shift
  rm -rf "$home"; mkdir -p "$home"
  (
    export HOME="$home"
    export STUB_LOG="$home/calls.log"
    export HERDR_TEMPLATE="$template"
    export HERDR_CONFIG_DIR="$home/.config/herdr"
    export HERDR_PROJECTS_BIN="$home/nonexistent-herdr-projects"
    export HERDR_ROADBOARD_SRC="$home/no-roadboard"
    # Wrappers pass the full desired agent-integration list on every platform;
    # the installer self-gates when an agent directory is absent.
    export HERDR_AGENT_INTEGRATIONS="claude codex"
    "$@"
  )
}

# --- Case 1: fresh machine, server 0.9.5 -> template + every pinned plugin --
stub1="$tmp/stub1"; make_stub "$stub1"; home1="$tmp/home1"
STUB_MODE=ok STUB_VERSION=0.9.5 \
  HERDR_PUSH_RELAY_URL=http://127.0.0.1:8375 \
  run_case "$home1" env PATH="$stub1/bin:/usr/bin:/bin" \
  bash "$repo_root/install-herdr-plugins.sh"

[ -f "$home1/.config/herdr/config.toml" ] || fail "template not installed"
grep -q "marker = 1" "$home1/.config/herdr/config.toml" || fail "template content wrong"
[ ! -L "$home1/.config/herdr/config.toml" ] || fail "config must be a regular file, not symlink"

log1="$(cat "$home1/calls.log")"
# Agent integrations are ensured on every activation (local file merge, no
# server/network), so panes always carry their session id for radar/zoetrope.
echo "$log1" | grep -q "integration install claude" \
  || fail "claude agent integration not ensured"
echo "$log1" | grep -q "integration install codex" \
  || fail "codex agent integration not ensured"
echo "$log1" | grep -q "furkankly/zoetrope/herdr-plugin" || fail "zoetrope not installed"
echo "$log1" | grep -q "plugin install -y --ref be4cd1fecf9bf0684a0fe0f2dd1c2316bf819389 to4iki/herdr-unread-jump" \
  || fail "herdr-unread-jump not installed at the pinned ref"
echo "$log1" | grep -q "plugin install -y --ref v1.4.9-pf.5 PannenetsF/herdr-radar" \
  || fail "radar not installed at the pinned fork ref"
echo "$log1" | grep -q "PannenetsF/herdr-projects" || fail "projects not installed"
echo "$log1" | grep -q "server reload-config" || fail "server config not reloaded"

# radar configure must precede projects install (marker-block ownership order).
radar_cfg=$(echo "$log1" | grep -n "action invoke configure" | head -1 | cut -d: -f1)
proj_inst=$(echo "$log1" | grep -n "plugin install -y --ref v0.2.34-pf.17" | head -1 | cut -d: -f1)
[ -n "$radar_cfg" ] && [ -n "$proj_inst" ] && [ "$radar_cfg" -lt "$proj_inst" ] \
  || fail "radar configure ($radar_cfg) must run before projects install ($proj_inst)"

# state-start is invoked so the glyph daemon comes up without a server restart.
echo "$log1" | grep -q "action invoke state-start" || fail "radar state-start missing"

# Ovis must use our exact fork source, never the incompatible legacy plugin.
ovis_pin=c0a3c4028870de897fcaa9b1e33f756d7a81d937
echo "$log1" | grep -q "plugin install -y --ref $ovis_pin PannenetsF/ovis" \
  || fail "Ovis not installed at the pinned fork revision"
echo "$log1" | grep -q 'ovis_from_source=1' || fail "Ovis must build from source"
echo "$log1" | grep -q "action invoke start --plugin devswha.ovis" \
  || fail "Ovis start action missing"
echo "$log1" | grep -q 'devswha/herdr-web-ui' && fail "legacy web-ui must never be installed" || true

# herdr-portal: forked pinned tag. pf.1 keeps agent_status=unknown panes
# visible (upstream gives them no column bucket); pf.2 adds the attention
# column fed by the 0.2 projects fork's thread states. Installed on every
# platform; it opens on demand, so no action is invoked by activation.
echo "$log1" | grep -q "plugin install -y --ref v1.3.0-pf.4 PannenetsF/herdr-portal" \
  || fail "herdr-portal not installed at the pinned fork ref"
echo "$log1" | grep -q "herdr-portal.open" \
  && fail "portal opens on user request only; activation must not invoke it" || true

# projects configure: HERDR_PROJECTS_BIN points at a nonexistent path in this
# harness, so activation must fall back to the plugin action API; it has to
# run after radar configure (marker-block merge order).
echo "$log1" | grep -q "action invoke configure --plugin herdr-projects" \
  || fail "projects configure action fallback missing"
proj_cfg=$(echo "$log1" | grep -n "action invoke configure --plugin herdr-projects" \
  | head -1 | cut -d: -f1)
[ -n "$radar_cfg" ] && [ -n "$proj_cfg" ] && [ "$radar_cfg" -lt "$proj_cfg" ] \
  || fail "radar configure ($radar_cfg) must run before projects configure ($proj_cfg)"

# Convergence: the stub radar configure wrote the sidebar fence, so the live
# config carries the project group rows and the convergence guard must stay
# silent (no second radar configure, no projects action-API re-invocation).
grep -q 'herdr-radar sidebar block' "$home1/.config/herdr/config.toml" \
  || fail "converged config should carry the radar sidebar fence with group rows"
[ "$(echo "$log1" | grep -c 'action invoke configure --plugin hhdebb.herdr-radar')" -eq 1 ] \
  || fail "convergence guard must not re-invoke radar configure when group rows are present"
[ "$(echo "$log1" | grep -c 'action invoke configure --plugin herdr-projects')" -eq 1 ] \
  || fail "convergence guard must not re-invoke projects configure through the action API"

# herdr-push: pinned install, .env seeded once with the relay URL, mode 0600.
echo "$log1" | grep -q "plugin install -y --ref f4fdb06d5413ac2d96ca225ea33f288f41bfc001 dcolinmorgan/herdr-push" \
  || fail "herdr-push not installed at the pinned ref"
push_env1="$home1/.config/herdr/plugins/config/herdr.push/.env"
[ -f "$push_env1" ] || fail "herdr-push .env not seeded"
grep -Fxq "HERDR_RELAY=http://127.0.0.1:8375" "$push_env1" \
  || fail "herdr-push .env has wrong contents: $(cat "$push_env1")"
perm1="$(stat -c '%a' "$push_env1" 2>/dev/null || stat -f '%Lp' "$push_env1")"
[ "$perm1" = "600" ] || fail "herdr-push .env must be mode 0600, got $perm1"

# --- Ovis migration: successful build, awaited legacy stop, then start -----
seed_ovis_config() {
  mkdir -p "$HOME/.config/herdr/plugins/config/devswha.herdr-web-ui"
  printf 'OVIS_TOKEN=test-fixture-only\n' > "$HOME/.config/herdr/plugins/config/devswha.herdr-web-ui/env"
  if [ "${STUB_OVIS_EXISTING_ENV:-}" = 1 ]; then
    mkdir -p "$HOME/.config/herdr/plugins/config/devswha.ovis"
    printf 'OVIS_TOKEN=keep-existing-fixture\n' > "$HOME/.config/herdr/plugins/config/devswha.ovis/.env"
  fi
  bash "$repo_root/install-herdr-plugins.sh"
}
STUB_MODE=ok STUB_VERSION=0.9.5 STUB_LEGACY_OVIS=1 STUB_OVIS_ASYNC=1 \
  PATH="$stub1/bin:/usr/bin:/bin" run_case "$tmp/ovis-migrate" seed_ovis_config
migrate="$tmp/ovis-migrate/calls.log"
python3 - "$migrate" "$ovis_pin" <<'PY'
import pathlib,sys
lines=pathlib.Path(sys.argv[1]).read_text().splitlines()
commands=[
    "plugin install -y --ref " + sys.argv[2] + " PannenetsF/ovis",
    "plugin action invoke stop --plugin devswha.herdr-web-ui",
    "plugin log --plugin devswha.herdr-web-ui --limit 50",
    "plugin uninstall devswha.herdr-web-ui",
    "plugin action invoke start --plugin devswha.ovis",
]
positions=[next(i for i,l in enumerate(lines) if l.strip()==c) for c in commands]
assert positions == sorted(positions), positions
assert sum("plugin log --plugin devswha.herdr-web-ui" in l for l in lines) == 2
PY
migrated="$tmp/ovis-migrate/.config/herdr/plugins/config/devswha.ovis/env"
grep -q 'test-fixture-only' "$migrated" || fail "legacy credentials lost during migration"
perm="$(stat -c '%a' "$migrated" 2>/dev/null || stat -f '%Lp' "$migrated")"
[ "$perm" = 600 ] || fail "migrated config must be private"

# A matching pin is not reinstalled/restarted; a new Ovis .env wins over old env.
STUB_MODE=ok STUB_VERSION=0.9.5 STUB_OVIS_PIN="$ovis_pin" STUB_OVIS_EXISTING_ENV=1 \
  PATH="$stub1/bin:/usr/bin:/bin" run_case "$tmp/ovis-pinned" seed_ovis_config
grep -q 'PannenetsF/ovis\|action invoke stop' "$tmp/ovis-pinned/calls.log" \
  && fail "matching Ovis pin must not reinstall or stop" || true
[ ! -e "$tmp/ovis-pinned/.config/herdr/plugins/config/devswha.ovis/env" ] \
  || fail "legacy env must not be copied over an existing Ovis .env"

# Install/stop failures leave the old registration intact and never start a
# competing server. Both warn, rather than aborting unrelated HM activation.
for failure in install stop; do
  STUB_MODE=ok STUB_VERSION=0.9.5 STUB_LEGACY_OVIS=1 \
    STUB_OVIS_INSTALL_FAIL="$([ "$failure" = install ] && printf 1 || printf 0)" \
    STUB_OVIS_STOP_FAIL="$([ "$failure" = stop ] && printf 1 || printf 0)" \
    run_case "$tmp/ovis-fail-$failure" env PATH="$stub1/bin:/usr/bin:/bin" \
    bash "$repo_root/install-herdr-plugins.sh"
  grep -q 'plugin uninstall devswha.herdr-web-ui\|action invoke start --plugin devswha.ovis' "$tmp/ovis-fail-$failure/calls.log" \
    && fail "failed Ovis $failure must leave old plugin alone" || true
done
! grep -q 'action invoke stop' "$tmp/ovis-fail-install/calls.log" \
  || fail "failed fork build must not stop a working bridge"

# BOE's public aggregation service owns its checkout and lifecycle.
STUB_MODE=ok STUB_VERSION=0.9.5 STUB_OVIS_SYSTEMD=1 \
  run_case "$tmp/ovis-systemd" env PATH="$stub1/bin:/usr/bin:/bin" \
  bash "$repo_root/install-herdr-plugins.sh"
! grep -q 'PannenetsF/ovis\|devswha.ovis\|devswha.herdr-web-ui' "$tmp/ovis-systemd/calls.log" \
  || fail "must not install/start/stop a web plugin beside the BOE systemd service"

# --- Case 2: no herdr binary -> template lands, plugins skipped, exit 0 -----
home2="$tmp/home2"; mkdir -p "$home2"
(
  # PATH alone does not hide the installer's /usr/local/bin fallback.
  # Stub discovery too, so this case cannot invoke an installed real daemon.
  command() {
    if [ "${1:-}" = -v ] && [ "${2##*/}" = herdr ]; then
      return 1
    fi
    builtin command "$@"
  }
  export -f command
  run_case "$home2" env PATH="/usr/bin:/bin" \
    bash "$repo_root/install-herdr-plugins.sh"
)
[ -f "$home2/.config/herdr/config.toml" ] || fail "template should land without herdr"
[ ! -e "$home2/calls.log" ] || fail "no herdr calls expected when binary absent"

# --- Case 3: server down (bad status payload) -> plugins skipped ------------
stub3="$tmp/stub3"; make_stub "$stub3"; home3="$tmp/home3"
STUB_MODE=down HERDR_PUSH_RELAY_URL=http://127.0.0.1:8375 \
  run_case "$home3" env PATH="$stub3/bin:/usr/bin:/bin" \
  bash "$repo_root/install-herdr-plugins.sh"
log3="$(cat "$home3/calls.log")"
# zoetrope installs before the status gate (unchanged from the original
# activation); the gated radar/projects/web-ui/push set must not install while
# the server version is unobtainable.
echo "$log3" | grep -q "furkankly/zoetrope/herdr-plugin" || fail "zoetrope installs before the version gate"
echo "$log3" | grep -q "to4iki/herdr-unread-jump" || fail "unread-jump installs before the version gate (min herdr 0.7.5)"
# Integrations are a purely local file merge and never query the server, so
# they must still be ensured while the server version is unobtainable.
echo "$log3" | grep -q "integration install codex" \
  || fail "agent integrations must install outside the server-version gate"
echo "$log3" | grep -q "PannenetsF/herdr-radar" && fail "radar needs a reachable >=0.9.0 server" || true
echo "$log3" | grep -q "PannenetsF/herdr-projects" && fail "projects needs a reachable >=0.9.5 server" || true
echo "$log3" | grep -q "PannenetsF/ovis" && fail "Ovis needs a reachable >=0.9.0 server" || true
echo "$log3" | grep -q "PannenetsF/herdr-portal" && fail "portal installs inside the version gate" || true
echo "$log3" | grep -q "dcolinmorgan/herdr-push" && fail "push must wait for a reachable server" || true
[ ! -e "$home3/.config/herdr/plugins/config/herdr.push/.env" ] \
  || fail "push .env must not be seeded when the plugin did not install"
echo "$log3" | grep -q "server reload-config" || fail "reload-config should still run"

# --- Case 4: server 0.9.0 -> radar allowed, projects gated out ---------------
stub4="$tmp/stub4"; make_stub "$stub4"; home4="$tmp/home4"
STUB_MODE=ok STUB_VERSION=0.9.0 \
  run_case "$home4" env PATH="$stub4/bin:/usr/bin:/bin" \
  bash "$repo_root/install-herdr-plugins.sh"
log4="$(cat "$home4/calls.log")"
echo "$log4" | grep -q "PannenetsF/herdr-radar" || fail "radar allowed on 0.9.0"
echo "$log4" | grep -q "PannenetsF/herdr-projects" && fail "projects needs >= 0.9.5" || true
echo "$log4" | grep -q "PannenetsF/ovis" || fail "Ovis allowed on 0.9.0 (min_herdr_version)"
# No HERDR_PUSH_RELAY_URL in this run (Linux wrapper style): push never installs.
echo "$log4" | grep -q "dcolinmorgan/herdr-push" && fail "push must be skipped without a relay URL" || true
[ ! -e "$home4/.config/herdr/plugins/config/herdr.push/.env" ] \
  || fail "no push .env may be seeded without a relay URL"

# --- Case 5: existing live file is backed up before overwrite ----------------
stub5="$tmp/stub5"; make_stub "$stub5"; home5="$tmp/home5"
mkdir -p "$home5/.config/herdr"
echo 'user-edited = true' >"$home5/.config/herdr/config.toml"
# Do NOT use run_case here: it wipes the home dir, deleting the pre-existing
# live file this case is checking.
(
  export HOME="$home5"
  export STUB_LOG="$home5/calls.log"
  export HERDR_TEMPLATE="$template"
  export HERDR_CONFIG_DIR="$home5/.config/herdr"
  export HERDR_PROJECTS_BIN="$home5/nonexistent-herdr-projects"
  export HERDR_ROADBOARD_SRC="$home5/no-roadboard"
  export STUB_MODE=ok STUB_VERSION=0.9.5
  env PATH="$stub5/bin:/usr/bin:/bin" bash "$repo_root/install-herdr-plugins.sh"
)
ls "$home5/.config/herdr"/config.toml.bak-* >/dev/null 2>&1 \
  || fail "pre-existing config.toml should be backed up"

# --- Case 6: an existing herdr-push .env is never overwritten ---------------
stub6="$tmp/stub6"; make_stub "$stub6"; home6="$tmp/home6"
push_env6="$home6/.config/herdr/plugins/config/herdr.push"
mkdir -p "$push_env6"
echo 'HERDR_RELAY=https://tunnel.example.invalid' >"$push_env6/.env"
(
  export HOME="$home6"
  export STUB_LOG="$home6/calls.log"
  export HERDR_TEMPLATE="$template"
  export HERDR_CONFIG_DIR="$home6/.config/herdr"
  export HERDR_PROJECTS_BIN="$home6/nonexistent-herdr-projects"
  export HERDR_ROADBOARD_SRC="$home6/no-roadboard"
  export HERDR_PUSH_RELAY_URL="http://127.0.0.1:8375"
  export STUB_MODE=ok STUB_VERSION=0.9.5
  env PATH="$stub6/bin:/usr/bin:/bin" bash "$repo_root/install-herdr-plugins.sh"
)
grep -Fxq "HERDR_RELAY=https://tunnel.example.invalid" "$push_env6/.env" \
  || fail "user-edited herdr-push .env must be preserved, got: $(cat "$push_env6/.env")"
grep -Fq "127.0.0.1" "$push_env6/.env" \
  && fail "activation must not append the default relay URL to a seeded .env" || true

# --- Case 7: upstream 1.2.x registered -> uninstall it and kill orphans ------
# The one-time rolloff window: plugin id herdr-projects is occupied by the
# incompatible eliasstravik 1.2.x task-board plugin, and its four helper
# daemons (keeper / keeper-work / voice helper / serve) linger after
# uninstall. Activation must uninstall first, signal exactly those argv
# patterns (stubbed pkill here), and only then install the 0.2 fork.
stub7="$tmp/stub7"; make_stub "$stub7"; home7="$tmp/home7"
STUB_MODE=ok STUB_VERSION=0.9.5 \
  STUB_PROJECTS_PIN="eliasstravik/herdr-projects@v1.2.13" \
  run_case "$home7" env PATH="$stub7/bin:/usr/bin:/bin" \
  bash "$repo_root/install-herdr-plugins.sh"
log7="$(cat "$home7/calls.log")"
uninst=$(echo "$log7" | grep -n "plugin uninstall herdr-projects" | head -1 | cut -d: -f1)
kill_line=$(echo "$log7" | grep -n "pkill" | head -1 | cut -d: -f1)
proj_inst7=$(echo "$log7" | grep -n "plugin install -y --ref v0.2.34-pf.17" | head -1 | cut -d: -f1)
[ -n "$uninst" ] || fail "upstream 1.2 plugin must be uninstalled before the fork installs"
[ -n "$kill_line" ] || fail "orphan 1.2 daemons must be signalled after uninstall"
[ -n "$proj_inst7" ] || fail "0.2 fork must be installed in the same activation"
[ "$uninst" -lt "$kill_line" ] && [ "$kill_line" -lt "$proj_inst7" ] \
  || fail "order must be: uninstall ($uninst) -> pkill ($kill_line) -> fork install ($proj_inst7)"
# The kill must target the four helper roles by argv suffix, never the 0.2
# ticker (`herdr-projects --root … ticker run`, no -<os>-<arch> suffix).
# Note: the stub log encodes argv with printf %q, which backslash-escapes the
# spaces inside "voice helper".
pkill_log="$(echo "$log7" | grep 'pkill' | head -1)"
echo "$pkill_log" | grep -q -- '-f' || fail "orphan kill must use pkill -f (argv match)"
for role in keeper keeper-work voice serve; do
  echo "$pkill_log" | grep -q "$role" || fail "pkill pattern must cover role: $role"
done
echo "$pkill_log" | grep -q 'a-z0-9' || fail "pkill pattern must pin the herdr-projects-<os>-<arch> argv"
echo "$pkill_log" | grep -q 'ticker' \
  && fail "pkill pattern must never match the 0.2 ticker run" || true

# --- Case 8: 0.2 fork already pinned -> no uninstall, no pkill, no reinstall -
stub8="$tmp/stub8"; make_stub "$stub8"; home8="$tmp/home8"
STUB_MODE=ok STUB_VERSION=0.9.5 \
  STUB_PROJECTS_PIN="PannenetsF/herdr-projects@v0.2.34-pf.17" \
  run_case "$home8" env PATH="$stub8/bin:/usr/bin:/bin" \
  bash "$repo_root/install-herdr-plugins.sh"
log8="$(cat "$home8/calls.log")"
echo "$log8" | grep -q "plugin uninstall" \
  && fail "must not uninstall when the pinned fork is already registered" || true
echo "$log8" | grep -q "pkill" \
  && fail "must not signal daemons when the pinned fork is already registered" || true
echo "$log8" | grep -q "plugin install -y --ref v0.2.34-pf.17" \
  && fail "fork must not be reinstalled when already at the pinned ref" || true
echo "$log8" | grep -q "action invoke configure --plugin herdr-projects" \
  || fail "configure must still run (idempotent repair) when the fork is present"

# --- Case 8b: previous fork pin -> upgrade only, without upstream rolloff ---
stub8b="$tmp/stub8b"; make_stub "$stub8b"; home8b="$tmp/home8b"
STUB_MODE=ok STUB_VERSION=0.9.5 \
  STUB_PROJECTS_PIN="PannenetsF/herdr-projects@v0.2.34-pf.16" \
  run_case "$home8b" env PATH="$stub8b/bin:/usr/bin:/bin" \
  bash "$repo_root/install-herdr-plugins.sh"
log8b="$(cat "$home8b/calls.log")"
[ "$(echo "$log8b" | grep -c 'plugin install -y --ref v0.2.34-pf.17 PannenetsF/herdr-projects')" -eq 1 ] \
  || fail "previous fork pin must upgrade to pf.17 exactly once"
echo "$log8b" | grep -q "plugin uninstall" \
  && fail "fork upgrade must not uninstall the current plugin" || true
echo "$log8b" | grep -q "pkill" \
  && fail "fork upgrade must not signal daemons" || true
echo "$log8b" | grep -q "action invoke configure --plugin herdr-projects" \
  || fail "fork upgrade must retain the configure fallback"

# --- Case 9: agent integrations self-gate and are skipped when not requested -
# 9a: the installer exits 1 when an agent is not installed (real "install
# codex first" behavior); a missing agent must not abort the activation.
stub9="$tmp/stub9"; make_stub "$stub9"; home9="$tmp/home9"
STUB_MODE=ok STUB_VERSION=0.9.5 STUB_INTEGRATION_FAIL=1 \
  run_case "$home9" env PATH="$stub9/bin:/usr/bin:/bin" \
  bash "$repo_root/install-herdr-plugins.sh"
log9="$(cat "$home9/calls.log")"
echo "$log9" | grep -q "integration install claude" || fail "integration still attempted"
echo "$log9" | grep -q "furkankly/zoetrope/herdr-plugin" \
  || fail "activation must continue after an integration self-gate"

# 9b: no HERDR_AGENT_INTEGRATIONS (e.g. a wrapper that opts out) -> no
# integration calls at all.
home9b="$tmp/home9b"; mkdir -p "$home9b"
(
  export HOME="$home9b"
  export STUB_LOG="$home9b/calls.log"
  export HERDR_TEMPLATE="$template"
  export HERDR_CONFIG_DIR="$home9b/.config/herdr"
  export HERDR_PROJECTS_BIN="$home9b/nonexistent-herdr-projects"
  export HERDR_ROADBOARD_SRC="$home9b/no-roadboard"
  export STUB_MODE=ok STUB_VERSION=0.9.5
  env PATH="$stub9/bin:/usr/bin:/bin" bash "$repo_root/install-herdr-plugins.sh"
)
grep -q "integration install" "$home9b/calls.log" \
  && fail "no integration may be ensured without HERDR_AGENT_INTEGRATIONS" || true

# --- Cases 10-17: herdr-projects command relink before configure -------------
# The plugin relinks ~/.local/bin/herdr-projects only at startup / doctor
# --fix, so after a pf.N -> pf.N+1 reinstall activation must point the link at
# the checkout `herdr plugin list --json` names BEFORE running configure, and
# configure has to execute that exact binary rather than whatever the old link
# named. Fake builds log their own path on every invocation so the binary that
# ran configure is observable.
make_projects_build() {
  local home="$1" rel="$2" marker="$3"
  local dir="$home/.config/herdr/$rel/target/release"
  mkdir -p "$dir"
  cat >"$dir/herdr-projects" <<SH
#!/usr/bin/env bash
printf '%s %s\n' '$marker' "\$*" >>"\$HOME/hp-binary.log"
exit 0
SH
  chmod +x "$dir/herdr-projects"
  printf '%s\n' "$dir/herdr-projects"
}

run_relink_case() {
  local home="$1"; shift
  mkdir -p "$home"
  (
    export HOME="$home"
    export STUB_LOG="$home/calls.log"
    export HERDR_TEMPLATE="$template"
    export HERDR_CONFIG_DIR="$home/.config/herdr"
    export HERDR_PROJECTS_BIN="$home/.local/bin/herdr-projects"
    export HERDR_ROADBOARD_SRC="$home/no-roadboard"
    export HERDR_AGENT_INTEGRATIONS="claude codex"
    export STUB_MODE=ok STUB_VERSION=0.9.5
    "$@" 2>"$home/stderr.log"
  )
}

# Case 10: upgrade pf.N -> pf.N+1. The old link names the previous generation
# (still present on disk, as in the real pf.13 -> pf.14 incident); the JSON
# names the new checkout. The link must be swapped and configure must run on
# the NEW binary, never the old one and never via the action API fallback.
stub10="$tmp/stub10"; make_stub "$stub10"; home10="$tmp/home10"
old10="$(make_projects_build "$home10" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/11111-0/checkout" OLD)"
new10="$(make_projects_build "$home10" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/22222-0/checkout" NEW)"
mkdir -p "$home10/.local/bin"
ln -s "$old10" "$home10/.local/bin/herdr-projects"
run_relink_case "$home10" env PATH="$stub10/bin:/usr/bin:/bin" \
  STUB_PROJECTS_ROOT="$home10/.config/herdr/plugins/github-installations/herdr-projects-b1278ffb803c/22222-0/checkout" \
  bash "$repo_root/install-herdr-plugins.sh"
[ -L "$home10/.local/bin/herdr-projects" ] || fail "10: link must be a symlink"
[ "$(readlink "$home10/.local/bin/herdr-projects")" = "$new10" ] \
  || fail "10: link should target the new checkout, got $(readlink "$home10/.local/bin/herdr-projects")"
grep -q '^NEW configure$' "$home10/hp-binary.log" \
  || fail "10: configure must run on the new binary; log: $(cat "$home10/hp-binary.log" 2>/dev/null)"
grep -q '^OLD ' "$home10/hp-binary.log" \
  && fail "10: the old generation binary must never be invoked" || true
grep -q "action invoke configure --plugin herdr-projects" "$home10/calls.log" \
  && fail "10: action API fallback must not be used with a locatable new binary" || true
grep -q "relinking" "$home10/stderr.log" \
  || fail "10: a relink diagnostic must be emitted on upgrade"

# Case 11: idempotent when the link already names the active checkout — the
# link is untouched and configure still runs on that binary.
stub11="$tmp/stub11"; make_stub "$stub11"; home11="$tmp/home11"
bin11="$(make_projects_build "$home11" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/11595-0/checkout" CUR)"
mkdir -p "$home11/.local/bin"
ln -s "$bin11" "$home11/.local/bin/herdr-projects"
run_relink_case "$home11" env PATH="$stub11/bin:/usr/bin:/bin" \
  STUB_PROJECTS_ROOT="$home11/.config/herdr/plugins/github-installations/herdr-projects-b1278ffb803c/11595-0/checkout" \
  bash "$repo_root/install-herdr-plugins.sh"
[ "$(readlink "$home11/.local/bin/herdr-projects")" = "$bin11" ] \
  || fail "11: current link must be left untouched"
grep -q '^CUR configure$' "$home11/hp-binary.log" \
  || fail "11: configure must run on the current binary"
grep -q "relinking" "$home11/stderr.log" \
  && fail "11: no relink diagnostic expected when already current" || true

# Case 12: the active checkout has no built binary (build failed). Nothing may
# be linked or replaced, and configure goes through the action API, which
# dispatches server-side to whatever the server actually has enabled.
stub12="$tmp/stub12"; make_stub "$stub12"; home12="$tmp/home12"
root12="$home12/.config/herdr/plugins/github-installations/herdr-projects-b1278ffb803c/33333-0/checkout"
mkdir -p "$root12"
old12="$(make_projects_build "$home12" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/44444-0/checkout" OLD12)"
mkdir -p "$home12/.local/bin"
ln -s "$old12" "$home12/.local/bin/herdr-projects"
run_relink_case "$home12" env PATH="$stub12/bin:/usr/bin:/bin" \
  STUB_PROJECTS_ROOT="$root12" \
  bash "$repo_root/install-herdr-plugins.sh"
[ "$(readlink "$home12/.local/bin/herdr-projects")" = "$old12" ] \
  || fail "12: existing link must be preserved when the active binary is missing"
[ ! -e "$home12/hp-binary.log" ] || fail "12: no plugin binary may be invoked"
grep -q "active plugin binary not found" "$home12/stderr.log" \
  || fail "12: missing-binary diagnostic expected"
grep -q "action invoke configure --plugin herdr-projects" "$home12/calls.log" \
  || fail "12: configure must fall back to the action API"

# Case 13: a regular file at the link path is never overwritten; configure
# still runs on the located active binary via its absolute path.
stub13="$tmp/stub13"; make_stub "$stub13"; home13="$tmp/home13"
make_projects_build "$home13" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/55555-0/checkout" F13 >/dev/null
mkdir -p "$home13/.local/bin"
printf 'hand-managed\n' >"$home13/.local/bin/herdr-projects"
run_relink_case "$home13" env PATH="$stub13/bin:/usr/bin:/bin" \
  STUB_PROJECTS_ROOT="$home13/.config/herdr/plugins/github-installations/herdr-projects-b1278ffb803c/55555-0/checkout" \
  bash "$repo_root/install-herdr-plugins.sh"
[ -f "$home13/.local/bin/herdr-projects" ] && [ ! -L "$home13/.local/bin/herdr-projects" ] \
  || fail "13: regular file must not be replaced by a symlink"
grep -Fxq "hand-managed" "$home13/.local/bin/herdr-projects" \
  || fail "13: regular file contents must be preserved"
grep -q '^F13 configure$' "$home13/hp-binary.log" \
  || fail "13: configure must run on the active binary despite the file"
grep -q "action invoke configure --plugin herdr-projects" "$home13/calls.log" \
  && fail "13: action API fallback unnecessary when the binary is locatable" || true

# Case 14: a working symlink to a path OUTSIDE Herdr's plugin tree (the user's
# own checkout) is a deliberate override and must be left alone; configure
# still uses the active install's binary directly.
stub14="$tmp/stub14"; make_stub "$stub14"; home14="$tmp/home14"
make_projects_build "$home14" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/66666-0/checkout" F14 >/dev/null
own14="$home14/dev/herdr-projects/target/release/herdr-projects"
mkdir -p "$(dirname "$own14")"
printf '#!/usr/bin/env bash\nexit 0\n' >"$own14"; chmod +x "$own14"
mkdir -p "$home14/.local/bin"
ln -s "$own14" "$home14/.local/bin/herdr-projects"
run_relink_case "$home14" env PATH="$stub14/bin:/usr/bin:/bin" \
  STUB_PROJECTS_ROOT="$home14/.config/herdr/plugins/github-installations/herdr-projects-b1278ffb803c/66666-0/checkout" \
  bash "$repo_root/install-herdr-plugins.sh"
[ "$(readlink "$home14/.local/bin/herdr-projects")" = "$own14" ] \
  || fail "14: foreign link must be preserved"
grep -q '^F14 configure$' "$home14/hp-binary.log" \
  || fail "14: configure must run on the active install's binary"

# Case 15: JSON unavailable (older herdr) — the filesystem scan must resolve
# the active build from both install layouts. 15a: the existing link names one
# of several builds, so that one wins regardless of mtime. 15b: no link, the
# newest build wins. 15c: the legacy plugins/github layout is supported.
stub15="$tmp/stub15"; make_stub "$stub15"; home15="$tmp/home15a"
a15="$(make_projects_build "$home15" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/77777-0/checkout" A15)"
b15="$(make_projects_build "$home15" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/88888-0/checkout" B15)"
# A is made first; force B's mtime newer so the test does not depend on the
# sub-second creation order, then prove the existing-link preference beats it.
touch -t 202001010000 "$a15"
touch -t 202101010000 "$b15"
mkdir -p "$home15/.local/bin"
ln -s "$a15" "$home15/.local/bin/herdr-projects"
run_relink_case "$home15" env PATH="$stub15/bin:/usr/bin:/bin" STUB_NO_JSON=1 \
  bash "$repo_root/install-herdr-plugins.sh"
[ "$(readlink "$home15/.local/bin/herdr-projects")" = "$a15" ] \
  || fail "15a: existing link's target must be preferred over newer builds"
grep -q '^A15 configure$' "$home15/hp-binary.log" \
  || fail "15a: configure must run on the link-named binary"

home15b="$tmp/home15b"
a15b="$(make_projects_build "$home15b" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/77777-0/checkout" A15B)"
b15b="$(make_projects_build "$home15b" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/88888-0/checkout" B15B)"
touch -t 202001010000 "$a15b"
touch -t 202101010000 "$b15b"
run_relink_case "$home15b" env PATH="$stub15/bin:/usr/bin:/bin" STUB_NO_JSON=1 \
  bash "$repo_root/install-herdr-plugins.sh"
[ "$(readlink "$home15b/.local/bin/herdr-projects")" = "$b15b" ] \
  || fail "15b: without a link, the newest build must be chosen"
grep -q '^B15B configure$' "$home15b/hp-binary.log" \
  || fail "15b: configure must run on the newest binary"

home15c="$tmp/home15c"
legacy15="$(make_projects_build "$home15c" \
  "plugins/github/herdr-projects-b1278ffb803c" LEGACY15)"
run_relink_case "$home15c" env PATH="$stub15/bin:/usr/bin:/bin" STUB_NO_JSON=1 \
  bash "$repo_root/install-herdr-plugins.sh"
[ "$(readlink "$home15c/.local/bin/herdr-projects")" = "$legacy15" ] \
  || fail "15c: legacy plugins/github layout must be discovered"
grep -q '^LEGACY15 configure$' "$home15c/hp-binary.log" \
  || fail "15c: configure must run on the legacy-layout binary"

# Case 16: a JSON entry owned by eliasstravik (the rolled-off 1.2.x plugin)
# must never be linked as the fork's command; with no fork build on disk the
# activation keeps its hands off and uses the action API.
stub16="$tmp/stub16"; make_stub "$stub16"; home16="$tmp/home16"
bad16="$home16/.config/herdr/plugins/github-installations/herdr-projects-000000000000/99999-0/checkout"
make_projects_build "$home16" \
  "plugins/github-installations/herdr-projects-000000000000/99999-0/checkout" BAD16 >/dev/null
# Rename it onto the 1.2 slug so the fork-pattern globs cannot match it.
mv "$home16/.config/herdr/plugins/github-installations/herdr-projects-000000000000" \
  "$home16/.config/herdr/plugins/github-installations/evil-1-2"
run_relink_case "$home16" env PATH="$stub16/bin:/usr/bin:/bin" \
  STUB_PROJECTS_ROOT="$bad16" STUB_PROJECTS_OWNER="eliasstravik" \
  bash "$repo_root/install-herdr-plugins.sh"
[ ! -e "$home16/.local/bin/herdr-projects" ] \
  || fail "16: no link may be created for the upstream 1.2.x plugin"
[ ! -e "$home16/hp-binary.log" ] || fail "16: the 1.2.x binary must not be invoked"
grep -q "action invoke configure --plugin herdr-projects" "$home16/calls.log" \
  || fail "16: configure must fall back to the action API"

# Case 17: a dangling link (a removed previous generation) is replaced even
# though its literal target string sits outside the current plugins path.
stub17="$tmp/stub17"; make_stub "$stub17"; home17="$tmp/home17"
bin17="$(make_projects_build "$home17" \
  "plugins/github-installations/herdr-projects-b1278ffb803c/12121-0/checkout" F17)"
mkdir -p "$home17/.local/bin"
ln -s "$home17/gone-generation/target/release/herdr-projects" \
  "$home17/.local/bin/herdr-projects"
run_relink_case "$home17" env PATH="$stub17/bin:/usr/bin:/bin" \
  STUB_PROJECTS_ROOT="$home17/.config/herdr/plugins/github-installations/herdr-projects-b1278ffb803c/12121-0/checkout" \
  bash "$repo_root/install-herdr-plugins.sh"
[ "$(readlink "$home17/.local/bin/herdr-projects")" = "$bin17" ] \
  || fail "17: dangling link must be replaced by the active binary"
grep -q '^F17 configure$' "$home17/hp-binary.log" \
  || fail "17: configure must run on the active binary"

# Case 18: bun only in the Nix profile -> ~/.local/bin/bun shim is created.
# This is the ec2-herdr-tunnel failure mode: herdr is itself the Nix binary, so
# a live-handoff or headless boot leaves the server with a bare PATH that
# cannot see the profile bun, and the Ovis plugin's with-bun.sh exits 127. The
# activation must leave a shim in ~/.local/bin (which the plugin's bun-path.sh
# probes) pointing at the profile bun. run_case wipes HOME, so the profile bun
# is seeded inside the case's own subshell before invoking the script.
stub18="$tmp/stub18"; make_stub "$stub18"; home18="$tmp/home18"
STUB_MODE=ok STUB_VERSION=0.9.5 run_case "$home18" env \
  PATH="$stub18/bin:/usr/bin:/bin" bash -c '
    mkdir -p "$HOME/.nix-profile/bin"
    printf "#!/bin/sh\necho bun-profile\n" >"$HOME/.nix-profile/bin/bun"
    chmod +x "$HOME/.nix-profile/bin/bun"
    bash "$1/install-herdr-plugins.sh"
  ' _ "$repo_root"
[ -L "$home18/.local/bin/bun" ] || fail "18: bun shim must be a symlink"
[ "$(readlink "$home18/.local/bin/bun")" = "$home18/.nix-profile/bin/bun" ] \
  || fail "18: bun shim must point at the Nix profile bun"
# The shim itself must be executable through the plugin's probe path.
[ "$("$home18/.local/bin/bun")" = "bun-profile" ] \
  || fail "18: shim must execute the profile bun"

# Case 18b: an existing ~/.local/bin/bun entry (user-installed binary or a
# deliberate symlink) is never replaced, even when the profile bun exists.
home18b="$tmp/home18b"
STUB_MODE=ok STUB_VERSION=0.9.5 run_case "$home18b" env \
  PATH="$stub18/bin:/usr/bin:/bin" bash -c '
    mkdir -p "$HOME/.nix-profile/bin" "$HOME/.local/bin"
    printf "#!/bin/sh\necho bun-profile\n" >"$HOME/.nix-profile/bin/bun"
    chmod +x "$HOME/.nix-profile/bin/bun"
    printf "#!/bin/sh\necho bun-user\n" >"$HOME/.local/bin/bun"
    chmod +x "$HOME/.local/bin/bun"
    bash "$1/install-herdr-plugins.sh"
  ' _ "$repo_root"
[ ! -L "$home18b/.local/bin/bun" ] || fail "18b: user bun must not become a symlink"
[ "$("$home18b/.local/bin/bun")" = "bun-user" ] \
  || fail "18b: existing user bun must be left untouched"

# Case 18c: no profile bun at all -> no shim is created (fresh machines where
# bun was never in the host package set must not gain a dangling link).
home18c="$tmp/home18c"
STUB_MODE=ok STUB_VERSION=0.9.5 run_case "$home18c" env \
  PATH="$stub18/bin:/usr/bin:/bin" \
  bash "$repo_root/install-herdr-plugins.sh"
[ ! -e "$home18c/.local/bin/bun" ] && [ ! -L "$home18c/.local/bin/bun" ] \
  || fail "18c: no shim without a profile bun"

# Case 18d: PATH already resolves to the Nix profile's own bun (the wrappers
# prepend it) -> the shim is STILL created, because that is precisely the
# fragile setup where a bare-PATH server cannot see the profile bun. A PATH
# hit on the profile bun must not suppress the shim.
home18d="$tmp/home18d"
STUB_MODE=ok STUB_VERSION=0.9.5 run_case "$home18d" env bash -c '
  mkdir -p "$HOME/.nix-profile/bin"
  printf "#!/bin/sh\necho bun-profile\n" >"$HOME/.nix-profile/bin/bun"
  chmod +x "$HOME/.nix-profile/bin/bun"
  export PATH="$1/bin:$HOME/.nix-profile/bin:/usr/bin:/bin"
  bash "$2/install-herdr-plugins.sh"
' _ "$stub18" "$repo_root"
[ -L "$home18d/.local/bin/bun" ] || fail "18d: profile-PATH bun must still get a shim"
[ "$(readlink "$home18d/.local/bin/bun")" = "$home18d/.nix-profile/bin/bun" ] \
  || fail "18d: shim must point at the Nix profile bun"

# Case 18e: a user-managed bun on PATH outside the Nix profile wins and no
# shim is written even when the profile bun exists.
home18e="$tmp/home18e"
STUB_MODE=ok STUB_VERSION=0.9.5 run_case "$home18e" env bash -c '
  mkdir -p "$HOME/.nix-profile/bin" "$HOME/.bun/bin"
  printf "#!/bin/sh\necho bun-profile\n" >"$HOME/.nix-profile/bin/bun"
  chmod +x "$HOME/.nix-profile/bin/bun"
  printf "#!/bin/sh\necho bun-user\n" >"$HOME/.bun/bin/bun"
  chmod +x "$HOME/.bun/bin/bun"
  export PATH="$1/bin:$HOME/.bun/bin:/usr/bin:/bin"
  bash "$2/install-herdr-plugins.sh"
' _ "$stub18" "$repo_root"
[ ! -e "$home18e/.local/bin/bun" ] && [ ! -L "$home18e/.local/bin/bun" ] \
  || fail "18e: user ~/.bun on PATH must suppress the shim"

echo "all herdr plugin activation cases passed"