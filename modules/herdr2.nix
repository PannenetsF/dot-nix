{
  config,
  pkgs,
  lib,
  system ? pkgs.stdenv.hostPlatform.system,
  ...
}:
let
  isDarwin = lib.hasSuffix "-darwin" system;
  homeDir = config.home.homeDirectory;
  traeHooksConverge = ../config/trae/converge-trae-hooks.py;
  herdrAppLayoutConverge = ../config/herdr2/converge-herdr-app-layout.py;
in
{
  # Declarative Herdr 2 (herdr-core / hc + herdr-app) customization layer:
  # - Cross-platform (every host layer, macOS and Linux):
  #   * ~/.local/bin/hc-thread: zero-daemon git-worktree + hc child-thread CLI
  #   * ~/.claude/skills/hc-threads/SKILL.md: Claude Code skill for hc-thread
  #   * ~/.trae/hooks/herdr-core-status.sh + idempotent ~/.trae/hooks.json
  #     registration so TRAE CLI (traex) reports OSC 7501 status to herdr-core
  # - macOS GUI (herdr-app):
  #   * programs.json + custom-icons/traex.svg (kept outside shipped icons/)
  #   * cloned layout `coord-dash` + cloned sidebar mod `my-sheet-side` (Project
  #     grouping, Herdr 1 attach deduplication, Project `+` quick launcher,
  #     `coord` badge) so upstream updates never overwrite customizations
  #   * idempotent shared.json layout convergence to `coord-dash` when unset/main
  home.file = {
    ".local/bin/hc-thread" = {
      source = ../config/herdr2/hc-thread;
      executable = true;
      force = true;
    };

    ".claude/skills/hc-threads/SKILL.md" = {
      source = ../config/herdr2/hc-threads-SKILL.md;
      force = true;
    };

    ".trae/hooks/herdr-core-status.sh" = {
      source = ../config/trae/herdr-core-status.sh;
      executable = true;
      force = true;
    };
  }
  // lib.optionalAttrs isDarwin {
    ".config/herdr-app/programs.json" = {
      source = ../config/herdr2/herdr-app/programs.json;
      force = true;
    };

    ".config/herdr-app/custom-icons/traex.svg" = {
      source = ../config/herdr2/herdr-app/custom-icons/traex.svg;
      force = true;
    };

    ".config/herdr-app/layouts/coord-dash.json" = {
      source = ../config/herdr2/herdr-app/layouts/coord-dash.json;
      force = true;
    };

    ".config/herdr-app/mods/my-sheet-side/mod.json" = {
      source = ../config/herdr2/herdr-app/mods/my-sheet-side/mod.json;
      force = true;
    };

    ".config/herdr-app/mods/my-sheet-side/main.js" = {
      source = ../config/herdr2/herdr-app/mods/my-sheet-side/main.js;
      force = true;
    };

    ".config/herdr-app/mods/my-sheet-side/agents.js" = {
      source = ../config/herdr2/herdr-app/mods/my-sheet-side/agents.js;
      force = true;
    };

    ".config/herdr-app/mods/my-sheet-side/menus.js" = {
      source = ../config/herdr2/herdr-app/mods/my-sheet-side/menus.js;
      force = true;
    };

    ".config/herdr-app/mods/my-sheet-side/sidebar.js" = {
      source = ../config/herdr2/herdr-app/mods/my-sheet-side/sidebar.js;
      force = true;
    };

    ".config/herdr-app/mods/my-sheet-side/spaces.js" = {
      source = ../config/herdr2/herdr-app/mods/my-sheet-side/spaces.js;
      force = true;
    };

    ".config/herdr-app/mods/my-sheet-side/herdr1-agents.py" = {
      source = ../config/herdr2/herdr-app/mods/my-sheet-side/herdr1-agents.py;
      executable = true;
      force = true;
    };
  };

  home.activation.traeHerdrCoreHooks = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    run ${pkgs.python3}/bin/python3 "${traeHooksConverge}" \
      "${homeDir}/.trae/hooks.json" \
      "${homeDir}/.trae/hooks/herdr-core-status.sh"
  '';

  home.activation.herdrAppLayout = lib.mkIf isDarwin (
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      run ${pkgs.python3}/bin/python3 "${herdrAppLayoutConverge}" \
        "${homeDir}/.config/herdr-app/shared.json" \
        "coord-dash"
    ''
  );
}
