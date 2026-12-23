{
  config,
  pkgs,
  lib,
  system ? pkgs.stdenv.hostPlatform.system,
  ...
}:
let
  isDarwin = lib.hasSuffix "-darwin" system;
  isLinux = lib.hasSuffix "-linux" system;
  homeDir = config.home.homeDirectory;
  traeHooksConverge = ../config/trae/converge-trae-hooks.py;
  herdrAppLayoutConverge = ../config/herdr2/converge-herdr-app-layout.py;
  herdrAppKeysConverge = ../config/herdr2/converge-herdr-app-keys.py;
  herdrAppKeysBaseline = ../config/herdr2/herdr-app/keys.json;
  herdrAppModsSync = ../config/herdr2/sync-herdr-app-mods.py;
  projectAgentsConverge = ../config/herdr2/converge-project-agents.py;
  herdrAppModFiles = {
    "my-sheet-side/mod.json" = ../config/herdr2/herdr-app/mods/my-sheet-side/mod.json;
    "my-sheet-side/main.js" = ../config/herdr2/herdr-app/mods/my-sheet-side/main.js;
    "my-sheet-side/agents.js" = ../config/herdr2/herdr-app/mods/my-sheet-side/agents.js;
    "my-sheet-side/tab-labels.js" = ../config/herdr2/herdr-app/mods/my-sheet-side/tab-labels.js;
    "my-sheet-side/menus.js" = ../config/herdr2/herdr-app/mods/my-sheet-side/menus.js;
    "my-sheet-side/sidebar.js" = ../config/herdr2/herdr-app/mods/my-sheet-side/sidebar.js;
    "my-sheet-side/spaces.js" = ../config/herdr2/herdr-app/mods/my-sheet-side/spaces.js;
    "my-sheet-side/project-catalog.py" = ../config/herdr2/herdr-app/mods/my-sheet-side/project-catalog.py;

    "my-sheet-tabs/mod.json" = ../config/herdr2/herdr-app/mods/my-sheet-tabs/mod.json;
    "my-sheet-tabs/main.js" = ../config/herdr2/herdr-app/mods/my-sheet-tabs/main.js;
    "my-sheet-tabs/sidebar.js" = ../config/herdr2/herdr-app/mods/my-sheet-tabs/sidebar.js;
    "my-sheet-tabs/foot-left.svg" = ../config/herdr2/herdr-app/mods/my-sheet-tabs/foot-left.svg;
    "my-sheet-tabs/foot-right.svg" = ../config/herdr2/herdr-app/mods/my-sheet-tabs/foot-right.svg;

    "my-picker/mod.json" = ../config/herdr2/herdr-app/mods/my-picker/mod.json;
    "my-picker/main.js" = ../config/herdr2/herdr-app/mods/my-picker/main.js;
    "my-picker/tab-labels.js" = ../config/herdr2/herdr-app/mods/my-sheet-side/tab-labels.js;

    "roadboard/mod.json" = ../config/herdr2/herdr-app/mods/roadboard/mod.json;
    "roadboard/main.js" = ../config/herdr2/herdr-app/mods/roadboard/main.js;
    "roadboard/sessions.js" = ../config/herdr2/herdr-app/mods/roadboard/sessions.js;

    "coord-chat-tabs/mod.json" = ../config/herdr2/herdr-app/mods/coord-chat-tabs/mod.json;
    "coord-chat-tabs/main.js" = ../config/herdr2/herdr-app/mods/coord-chat-tabs/main.js;
    "coord-chat-tabs/sidebar.js" = ../config/herdr2/herdr-app/mods/coord-chat-tabs/sidebar.js;
    "coord-chat-tabs/foot-left.svg" = ../config/herdr2/herdr-app/mods/coord-chat-tabs/foot-left.svg;
    "coord-chat-tabs/foot-right.svg" = ../config/herdr2/herdr-app/mods/coord-chat-tabs/foot-right.svg;

    "lark-panel/mod.json" = ../config/herdr2/herdr-app/mods/lark-panel/mod.json;
    "lark-panel/main.js" = ../config/herdr2/herdr-app/mods/lark-panel/main.js;
    "lark-panel/card.js" = ../config/herdr2/herdr-app/mods/lark-panel/card.js;
    "lark-panel/sessions.js" = ../config/herdr2/herdr-app/mods/lark-panel/sessions.js;
  };
  herdrAppModsBundle = pkgs.runCommand "herdr-app-mods" { } ''
    mkdir -p "$out"
    ${lib.concatStringsSep "\n" (
      lib.mapAttrsToList (rel: src: ''
        mkdir -p "$out/$(dirname ${lib.escapeShellArg rel})"
        cp "${src}" "$out/${rel}"
      '') herdrAppModFiles
    )}
    cp -R ${../config/herdr2/herdr-app/mods/coord-chat} "$out/coord-chat"
  '';
  herdrCoreEnsure = pkgs.writeShellScriptBin "herdr-core-ensure" (
    builtins.readFile ../config/herdr2/herdr-core-ensure.sh
  );
  herdrCoreResumeReporter = pkgs.writeShellScriptBin "herdr-core-resume-reporter" ''
    exec ${pkgs.python3}/bin/python3 ${../config/herdr2/herdr-core-resume-reporter.py} "$@"
  '';
  startHerdrAndroidSshd = pkgs.writeShellScript "start-herdr-android-sshd" ''
    set -eu
    dir="${homeDir}/.config/herdr-android-sshd"
    cfg="$dir/sshd_config"
    auth_keys="$dir/authorized_keys"
    if [ ! -f "$cfg" ] || [ ! -s "$auth_keys" ]; then
      exit 0
    fi
    exec /usr/sbin/sshd -D -e -f "$cfg"
  '';
  roadboardDaemonEnsure = pkgs.writeShellScriptBin "roadboard-daemon-ensure" (
    builtins.readFile ../config/herdr2/roadboard-daemon-ensure.sh
  );
