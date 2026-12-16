{ config, pkgs, pkgsUnstable, lib, herdrPkg, ... }: {
  home.emptyActivationPath = false;

  # The personal TRAE-enabled Herdr as a Nix package. The Home Manager profile
  # bin dir is forced to the front of PATH (see modules/common.nix), so this
  # shadows the Homebrew core herdr without removing the Homebrew keg; the
  # nix-darwin postActivation pins the same binary via HERDR_CLI.
  home.packages = [ herdrPkg ];

  home.file = {
    ".skhdrc" = {
      source = ../config/skhd/skhdrc;
      force = true;
    };

    ".config/skhd/toggle_kitty_dropdown.sh" = {
      source = ../config/skhd/toggle_kitty_dropdown.sh;
      executable = true;
      force = true;
    };

    ".config/kitty/kitty.conf" = {
      source = ../config/kitty/kitty.conf;
      force = true;
    };

    ".config/kitty/tab_bar.py" = {
      source = ../config/kitty/tab_bar.py;
      force = true;
    };

    ".config/kitty/theme.conf" = {
      source = ../config/kitty/theme.conf;
      force = true;
    };

    ".config/kitty/dark-theme.auto.conf" = {
      source = ../config/kitty/dark-theme.auto.conf;
      force = true;
    };

    ".config/kitty/light-theme.auto.conf" = {
      source = ../config/kitty/light-theme.auto.conf;
      force = true;
    };

    ".config/kitty/no-preference-theme.auto.conf" = {
      source = ../config/kitty/no-preference-theme.auto.conf;
      force = true;
    };

    ".config/neovide/config.toml" = {
      source = ../config/neovide/config.toml;
      force = true;
    };

    ".local/bin/agent-open-neovide" = {
      source = ../config/neovide/agent-open-neovide.sh;
      executable = true;
      force = true;
    };

    # Interactive fzf-based kitty theme switcher; probes the
    # /tmp/kitty-<pid> socket created by listen_on in kitty.conf
    # itself (KITTY_LISTEN_ON is stale in long-lived herdr panes).
    ".local/bin/kitty-theme" = {
      source = ../config/kitty/kitty-theme.sh;
      executable = true;
      force = true;
    };

    # The four herdr fzf popup launchers (herdr-new-project, herdr-pick-project,
    # herdr-add-repo, herdr-new-coordinator) are linked by the shared
    # modules/herdr-launchers.nix imported from every host layer.

    ".config/zed/keymap.json" = {
      source = ../config/zed/keymap.json;
      force = true;
    };

    ".config/zed/tasks.json" = {
      source = ../config/zed/tasks.json;
      force = true;
    };
  };

  services.skhd = {
    enable = true;
    config = builtins.readFile ../config/skhd/skhdrc;
  };

  home.activation.ensureDarwinLogDirectories =
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      mkdir -p "${config.home.homeDirectory}/Library/Logs/skhd" \
        "${config.home.homeDirectory}/Pictures/Screenshots"
    '';

  home.activation.prepareZedSettings =
    lib.hm.dag.entryBefore [ "checkLinkTargets" ] ''
      zed_config_dir="${config.home.homeDirectory}/.config/zed"
      zed_settings="$zed_config_dir/settings.json"
      mkdir -p "$zed_config_dir"

      if [ -L "$zed_settings" ]; then
        rm -f "$zed_settings"
      fi

      if [ ! -e "$zed_settings" ]; then
        cp ${../config/zed/settings.json} "$zed_settings"
      fi

      chmod u+w "$zed_settings" 2>/dev/null || true
      unset zed_config_dir zed_settings
    '';

  # Karabiner-Elements 17+ rejects a read-only Nix store symlink for
  # karabiner.json ("Allow Karabiner-Elements to write to karabiner.json").
  # Sync a writable regular copy (0600) on every activation after
  # writeBoundary/linkGeneration so repo edits stay authoritative while
  # Karabiner sees a writable file.
  home.activation.syncKarabinerConfig =
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      karabiner_dir="${config.home.homeDirectory}/.config/karabiner"
      karabiner_config="$karabiner_dir/karabiner.json"
      karabiner_src="${../config/karabiner/karabiner.json}"
      mkdir -p "$karabiner_dir"
      chmod 700 "$karabiner_dir" 2>/dev/null || true

      if [ -L "$karabiner_config" ] || [ ! -f "$karabiner_config" ] \
        || ! cmp -s "$karabiner_src" "$karabiner_config"; then
        karabiner_tmp="$karabiner_dir/.karabiner.json.tmp.$$"
        cp "$karabiner_src" "$karabiner_tmp"
        chmod 600 "$karabiner_tmp"
        mv -f "$karabiner_tmp" "$karabiner_config"
      else
        chmod u+w "$karabiner_config" 2>/dev/null || true
      fi
      unset karabiner_dir karabiner_config karabiner_src karabiner_tmp
    '';

  home.activation.prepareKittyConfig =
    lib.hm.dag.entryBefore [ "checkLinkTargets" ] ''
      kitty_config="${config.home.homeDirectory}/.config/kitty"
      if [ -L "$kitty_config" ]; then
        rm -f "$kitty_config"
      elif [ -d "$kitty_config/.git" ]; then
        rm -rf "$kitty_config"
      fi
      mkdir -p "$kitty_config"

      # saved-session.conf is now user-local, not repo-managed. Home
      # Manager removes the old managed symlink during this same
      # activation, so materialize its target as a regular file first to
      # preserve the user's live kitty session.
      kitty_session="$kitty_config/saved-session.conf"
      if [ -L "$kitty_session" ]; then
        kitty_session_tmp="$kitty_config/.saved-session.conf.migrating"
        cp "$kitty_session" "$kitty_session_tmp" 2>/dev/null || true
        mv "$kitty_session_tmp" "$kitty_session" 2>/dev/null || rm -f "$kitty_session_tmp" 2>/dev/null || true
      fi
      unset kitty_config kitty_session kitty_session_tmp
    '';

  home.activation.runMyScript = lib.hm.dag.entryAfter [ "linkGeneration" ] ''
    if [ -e "${config.home.profileDirectory}/etc/profile.d/hm-session-vars.sh" ]; then
      case $- in
        *u*) hm_nounset_was_enabled=1 ;;
        *) hm_nounset_was_enabled=0 ;;
      esac
      set +u
      . "${config.home.profileDirectory}/etc/profile.d/hm-session-vars.sh"
      if [ "$hm_nounset_was_enabled" = 1 ]; then
        set -u
      fi
      unset hm_nounset_was_enabled
    fi
    export PATH="${config.home.profileDirectory}/bin:$PATH"
    # Reference the flake source directory so install-macos.sh and its sourced
    # sibling install-common.sh stay co-located under <hash>-source/.
    bash ${../.}/install-macos.sh
  '';
}
