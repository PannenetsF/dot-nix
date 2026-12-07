#! /usr/bin/env bash
# Shared herdr post-activation logic for BOTH nix-darwin (macOS) and Home
# Manager (Linux). Installs the writable config.toml template and the pinned
# plugin set, then repairs plugin-owned config blocks and reloads the server.
#
# This script must run AS THE TARGET USER. The macOS caller performs the
# privilege crossing once (into the user's GUI session) and invokes this whole
# script there; the Linux Home Manager activation is already user-scoped.
# Everything Mac-specific (the crossing itself, brew prefix, staff group)
# therefore stays in the nix modules, never in here.
#
# Environment:
#   HERDR_TEMPLATE       Required. Nix-store path of the config.toml template.
#   HERDR_CLI            herdr binary. Defaults to PATH lookup, then common
#                        install locations. Plugin work is skipped when absent.
#   HERDR_CONFIG_DIR     Default: $HOME/.config/herdr.
#   HERDR_PROJECTS_BIN   Default: $HOME/.local/bin/herdr-projects.
#   HERDR_ROADBOARD_SRC  Default: $HOME/Documents/workspace/roadboard.
#   HERDR_AGENT_INTEGRATIONS
#                        Space-separated list of built-in agent integrations
#                        (e.g. "claude codex") ensured on every activation via
#                        `herdr integration install <name>`. The installer is a
#                        purely local, idempotent file write and self-gates with
#                        rc=1 when the agent's own config directory does not
#                        exist, so wrappers pass the full desired list without
#                        probing what is installed. Unset: nothing is ensured.
#   HERDR_PUSH_RELAY_URL When set (http(s) URL of a herdr-remote relay), the
#                        dcolinmorgan/herdr-push plugin is pinned-installed and
#                        its .env seeded once with HERDR_RELAY=<url>. Unset on
#                        Linux: the relay is a macOS-only launchd service.
#
# Always runs as the target user (the nix-darwin caller crosses privileges into
# the user's GUI session once before invoking it), so created files are
# user-owned without any ownership fixup.
set -euo pipefail

: "${HERDR_TEMPLATE:?install-herdr-plugins.sh needs HERDR_TEMPLATE}"

config_dir="${HERDR_CONFIG_DIR:-$HOME/.config/herdr}"
hp_bin="${HERDR_PROJECTS_BIN:-$HOME/.local/bin/herdr-projects}"
roadboard_src="${HERDR_ROADBOARD_SRC:-$HOME/Documents/workspace/roadboard}"

if [ -n "${HERDR_CLI:-}" ] && [ -x "$HERDR_CLI" ]; then
  herdr_cli="$HERDR_CLI"
else
  # Official Linux installs land outside the Nix profile (kept independent on
  # purpose), so probe PATH plus the usual install locations.
  herdr_cli=""
  for candidate in herdr "$HOME/.local/bin/herdr" /usr/local/bin/herdr; do
    if command -v "$candidate" >/dev/null 2>&1; then
      herdr_cli="$(command -v "$candidate")"
      break
    fi
  done
fi

# Resolve a path the way `readlink -f` would (macOS /bin/readlink has no -f),
# without touching the filesystem target itself.
hp_realpath() {
  python3 -c 'import os,sys; sys.stdout.write(os.path.realpath(sys.argv[1]))' "$1"
}

# Point $hp_bin at the binary of the ACTIVE herdr-projects install (the one
# `herdr plugin list` names), then print that binary's absolute path. This has
# to run between `plugin install` and `configure`: the plugin relinks its
# ~/.local/bin command only at server startup and on `doctor --fix`, so after a
# pf.N -> pf.N+1 reinstall into a fresh checkout the old link still names the
# previous generation and configure would silently run the old binary.
#
# Discovery order:
#   1. `herdr plugin list --json` plugin_root / source.managed_path — the
#      server's own answer, correct for both github-installations/<id>/<n>-0
#      and the legacy plugins/github/<id> layouts.
#   2. A filesystem scan of both layouts when JSON is unavailable (older
#      herdr): trust the existing link's target when it is one of the
#      candidates, else the newest build.
# Link safety mirrors the plugin's own command_link.rs: only a missing entry or
# a link into Herdr's plugin tree is (re)written, atomically via a temp link +
# rename. A regular file or a link to anywhere outside the plugin tree is left
# untouched; the active binary is still printed so configure can run it
# directly. Prints nothing and returns 1 when no trustworthy binary exists.
refresh_projects_command() {
  local link="$hp_bin"
  local plugins_root="$config_dir/plugins"
  local root="" binary="" bin_abs="" current="" tmp="" in_plugin_tree
  local -a candidates=()
  local cand resolved

  root="$("$herdr_cli" plugin list --json 2>/dev/null | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
plugins = []
if isinstance(data, dict):
    result = data.get("result")
    if isinstance(result, dict) and isinstance(result.get("plugins"), list):
        plugins = result["plugins"]
    elif isinstance(data.get("plugins"), list):
        plugins = data["plugins"]
for plugin in plugins:
    if not isinstance(plugin, dict) or plugin.get("plugin_id") != "herdr-projects":
        continue
    source = plugin.get("source") or {}
    # Only the pinned PannenetsF 0.2 fork is supported; the rolled-off
    # eliasstravik 1.2.x plugin shares the id and must never be linked here.
    if source.get("owner") != "PannenetsF" or source.get("repo") != "herdr-projects":
        continue
    root = plugin.get("plugin_root") or source.get("managed_path")
    if root:
        print(root)
        break
' 2>/dev/null || true)"

  if [ -n "$root" ]; then
    binary="$root/target/release/herdr-projects"
  elif [ -d "$plugins_root" ]; then
    # JSON unavailable: scan every known install layout. The unexpanded
    # globs fail the -x test, so no nullglob is needed.
    for cand in \
      "$plugins_root"/github-installations/herdr-projects-*/*/checkout/target/release/herdr-projects \
      "$plugins_root"/github/herdr-projects-*/target/release/herdr-projects; do
      [ -x "$cand" ] && candidates+=("$cand")
    done
    case "${#candidates[@]}" in
      0) binary="" ;;
      1) binary="${candidates[0]}" ;;
      *)
        # Prefer the build the existing link already names; the server's
        # startup relink keeps that current whenever it has run.
        if [ -L "$link" ]; then
          resolved="$(hp_realpath "$link")"
          for cand in "${candidates[@]}"; do
            if [ "$resolved" = "$(hp_realpath "$cand")" ]; then
              binary="$cand"
              break
            fi
          done
        fi
        if [ -z "$binary" ]; then
          # Last resort: the freshest build (reinstalls get fresh numbered
          # dirs). NUL-delimited so spaces in $HOME survive.
          binary="$(printf '%s\0' "${candidates[@]}" | python3 -c '
