{ ... }: {
  # fzf project launchers bound in config/herdr/config.toml (prefix+shift+c
  # new, prefix+ctrl+p pick, prefix+ctrl+n coordinator, prefix+ctrl+f focus
  # coordinator, prefix+shift+a add repo).
  home.file = {
    ".local/bin/herdr-new-project" = {
      source = ../config/herdr/new-project.sh;
      executable = true;
      force = true;
    };

    ".local/bin/herdr-pick-project" = {
      source = ../config/herdr/pick-project.sh;
      executable = true;
      force = true;
    };

    ".local/bin/herdr-add-repo" = {
      source = ../config/herdr/add-repo.sh;
      executable = true;
      force = true;
    };

    ".local/bin/herdr-new-coordinator" = {
      source = ../config/herdr/new-coordinator.sh;
      executable = true;
      force = true;
    };

    ".local/bin/herdr-focus-coordinator" = {
      source = ../config/herdr/focus-coordinator.sh;
      executable = true;
      force = true;
    };

    # Shared preamble sourced by the launchers above; linked into the same
    # .local/bin directory because each launcher resolves one symlink hop and
    # sources the sibling next to its resolved nix-store file.
    ".local/bin/herdr-popup-lib.sh" = {
      source = ../config/herdr/herdr-popup-lib.sh;
      executable = true;
      force = true;
    };
  };
}