in
{
  # Declarative Herdr 2 (herdr-core / hc + herdr-app) customization layer:
  # - Cross-platform (every host layer, macOS and Linux):
  #   * ~/.local/bin/hc-thread: zero-daemon git-worktree + hc child-thread CLI
  #   * ~/.local/bin/herdr-core-ensure: idempotent clean-environment daemon
  #     ensure script (strips CLAUDE_CODE_* / HERDR_* so new PTYs never inherit
  #     CLAUDE_CODE_CHILD_SESSION=1) + launchd/systemd periodic keepalive
  #   * ~/.claude/skills/hc-threads/SKILL.md: Claude Code skill for hc-thread
  #   * ~/.trae/hooks/herdr-core-status.sh + idempotent ~/.trae/hooks.json
  #     registration so TRAE CLI (traex) reports OSC 7501 status to herdr-core
  # - macOS GUI (herdr-app):
  #   * programs.json + custom-icons/traex.svg (kept outside shipped icons/)
  #   * cloned layout `coord-dash` (Agents-only sidebar, no Spaces list) +
  #     cloned sidebar mod `my-sheet-side` (Project grouping, colored status
  #     labels, local project catalog, Project `+` quick launcher,
  #     `coord` badge) so upstream updates never overwrite customizations
  #   * idempotent shared.json layout convergence to `coord-dash` when unset/main
  home.file = {
    ".local/bin/hc-thread" = {
      source = ../config/herdr2/hc-thread;
      executable = true;
      force = true;
    };

    ".local/bin/herdr-core-ensure" = {
      source = "${herdrCoreEnsure}/bin/herdr-core-ensure";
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
    ".local/bin/herdr-core-resume-reporter" = {
      source = "${herdrCoreResumeReporter}/bin/herdr-core-resume-reporter";
      force = true;
    };

    ".local/bin/roadboard-daemon-ensure" = {
      source = "${roadboardDaemonEnsure}/bin/roadboard-daemon-ensure";
      force = true;
    };

    ".config/herdr-app/programs.json" = {
      source = ../config/herdr2/herdr-app/programs.json;
      force = true;
    };

    ".config/herdr-app/custom-icons/traex.svg" = {
      source = ../config/herdr2/herdr-app/custom-icons/traex.svg;
      force = true;
    };

    ".config/herdr-app/custom-icons/list-checks.svg" = {
      source = ../config/herdr2/herdr-app/custom-icons/list-checks.svg;
      force = true;
    };

    ".config/herdr-app/custom-icons/lark.svg" = {
      source = ../config/herdr2/herdr-app/custom-icons/lark.svg;
      force = true;
    };

    ".config/herdr-app/layouts/coord-dash.json" = {
      source = ../config/herdr2/herdr-app/layouts/coord-dash.json;
      force = true;
    };

    ".config/herdr-app/layouts/coord-dash-chat.json" = {
      source = ../config/herdr2/herdr-app/layouts/coord-dash-chat.json;
      force = true;
    };
  };

  home.activation.ensureHerdr2Dirs = lib.hm.dag.entryBefore [ "linkGeneration" ] ''
    ${lib.optionalString isDarwin ''
      mkdir -p "${homeDir}/Library/Logs/herdr-core-ensure"
      mkdir -p "${homeDir}/Library/Logs/herdr-core-resume-reporter"
      mkdir -p "${homeDir}/Library/Logs/herdr-android-sshd"
      mkdir -p "${homeDir}/Library/Logs/roadboard-daemon-ensure"
    ''}
  '';

  # Materialize custom herdr-app mods as regular files (not /nix/store symlinks)
  # because herdr-app rejects relative ES module imports whose canonical path
  # resolves outside `~/.config/herdr-app/mods/<mod>`.
  home.activation.herdrAppMods = lib.mkIf isDarwin (
    lib.hm.dag.entryAfter [ "linkGeneration" ] ''
      run ${pkgs.python3}/bin/python3 "${herdrAppModsSync}" \
        "${herdrAppModsBundle}" \
        "${homeDir}/.config/herdr-app/mods"
    ''
  );

  home.activation.traeHerdrCoreHooks = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    run ${pkgs.python3}/bin/python3 "${traeHooksConverge}" \
      "${homeDir}/.trae/hooks.json" \
      "${homeDir}/.trae/hooks/herdr-core-status.sh"
  '';

  home.activation.herdr2ProjectAgents = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    run ${pkgs.python3}/bin/python3 "${projectAgentsConverge}" \
      "${homeDir}/.herdr-projects"
  '';

  home.activation.herdrAppLayout = lib.mkIf isDarwin (
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      run ${pkgs.python3}/bin/python3 "${herdrAppLayoutConverge}" \
        "${homeDir}/.config/herdr-app/shared.json" \
        "coord-dash"
    ''
  );

  home.activation.herdrAppKeys = lib.mkIf isDarwin (
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      run ${pkgs.python3}/bin/python3 "${herdrAppKeysConverge}" \
        "${homeDir}/.config/herdr-app/keys.json" \
        "${herdrAppKeysBaseline}"
    ''
  );

  # Periodic non-disruptive keepalive: starts herdr-core with a clean
  # environment at login and recovers if the daemon stops, without ever
  # contending with an already-running daemon or touching live PTYs.
  launchd.agents.herdr-core-ensure = lib.mkIf isDarwin {
    enable = true;
    config = {
      ProgramArguments = [ "${herdrCoreEnsure}/bin/herdr-core-ensure" ];
      RunAtLoad = true;
      StartInterval = 30;
      StandardOutPath = "${homeDir}/Library/Logs/herdr-core-ensure/ensure.out.log";
      StandardErrorPath = "${homeDir}/Library/Logs/herdr-core-ensure/ensure.err.log";
    };
  };

  # Emit signed OSC 7577 resume records for local kept Claude Code / Codex
  # terminals so macOS reboots and herdr-core restarts auto-resume sessions
  # instead of falling back to bare `/bin/zsh -l`.
  launchd.agents.herdr-core-resume-reporter = lib.mkIf isDarwin {
    enable = true;
    config = {
      ProgramArguments = [ "${herdrCoreResumeReporter}/bin/herdr-core-resume-reporter" ];
      RunAtLoad = true;
      KeepAlive = true;
      ThrottleInterval = 10;
      StandardOutPath = "${homeDir}/Library/Logs/herdr-core-resume-reporter/reporter.out.log";
      StandardErrorPath = "${homeDir}/Library/Logs/herdr-core-resume-reporter/reporter.err.log";
    };
  };

  # Keep the unprivileged ForceCommand=hc-connect sshd on port 22222 running
  # across macOS reboots whenever ~/.config/herdr-android-sshd/authorized_keys
  # is present (used by Herdr Mobile Android direct LAN / Tailscale access).
  launchd.agents.herdr-android-sshd = lib.mkIf isDarwin {
    enable = true;
    config = {
      ProgramArguments = [ "${startHerdrAndroidSshd}" ];
      RunAtLoad = true;
      KeepAlive = {
        PathState = {
          "${homeDir}/.config/herdr-android-sshd/authorized_keys" = true;
        };
      };
      ThrottleInterval = 10;
      StandardOutPath = "${homeDir}/Library/Logs/herdr-android-sshd/sshd.out.log";
      StandardErrorPath = "${homeDir}/Library/Logs/herdr-android-sshd/sshd.err.log";
    };
  };

  launchd.agents.roadboard-daemon-ensure = lib.mkIf isDarwin {
    enable = true;
    config = {
      ProgramArguments = [ "${roadboardDaemonEnsure}/bin/roadboard-daemon-ensure" ];
      RunAtLoad = true;
      StartInterval = 30;
      StandardOutPath = "${homeDir}/Library/Logs/roadboard-daemon-ensure/ensure.out.log";
      StandardErrorPath = "${homeDir}/Library/Logs/roadboard-daemon-ensure/ensure.err.log";
    };
  };

  systemd.user.services.herdr-core-ensure = lib.mkIf isLinux {
    Unit = {
      Description = "Ensure herdr-core (hc) daemon is running with a clean environment";
      After = [ "network-online.target" ];
      ConditionPathExists = "%h/.local/bin/hc";
    };
    Service = {
      Type = "oneshot";
      # Keep daemonized `herdr-core serve` and `herdr-core hold` children alive
      # after the oneshot exits and across Home Manager re-activations.
      KillMode = "process";
      ExecStart = "${herdrCoreEnsure}/bin/herdr-core-ensure";
    };
    Install = {
      WantedBy = [ "default.target" ];
    };
  };

  systemd.user.timers.herdr-core-ensure = lib.mkIf isLinux {
    Unit = {
      Description = "Periodically ensure herdr-core (hc) daemon is running";
      ConditionPathExists = "%h/.local/bin/hc";
    };
    Timer = {
      OnBootSec = "10s";
      OnUnitActiveSec = "30s";
      Unit = "herdr-core-ensure.service";
    };
    Install = {
      WantedBy = [ "timers.target" ];
    };
  };
}