import os, sys
paths = [p for p in sys.stdin.buffer.read().decode().split("\0") if p]
if paths:
    print(max(paths, key=lambda p: os.path.getmtime(p)))')"
          echo >&2 "herdr-projects: plugin list JSON unavailable; chose newest build $binary"
        fi
        ;;
    esac
  fi

  if [ -z "$binary" ] || [ ! -x "$binary" ]; then
    echo >&2 "herdr-projects: active plugin binary not found; leaving $link alone"
    return 1
  fi
  bin_abs="$(hp_realpath "$binary")"

  if [ -L "$link" ]; then
    current="$(hp_realpath "$link")"
    if [ "$current" = "$bin_abs" ]; then
      printf '%s\n' "$binary"
      return 0
    fi
    plugins_abs="$(hp_realpath "$plugins_root")"
    if [ ! -e "$link" ]; then
      # Dangling link: safe to replace no matter where it pointed (same rule
      # the plugin's own command_link.rs uses for State::Stale).
      echo >&2 "herdr-projects: replacing dangling link $link -> $(readlink "$link")"
    else
      in_plugin_tree=0
      case "$current/" in
        "$plugins_abs"/*) in_plugin_tree=1 ;;
      esac
      if [ "$in_plugin_tree" = 1 ]; then
        # A working link into Herdr's plugin tree naming another generation:
        # plugin-owned, safe to move onto the active build.
        echo >&2 "herdr-projects: relinking $link (was $current) -> $binary"
      else
        # A link to the user's own checkout/elsewhere is a deliberate
        # override: never rewrite it, but still configure the active build.
        echo >&2 "herdr-projects: leaving foreign link $link -> $(readlink "$link") untouched"
        printf '%s\n' "$binary"
        return 0
      fi
    fi
  elif [ -e "$link" ]; then
    echo >&2 "herdr-projects: $link is a regular file, not a link; leaving it untouched"
    printf '%s\n' "$binary"
    return 0
  else
    echo >&2 "herdr-projects: linking $link -> $binary"
  fi

  # Atomic swap in the same directory: no moment without the command, and a
  # failed symlink never leaves a broken entry behind.
  if ! mkdir -p "$(dirname "$link")"; then
    echo >&2 "herdr-projects: cannot create $(dirname "$link")"
    return 1
  fi
  tmp="$(dirname "$link")/.herdr-projects.$$"
  if ! ln -s "$binary" "$tmp"; then
    rm -f "$tmp"
    echo >&2 "herdr-projects: could not create temp link $tmp"
    return 1
  fi
  if ! mv -f "$tmp" "$link"; then
    rm -f "$tmp"
    echo >&2 "herdr-projects: could not replace $link"
    return 1
  fi
  printf '%s\n' "$binary"
}

# herdr rewrites this file itself (settings UI, theme selection), so it is
# installed as a writable regular file like the AeroSpace config, not as a
# read-only Home Manager symlink into the Nix store. Activation overwrites the
# live file with this template every run; before that, local edits are backed
# up (config.toml.bak-<timestamp>, last 5 kept) and the diff printed.
echo >&2 "herdr config..."
install -d "$config_dir"
live="$config_dir/config.toml"
if [ -f "$live" ] && [ ! -L "$live" ]; then
  bak="$live.bak-$(date +%Y%m%d-%H%M%S)"
  cp -p "$live" "$bak"
  echo >&2 "herdr config.toml local changes being overwritten (backup: $bak):"
  # diff exits 1 when files differ; that is the expected case here.
  diff -u "$live" "$HERDR_TEMPLATE" >&2 || true
  # keep only the 5 newest backups
  # shellcheck disable=SC2012
  ls -t "$live".bak-* 2>/dev/null | tail -n +6 | while IFS= read -r old; do
    rm -f -- "$old"
  done
fi
# Drop any Home Manager-managed symlink from older generations first: `cp`
# (below) would otherwise dereference it into the read-only Nix store.
rm -f "$live"
cp "$HERDR_TEMPLATE" "$live"
chmod 0644 "$live"

# Convergence helper (single source of truth = the repo template; the plugin
# fence blocks are still written at runtime by `configure`). Used twice below:
# once right after the template lands, once after the configure calls. Default
# to the repo-relative path for manual runs; the Nix callers pass an explicit
# store path because $0 lives in the store without config/herdr/ beside it.
converge_script="${HERDR_CONVERGE_CONFIG:-$(dirname "$0")/config/herdr/converge-config.py}"

# Defensive: strip any bare [ui.sidebar.*] tables / unfenced tab_bar_right that
# a previously drifted live file (or a skipped template copy) left behind, so
# the radar fence can always be rebuilt by configure below. No-op on a clean,
# freshly-copied template.
if [ -f "$converge_script" ]; then
  python3 "$converge_script" sanitize "$live" >&2 || true
fi

# The template can land without a herdr binary (fresh container, server not
# installed yet): install plugins on a later activation once herdr exists.
if [ -z "$herdr_cli" ]; then
  echo >&2 "herdr CLI not found; wrote config template, skipping plugin install"
  exit 0
fi

# Built-in agent integrations: session-reporting hooks herdr merges into each
# agent's own config directory (~/.claude/hooks/herdr-agent-state.sh,
# ~/.codex/herdr-agent-state.sh + a SessionStart hook entry), so herdr can map
# a pane to the agent session running inside it (radar glyphs, zoetrope,
# transcript reads and portal all depend on that session id). Unlike the
# plugins below, `integration install` is a purely local, network-free file
# merge: it is idempotent (no-op while the bundled integration version is
# current, upgrades when outdated) and self-gates with rc=1 when the agent's
# config directory does not exist, so wrappers pass the full desired list on
# every platform without probing what is installed. It also never talks to
# the running server, hence it stays OUTSIDE the version gate below; running
# it on every activation repairs the hook when another tool rewrites the
# agent's settings file (same recovery rationale as projects' configure).
for integration in ${HERDR_AGENT_INTEGRATIONS:-}; do
  "$herdr_cli" integration install "$integration" >/dev/null 2>&1 || true
done

# herdr has no declarative plugin config, so install plugins here, pinned to
# refs. `plugin install` re-installs even when current, so guard on the
# installed ref.
if ! "$herdr_cli" plugin list 2>/dev/null | grep -q "furkankly.zoetrope.*@2d226f7"; then
  # Tolerated: a transient install failure must not skip the rest of the
  # plugin set (radar/projects have their own version gates below).
  # Source spec is OWNER/REPO[/SUBDIR]: the repo is furkankly/zoetrope and the
  # plugin manifest lives in its herdr-plugin/ subdirectory. The older dotted
  # shorthand "furkankly.zoetrope/herdr-plugin" resolved to the same repo in
  # early herdr builds but 404s on current servers (it parses as a repo named
  # herdr-plugin under owner furkankly.zoetrope).
  "$herdr_cli" plugin install -y \
    --ref 2d226f7eae7cf7b89fb7665300c419c21a6366b7 \
    furkankly/zoetrope/herdr-plugin || true
fi

# herdr-unread-jump: herdr hard-codes the in-app toast display time
# (8s needs-attention / 5s finished; there is no sticky/persistent option),
# so after a toast auto-dismisses this action focuses the next pane that
# still needs handling: blocked first, then done, wrapping within the group.
# Pure bash+jq (jq is in the host package set), min herdr 0.7.5 — like
# zoetrope it installs OUTSIDE the >= 0.9.0 server-version gate below.
# Upstream ships no tags, so pin the commit SHA.
if ! "$herdr_cli" plugin list 2>/dev/null | grep -q "to4iki.unread-jump.*@be4cd1f"; then
  "$herdr_cli" plugin install -y \
    --ref be4cd1fecf9bf0684a0fe0f2dd1c2316bf819389 \
    to4iki/herdr-unread-jump || true
fi

# Version gates: plugin install talks to the running server and fails hard
# against one too old to know the plugin's manifest features. herdr-radar
# needs >= 0.9.0, herdr-projects >= 0.9.5 (pf.5 caller identity queries
# `pane process-info`, which only 0.9.5 servers answer).
status_json="$("$herdr_cli" status --json 2>/dev/null || true)"
# One status call feeds both gates. Python exits 0 = >= 0.9.0, 1 = older,
# 2 = version unobtainable (server down / bad payload). Suffixes like
# "-rc1" / "+build" are stripped before comparing so a prerelease tag does not
# crash int() and masquerade as "older".
if printf '%s' "$status_json" | python3 -c '
import json, sys
try:
    v = json.load(sys.stdin)["server"]["version"]
    v = v.split("-", 1)[0].split("+", 1)[0]
    t = tuple(int(x) for x in v.split(".") if x != "")
    sys.exit(0 if t >= (0, 9, 0) else 1)
except Exception:
    sys.exit(2)
'; then
  server_version="$(printf '%s' "$status_json" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["server"]["version"])' 2>/dev/null || true)"

  # herdr-radar rewrites the sidebar Agents list with per-agent state glyphs
  # (working/blocked/done/idle tiers), grouping and activity ordering.
  # It is a Node plugin: its interpreter is nodejs_22 from host.nix (macOS
  # builds take node from the PATH the nix-darwin activation prepends). Its
  # install build hook and daemon manage three marker-fenced blocks (tab-bar
  # command, [ui.sidebar.*], [theme.custom]) plus the per-user icon font —
  # none of which are in the repo template. The template reinstall above WIPES
  # those blocks every run, so re-invoke configure afterwards to repair them.
  # Ordering caveat: Home Manager has already swapped kitty.conf to the new
  # generation by the time this runs, and config/kitty/kitty.conf ships the
  # plugin's exact font codepoint-map block — otherwise the build hook
  # hard-fails writing through the read-only Nix-store symlink (its setup.js
  # is not EACCES-safe).
  # Fork pin v1.4.9-pf.5: a Herdr live handoff can close an accepted IPC
  # request without answering it. Radar now treats that close as a bounded
  # transport failure instead of leaving the promise pending until every
  # in-flight slot is stuck; a five-minute frame watchdog also exits through
  # the ordinary launcher for automatic replacement. The dot-nix sidebar
  # policy stamps dn_session/dn_group tokens (coordinator/session vs thread)
  # and installs the agents view filter/sort on them. Remote endpoints whose radar lacks
  # the policy never get dn_session and disappear from the aggregated
  # agents view; the sort key now ends in fixed-width workspace/tab/pane
  # numbers so agents track the tab bar left-to-right (pane-id strings
  # misorder across base-32 width boundaries). pf.3 carried (1) the static
  # ws_key — per-pane group keys must not carry a recency component, or N
  # panes' independent async metadata writes skew the key between retries
  # and headers land mid-group; (2) herdr-projects coexistence — Herdr
  # holds ONE global agent view and this daemon re-asserts its own every
  # 15s, so while that plugin is enabled radar installs its exact spec
  # (hp_role guest/other hiding filter + hp_group/hp_rank order) and pins
  # one header per PROJECT (slug parsed from hp_group; each thread lives in
  # its own worktree workspace, so workspace/repo headers misplace them).
  # The projects probe is fail-sticky: a failed `plugin list` spawn keeps
  # the last answer, never flashes the unfiltered view in. projects
  # configure merges its entries into radar's marker-fenced blocks, so the
  # two must be called in this order: radar first, projects second.
  if ! "$herdr_cli" plugin list 2>/dev/null \
      | grep -q "hhdebb.herdr-radar.*PannenetsF/herdr-radar@v1.4.9-pf.5"; then
    # Never let one plugin's install failure abort the activation: the
    # configure/state-start and projects steps below are independently guarded
    # and harmless on a partial install.
    "$herdr_cli" plugin install -y --ref v1.4.9-pf.5 \
      PannenetsF/herdr-radar || true
  fi
  "$herdr_cli" plugin action invoke configure \
    --plugin hhdebb.herdr-radar >/dev/null 2>&1 || true
  # Startup hooks only fire when the herdr server starts; bring the state-
  # glyph daemon up immediately so the sidebar works without a herdr restart
  # after install.
  "$herdr_cli" plugin action invoke state-start \
    --plugin hhdebb.herdr-radar >/dev/null 2>&1 || true

  # herdr-projects: project + thread model with a persistent ticker daemon.
  # Requires server >= 0.9.5; plugin install talks to the running server and
  # fails hard against a stale one, so skip until the server is restarted.
  # Pinned to fork v0.2.34-pf.17 (PannenetsF/herdr-projects): registered
  # coordinator identity (`hpc-<slug>` family names), adoption of
  # hand-started sessions, context registration gate, session-sticky nudges
  # and the untracked-pane claim for a second harness in a tracked project
  # folder. pf.3 fixes a badge gap: a launch that gave up (failed status)
  # left the ticker scan before persisting a group, so the needs-you badge
  # (which reads last_group) lagged the live rows/portal by one and the
  # failure never rang — failed launches are now recorded waiting-on-you and
  # announce exactly once. pf.4 adds the sidebar audience contract: every
  # pane is stamped hp_role (coordinator/thread/guest/other) + hp_audience
  # (human/internal/stalled), the default agents view hides guest/other via a
  # not-in filter radar mirrors, a blocked thread upgrades to stalled after
  # HERDR_PROJECTS_STALL_UPGRADE_SECS, and the ticker no longer evicts a
  # project's layout part when one thread's pass errors (header flicker) or
  # rewrites no-project keys every tick (~!<pane_id> is stable now).
  # pf.5 closes the caller-identity hole: HERDR_ENV markers and the
  # env-supplied socket/binary are fully attacker-controlled, so identity is
  # proven from process-table ancestry/process-group facts cross-checked
  # against a genuine herdr binary (fixed absolute paths under the real home
  # and system prefixes, never PATH/HERDR_BIN_PATH) talking ONLY to sessions
  # in the real-home registry. Any process-fact-proven pane without an
  # accountable agent row fails closed (Unverified), so an agent cannot
  # `pane run` a stripped command to act as a person.
  # pf.6 fixes the sidebar hiding hand-started sessions inside a project:
  # an untracked pane under a project subfolder used to be classified
  # `guest` unconditionally (hidden by the default agents-view filter),
  # even when it was not a second harness — e.g. a session parked in a
  # resolved thread's folder. A new `session` role keeps such panes
  # visible: only an untracked pane sharing a thread folder with a LIVE
  # registered pane is a real second harness (`guest`); everything else
  # inside a project root or subfolder is `session` (visible), and panes
  # outside every project stay `other` (hidden). Also ships the
  # settings-popup repository list rewrite (individual repo rows with
  # add / confirm-before-remove).
  # pf.7 resolves the real home through getpwuid_r, not shell expansion:
  # Linux dash leaves ~ literal with HOME unset, making registered remote
  # coordinators fail identity checks. The fail-closed policy is unchanged.
  # pf.8 adds the auto_adopt safety switch: when on, proven-but-unnamed
  # agent panes inside a project folder self-register as coordinator on
  # their first owner-gated command instead of failing; thread panes and
  # agents with an existing name are still rejected.
  # pf.9 makes the AGENTS.md priming template auto_adopt-aware: an
  # unregistered pane is told to run `context` once (which triggers the
  # pf.8 self-registration) and only falls back to a user-run
  # `coordinator adopt` on explicit refusal. The old template forbade the
  # one command that self-registration needs, deadlocking the feature. A
  # new marker lets doctor --fix refresh pre-pf.9 AGENTS.md files, and
  # doctor's stranger warning now reflects the auto_adopt setting.
  # pf.11 moves repo-less (tab) threads out of the project workspace: each
  # project gets one `<name> · threads` Space, created on first use and
  # reused after, so fan-out tabs stay out of the project's tab bar and
  # directional pane cycling. The Space is never registered as a project and
  # herdr closes it when its last thread tab goes; the recorded id is trusted
  # only while one of its panes works under the project's `threads/` folder.
  # pf.11 removes the per-project parallel-thread cap, including its startup
  # warning, setting and coordinator/autoproject scheduling gates.
  # pf.12 closes the threads-Space edge paths: a failed first tab creation
  # now closes the just-made Space and forgets its id before restart can
  # leak it; archive forgets the id only on a confirmed close (so a
  # transient failure cannot orphan the open Space) and also reclaims a
  # root-only Space left by a failed root-tab close; rename relabels the
  # Space only after a pane proves it works under this project's
  # `threads/` folder, since ids repeat after a server restart.
  # pf.13 keeps owner-specific inbox nudges independent of the shared legacy
  # seen bucket, confirms delivery with bounded session/terminal-bound retries,
  # re-arms reminders after a terminal Done when new work starts, and stops
  # stale progress from suppressing merged-thread cleanup.
  # pf.14 merges that pf.13 work into the release line and adds durable
  # one-shot thread schedules: a thread prompt can be scheduled once (with
  # recovery that hardens delivery across restarts) instead of requiring a
  # later human nudge.
  # pf.15 routes proven worker messages only to their current thread owner,
  # never to the primary coordinator as a fallback, and labels agent reports.
  # A coordinator cannot assign another owner's thread to itself or anyone
  # else: only owner handoff, unassigned self-claim, or human rescue is allowed.
  # Owner-bound delivery is serialized with reassignment.
  # pf.16 isolates TASKS/MEMORY under coordinators/<registered-name>/ and
  # bounds automatic context; root legacy documents require explicit opt-in.
  # Lifecycle controls, adoption and automatic notifications recheck current
  # ownership under the delivery lock; failed identity discovery denies access.
  # pf.17 makes the Project workflow opt-in: ordinary questions, access requests,
  # coding and tests stay in-place without mandatory context/adopt/report.
  # New threads need explicit delegation or an already-authorized workflow;
  # coordinator identity, task complexity, auto and yolo do not authorize it.
  # A Project refusal blocks only that operation. Progress reminders require an
  # explicit report in the current turn; a new prompt disarms them. Identity and
  # owner gates remain unchanged, as do existing thread tasks and ownership.
  # The 0.2 model uses project slugs with per-project
  # home directories (`~/.herdr-projects/<slug>/`); the ticker is its ONLY
  # bell source — herdr notification show --sound request/done when threads
  # enter waiting-on-you / ready-for-review. The upstream 1.2.x task-board
  # model is incompatible (no thread states, no ticker bells, repo registry
  # format differs), so this pin is permanent — DO NOT upgrade to 1.2.x.
  #
  # Sidebar rows, the prefix+a overview popup and tab-bar entries are NOT in
  # the repo template: configure adds them to the writable live config after
  # the template lands. It also merges into radar's existing marker-fenced
  # blocks, which is why radar configure must run first. Configure is
  # idempotent and repairs hooks/config lost to other tools rewriting the
  # agents' settings files.
  if python3 -c 'import sys
v = sys.argv[1].split("-", 1)[0].split("+", 1)[0]
t = tuple(int(x) for x in v.split(".") if x != "")
sys.exit(0 if t >= (0, 9, 5) else 1)' "$server_version" 2>/dev/null; then
    # Fork pin v0.2.34-pf.17 (see block comment above).
    installed_projects="$("$herdr_cli" plugin list 2>/dev/null || true)"
    if ! printf '%s' "$installed_projects" \
        | grep -q "PannenetsF/herdr-projects@v0.2.34-pf.17"; then
      # One-time rolloff window from the incompatible upstream 1.2.x
      # task-board plugin: the plugin id must be free before the 0.2 fork can
      # register, and 1.2 leaves four orphan daemons running forever
      # (keeper / keeper-work / voice helper / serve). Their argv is
      # `herdr-projects-<os>-<arch> <role>`; the regex matches exactly those
      # four roles — the 0.2 ticker's argv is `herdr-projects --root … ticker
      # run` (binary has no -<os>-<arch> suffix) and project-local watchers
      # (e.g. status_watch.py) never match. pgrep/pkill are platform-neutral
      # userland on both macOS and Linux; this never touches the ticker.
      if printf '%s' "$installed_projects" \
          | grep -q "eliasstravik/herdr-projects@"; then
        echo >&2 "herdr-projects: removing incompatible upstream 1.2.x plugin"
        "$herdr_cli" plugin uninstall herdr-projects >/dev/null 2>&1 || true
        pkill -TERM -f \
          'herdr-projects-[a-z0-9._-]+ (keeper|keeper-work|voice helper|serve)' \
          2>/dev/null || true
      fi
      # No release assets on the fork: the server builds from source with the
      # user's cargo (darwin wrapper and modules/herdr.nix both prepend
      # ~/.cargo/bin). A build failure must not abort activation.
      "$herdr_cli" plugin install -y --ref v0.2.34-pf.17 \
        PannenetsF/herdr-projects || true
    fi
    # Refresh the command link BEFORE configure so the new checkout's binary
    # runs it: the plugin self-relinks only at startup / `doctor --fix`, so an
    # upgrade install would otherwise leave $hp_bin at the previous generation
    # and silently configure with old code. refresh_projects_command prints the
    # active build's path even when the link itself is deliberately left alone
    # (regular file / foreign link); only a missing active build falls back to
    # the plugin action API, which dispatches server-side to the active plugin.
    projects_bin=""
    if projects_bin="$(refresh_projects_command)"; then
      if ! "$projects_bin" configure >/dev/null 2>&1; then
        "$herdr_cli" plugin action invoke configure \
          --plugin herdr-projects >/dev/null 2>&1 || true
      fi
    else
      echo >&2 "herdr-projects: configure via plugin action API (active binary not locatable)"
      "$herdr_cli" plugin action invoke configure \
        --plugin herdr-projects >/dev/null 2>&1 || true
    fi
  else
    echo >&2 "herdr server is older than 0.9.5; restart herdr to install herdr-projects pf.17"
  fi

  # Convergence guard. `radar configure` above is invoked with `|| true`, so a
  # transient failure leaves NO sidebar fence; `projects configure` then appends
  # BARE [ui.sidebar.*] tables + a hand-written tab_bar_right, which makes the
  # NEXT radar configure refuse to write its fence (TOML allows a table once)
  # and the Agents panel silently loses the project group rows — exactly the
  # "flat, no per-project grouping" regression. Verify the converged file really
  # renders project groups; if not, strip the bare tables/unfenced tab_bar and
  # rebuild the radar fence once, then re-check.
  #
  # Only radar is re-configured here: the project group rows come solely from
  # radar's sidebar fence. herdr-projects contributes just the needs-you tab-bar
  # entry and the $hp_sub row (neither is a group row), and its configure MUST
  # run through the binary `refresh_projects_command` resolved above — never the
  # plugin action API fallback when a binary is locatable — so this guard does
  # not re-invoke projects. The main flow already ran projects configure.
  if [ -f "$converge_script" ] && [ -f "$live" ]; then
    if ! python3 "$converge_script" check "$live" >/dev/null 2>&1; then
      echo >&2 "herdr config: project group rows missing after configure; rebuilding radar fence"
      python3 "$converge_script" sanitize "$live" >&2 || true
      "$herdr_cli" plugin action invoke configure \
        --plugin hhdebb.herdr-radar >/dev/null 2>&1 || true
      if python3 "$converge_script" check "$live" >/dev/null 2>&1; then
        echo >&2 "herdr config: project group rows restored"
      else
        echo >&2 "WARNING: herdr config.toml has no project group rows; run 'herdr plugin action invoke configure --plugin hhdebb.herdr-radar' then '--plugin herdr-projects'"
      fi
    fi
  fi

  # Ovis fork v0.5.14, the same source deployed on BOE/EC2. Never reinstall
  # devswha/herdr-web-ui v0.4.11: it races Ovis for :7317 and makes the Mac
  # incompatible with the shared web page (2026-12-07). Force a source build
  # instead of downloading an upstream release binary without our patches.
  # BOE's separately managed user service is the public aggregation server;
  # activation must not install/start another web server beside it.
  ovis_action() {
    local plugin="$1" action="$2" job status attempt
    job="$("$herdr_cli" plugin action invoke "$action" --plugin "$plugin" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["log"]["log_id"])')" || return 1
    # Actions are asynchronous. Wait for THIS job, not a fixed sleep: an old
    # supervisor can hold the socket/lock for 18 seconds during shutdown.
    for ((attempt=0; attempt<60; attempt++)); do
      status="$("$herdr_cli" plugin log --plugin "$plugin" --limit 50 \
        | python3 -c '
import json,sys
logs=json.load(sys.stdin)["result"]["logs"]
print(next((x["status"] for x in logs if x["log_id"] == sys.argv[1]), "missing"))
' "$job")" || return 1
      case "$status" in
        succeeded) return 0 ;;
        running) sleep 1 ;;
        *) echo >&2 "Ovis $action failed ($status); leaving the other web server alone"; return 1 ;;
      esac
    done
    echo >&2 "Ovis $action timed out; no further lifecycle actions this run"
    return 1
  }
  converge_ovis() {
    if command -v systemctl >/dev/null 2>&1 && \
        { systemctl --user is-active --quiet herdr-web-ui.service || \
          systemctl --user is-enabled --quiet herdr-web-ui.service; }; then
      echo >&2 "Ovis is owned by herdr-web-ui.service; leaving its checkout and lifecycle alone"
      return 0
    fi
    local pin=670ecb1ba06fbc051a42cf7ebe50bde34a0331c8
    local installed changed=0 file legacy new
    installed="$("$herdr_cli" plugin list)" || return 1
    # Keep existing credentials/port overrides. No token is printed, and an
    # existing Ovis config (env OR .env) wins over the legacy plugin's config.
    legacy="$config_dir/plugins/config/devswha.herdr-web-ui"
    new="$config_dir/plugins/config/devswha.ovis"
    if [ ! -e "$new/env" ] && [ ! -e "$new/.env" ]; then
      for file in env .env; do
        if [ -f "$legacy/$file" ]; then
          mkdir -p "$new" || return 1
          (umask 077; cp "$legacy/$file" "$new/$file" && chmod 0600 "$new/$file") || return 1
        fi
      done
    fi
    if ! printf '%s\n' "$installed" | grep -Fq "[github:PannenetsF/ovis@$pin]"; then
      # Do not take down the old bridge until the fork successfully builds.
      OVIS_FROM_SOURCE=1 "$herdr_cli" plugin install -y --ref "$pin" PannenetsF/ovis || return 1
      changed=1
    fi
    if printf '%s\n' "$installed" | grep -q '^- devswha\.herdr-web-ui '; then
      # Disabled plugins cannot run actions; enabling alone does not run their
      # startup hook. Stop synchronously before removing the registration.
      "$herdr_cli" plugin enable devswha.herdr-web-ui >/dev/null || return 1
      ovis_action devswha.herdr-web-ui stop || return 1
      "$herdr_cli" plugin uninstall devswha.herdr-web-ui >/dev/null || return 1
    fi
    "$herdr_cli" plugin enable devswha.ovis >/dev/null || return 1
    if [ "$changed" = 1 ]; then
      ovis_action devswha.ovis stop || return 1
    fi
    ovis_action devswha.ovis start
  }
  converge_ovis || echo >&2 "WARNING: Ovis convergence failed; check plugin logs before retrying"

  # herdr-portal: global read-mostly agent board. Pure-stdlib Python curses
  # TUI opened on demand as an overlay pane (prefix+shift+o), plus a stdlib
  # HTTP "big screen" daemon started by its own open-web action
  # (prefix+ctrl+o, 127.0.0.1:8787; 1.3.0 gates /api/* behind a loopback
  # token plus Host/Origin checks). No startup hook and no interpreter
  # prerequisites, so nothing to invoke here: the board opens only when the
  # user asks. Upstream 1.3.0 rebuilt the status system so
  # agent_status=unknown is a first-class status (label, counts, spaces
  # view), but it never gives unknown a columns bucket — collect() builds
  # only blocked/working/settled/window, and both the TUI and web board read
  # just those, so several agents freshly started in one tab all vanish from
  # the main board; idle reclaim also treated them as candidates. Our fork
  # (on top of the 1.3.0 release commit ba47b65 — upstream never pushed a
  # v1.3.0 tag) carries three patches: pf.1 routes unknown cards into the
  # working column while keeping the 未知 label/count and protects them from
  # reclaim; pf.2 adds the "attention" (待处理) leftmost column fed by the
  # pinned herdr-projects 0.2 fork's thread states (waiting-on-you /
  # ready-for-review via `herdr-projects thread list <slug> --json`, root
  # auto-discovered from ~/.herdr-projects with ~/.herdr-projects-legacy
  # fallback), so the session the ticker rang for is always visible —
  # live pane rows are marked and moved there, dead threads get virtual
  # cards whose Enter runs `thread restart`. pf.3 retries `agent focus`
  # for 10s after a restart: the new pane exists before its agent
  # registers, so the first focus otherwise fails "target not found" and
  # the card shows 跳转失败. pf.4 makes the board a true notification
  # center: attention is gated on a per-pane seen store
  # (~/.local/state/herdr-portal/seen.json, keyed to state_change_seq at
  # focus time) so a card leaves attention once viewed and re-enters only on
  # the next state change; coordinator-only internal confirmation points
  # (hp_audience=internal) never enter attention; stalled (>10min blocked,
  # hp_audience=stalled) still does; and saved SSH machines are aggregated
  # with [machine] labels, offline snapshots and (machine,pane) card uids.
  # The portal probes for a 0.2.x binary only; a
  # 1.2.x binary is explicitly ignored (incompatible model).
  if ! "$herdr_cli" plugin list 2>/dev/null \
      | grep -q "herdr-portal.*PannenetsF/herdr-portal@v1.3.0-pf.4"; then
    "$herdr_cli" plugin install -y --ref v1.3.0-pf.4 \
      PannenetsF/herdr-portal || true
  fi

  # herdr-push: emits pane.agent_status_changed events to a herdr-remote relay
  # for the Herdi menu-bar app / phone / Telegram clients. Pure shell+curl;
  # only installed when the platform layer supplies a relay URL (the macOS
  # wrapper passes the loopback relay; the Linux wrapper passes nothing).
  push_relay_url="${HERDR_PUSH_RELAY_URL:-}"
  if [ -n "$push_relay_url" ]; then
    if ! "$herdr_cli" plugin list 2>/dev/null \
        | grep -q "herdr.push.*dcolinmorgan/herdr-push@f4fdb06"; then
      "$herdr_cli" plugin install -y \
        --ref f4fdb06d5413ac2d96ca225ea33f288f41bfc001 \
        dcolinmorgan/herdr-push || true
    fi
    # Seed the relay URL once into the plugin's own .env (on_event.sh reads
    # HERDR_PLUGIN_CONFIG_DIR/.env). Never overwrite: switching to a tunnel URL
    # later is a local, user-owned edit, like config.toml/local.zsh.
    push_cfg_dir="$("$herdr_cli" plugin config-dir herdr.push 2>/dev/null || true)"
    if [ -n "$push_cfg_dir" ] && [ -d "$push_cfg_dir" ] && [ ! -e "$push_cfg_dir/.env" ]; then
      printf 'HERDR_RELAY=%s\n' "$push_relay_url" >"$push_cfg_dir/.env"
      chmod 0600 "$push_cfg_dir/.env"
    fi
  fi
else
  rc=$?
  if [ "$rc" = 2 ]; then
    echo >&2 "herdr server version unavailable (is herdr running?); skipping plugin install/configure this run"
  else
    echo >&2 "herdr server is older than 0.9.0; restart herdr to install pinned plugins"
  fi
fi

# roadboard: local development plugin (7-state Obsidian roadmap tree). Linked
# from a local checkout, not a remote GitHub pin; only ensure the link exists
# when the repo is present, and never fail activation on it.
if [ -d "$roadboard_src" ] && [ -f "$roadboard_src/herdr-plugin.toml" ]; then
  if ! "$herdr_cli" plugin list 2>/dev/null | grep -q '"plugin_id":"roadboard"'; then
    "$herdr_cli" plugin link "$roadboard_src" >/dev/null 2>&1 || true
  fi
fi

# Keep this after both configure calls: projects owns an older default view,
# while Radar's renderer and keeper must agree on the user-facing session list.
repo_list_installer="${HERDR_REPO_LIST_INSTALLER:-$(dirname "$0")/config/herdr/install-projects-repo-list.cjs}"
repo_list_patch="${HERDR_REPO_LIST_PATCH:-$(dirname "$0")/patches/herdr-projects-multiline-repos.patch}"
if command -v node >/dev/null 2>&1 && [ -f "$repo_list_installer" ] && [ -f "$repo_list_patch" ]; then
  node "$repo_list_installer" "$config_dir" "$repo_list_patch" \
    || echo >&2 "herdr Projects multiline repo list could not be installed"
fi
sidebar_installer="${HERDR_SIDEBAR_INSTALLER:-$(dirname "$0")/config/herdr/install-sidebar-policy.cjs}"
sidebar_policy="${HERDR_SIDEBAR_POLICY:-$(dirname "$0")/config/herdr/sidebar-policy.cjs}"
if command -v node >/dev/null 2>&1 && [ -f "$sidebar_installer" ] && [ -f "$sidebar_policy" ]; then
  HERDR_BIN_PATH="$herdr_cli" node "$sidebar_installer" "$config_dir" "$sidebar_policy" --activate \
    || echo >&2 "herdr session sidebar policy could not be activated"
fi

# Bun shim for the herdr-web-ui (Ovis) plugin's startup/build hooks. Bun lives
# in the Nix profile, but once herdr itself is the Nix binary the server spawned
# by a live-handoff or a headless boot inherits a bare PATH that reaches
# neither the profile nor ~/.bun, so the plugin's with-bun.sh fails 127 and the
# local 7317 Ovis dies (observed on ec2-herdr-tunnel, 2026-11-30). The probe
# list in the plugin's scripts/bun-path.sh covers ~/.bun/bin, ~/.local/bin and
# mise shims, NOT the Nix profile. Point ~/.local/bin/bun at the profile bun so
# future boots and handoffs find it regardless of PATH. The wrappers prepend
# the Nix profile to PATH for this activation, so a PATH hit on the profile's
# own bun does NOT count as a user bun: that is exactly the fragile setup the
# shim exists for. Only a genuinely user-managed bun (~/.bun, /usr/local/bin,
# or an existing ~/.local/bin/bun entry) suppresses the shim.
ensure_nix_profile_bun_shim() {
  local profile_bin="${HERDR_PROFILE_DIR:-$HOME/.nix-profile}/bin"
  local profile_bun="$profile_bin/bun"
  local link="$HOME/.local/bin/bun"
  local path_bun tmp
  [ -x "$profile_bun" ] || return 0
  # A user-managed bun on PATH outside the Nix profile wins; a PATH hit on the
  # profile's own bun (which the wrappers put there) does not suppress the shim.
  if path_bun="$(command -v bun 2>/dev/null)"; then
    case "$path_bun" in
      "$profile_bin"/*) ;;
      *) return 0 ;;
    esac
  fi
  # An existing ~/.local/bin/bun (user-installed binary or deliberate symlink)
  # is left alone, matching how herdr's own command_link handles foreign files.
  [ ! -e "$link" ] && [ ! -L "$link" ] || return 0
  mkdir -p "$HOME/.local/bin"
  tmp="$HOME/.local/bin/.bun.$$"
  ln -s "$profile_bun" "$tmp" && mv -f "$tmp" "$link" || rm -f "$tmp"
}
ensure_nix_profile_bun_shim

"$herdr_cli" server reload-config 2>/dev/null || true
