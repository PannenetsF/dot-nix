{ config, lib, pkgs, homeDir, username, herdrPkg, herdrSourcePkg, ... }:
let
  # Shared, platform-independent body. The same script is run directly (no
  # privilege crossing) by modules/herdr.nix under Home Manager on Linux.
  herdrPluginScript = ../install-herdr-plugins.sh;
  herdrConfig = ../config/herdr/config.toml;
  # On Darwin `herdrPkg` is the fixed-path stable-app wrapper created in
  # flake.nix. It execs ~/Applications/Herdr.app, whose code requirement stays
  # constant across Nix upgrades; `herdrSourcePkg` is the raw binary copied into
  # that app. Keep all plugin/service invocations on the wrapper so Homebrew or
  # a Nix profile drift cannot swap in upstream Herdr.
  herdrCli = "${herdrPkg}/bin/herdr";
  herdrStableApp = "${homeDir}/Applications/Herdr.app";
  herdrStableInstallScript = ../config/herdr/install-stable-app.sh;
  opensslCli = "${pkgs.openssl}/bin/openssl";
  # sudo's env_reset hands the executed command a bare secure_path with none
  # of the Home Manager / nix-darwin profile directories, so the bare `node`
  # herdr spawns for Node plugin build hooks and actions fails to start (the
  # Rust plugins are self-contained binaries and never hit this). Re-prepend
  # the personal Herdr package, the profile and Homebrew bin directories via
  # env(1). ~/.cargo/bin is needed because the pinned herdr-projects fork
  # ships no release assets: `plugin install` builds it with the user's
  # per-user rustup toolchain.
  pluginPath = lib.concatStringsSep ":" [
    "${herdrPkg}/bin"
    "/etc/profiles/per-user/${username}/bin"
    "${homeDir}/.nix-profile/bin"
    "/run/current-system/sw/bin"
    "${config.homebrew.brewPrefix}"
    "${homeDir}/.cargo/bin"
    "/usr/local/bin"
    "/usr/bin"
    "/bin"
    "/usr/sbin"
    "/sbin"
  ];
in {
  # nix-darwin postActivation runs as root. Cross into the target user exactly
  # once (launchctl asuser gives the user's GUI session context for sudo) and
  # run the whole shared script there, so files are created user-owned and no
  # per-command sudo/launchctl wrapper is needed. The script tolerates a
  # missing herdr binary (it still lands the template), so it always runs.
  system.activationScripts.postActivation.text = lib.mkAfter ''
    echo >&2 "herdr stable TCC identity..."
    launchctl asuser "$(id -u ${username})" sudo --user=${username} --set-home \
      env PATH="${pluginPath}" \
      HERDR_SOURCE_CLI="${herdrSourcePkg}/bin/herdr" \
      HERDR_SOURCE_PKG="${herdrSourcePkg}" \
      HERDR_STABLE_APP="${herdrStableApp}" \
      HERDR_OPENSSL="${opensslCli}" \
      bash "${herdrStableInstallScript}" \
      || echo >&2 "WARNING: Herdr stable app refresh failed; keeping the previous app and raw-binary fallback"

    echo >&2 "herdr config..."
    launchctl asuser "$(id -u ${username})" sudo --user=${username} --set-home \
      env PATH="${pluginPath}" \
      CC=/usr/bin/cc \
      HERDR_TEMPLATE="${herdrConfig}" \
      HERDR_CONVERGE_CONFIG="${../config/herdr/converge-config.py}" \
      HERDR_SIDEBAR_INSTALLER="${../config/herdr/install-sidebar-policy.cjs}" \
      HERDR_SIDEBAR_POLICY="${../config/herdr/sidebar-policy.cjs}" \
      HERDR_PORTAL_POLICY="${../config/herdr/portal-policy.py}" \
      HERDR_REPO_LIST_INSTALLER="${
        ../config/herdr/install-projects-repo-list.cjs
      }" \
      HERDR_REPO_LIST_PATCH="${
        ../patches/herdr-projects-multiline-repos.patch
      }" \
      HERDR_CLI="${herdrCli}" \
      HERDR_AGENT_INTEGRATIONS="claude codex" \
      HERDR_PUSH_RELAY_URL="http://127.0.0.1:8375" \
      bash "${herdrPluginScript}"
  '';
}
