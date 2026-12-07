{ config, lib, homeDir, username, ... }: {
  system.defaults = {
    NSGlobalDomain = {
      ApplePressAndHoldEnabled = false;
      InitialKeyRepeat = 12;
      KeyRepeat = 2;
      AppleKeyboardUIMode = 3;
      "com.apple.keyboard.fnState" = true;
      AppleShowAllExtensions = true;
      AppleShowScrollBars = "Automatic";
      AppleSpacesSwitchOnActivate = false;
      NSAutomaticCapitalizationEnabled = false;
      NSAutomaticDashSubstitutionEnabled = false;
      NSAutomaticInlinePredictionEnabled = false;
      NSAutomaticPeriodSubstitutionEnabled = false;
      NSAutomaticQuoteSubstitutionEnabled = false;
      NSAutomaticSpellingCorrectionEnabled = false;
      NSAutomaticWindowAnimationsEnabled = false;
      NSDocumentSaveNewDocumentsToCloud = false;
      NSNavPanelExpandedStateForSaveMode = true;
      NSNavPanelExpandedStateForSaveMode2 = true;
      PMPrintingExpandedStateForPrint = true;
      PMPrintingExpandedStateForPrint2 = true;
      _HIHideMenuBar = true;
      "com.apple.mouse.tapBehavior" = 1;
      "com.apple.trackpad.enableSecondaryClick" = true;
      "com.apple.trackpad.forceClick" = false;
      "com.apple.trackpad.scaling" = 2.0;
    };

    dock = {
      autohide = true;
      autohide-delay = 0.0;
      autohide-time-modifier = 0.2;
      expose-animation-duration = 0.1;
      expose-group-apps = true;
      launchanim = false;
      mineffect = "scale";
      minimize-to-application = true;
      mru-spaces = false;
      orientation = "bottom";
      show-recents = false;
      tilesize = 36;
    };

    finder = {
      AppleShowAllExtensions = true;
      FXDefaultSearchScope = "SCcf";
      FXEnableExtensionChangeWarning = false;
      FXPreferredViewStyle = "Nlsv";
      NewWindowTarget = "Home";
      ShowPathbar = true;
      ShowStatusBar = true;
      _FXShowPosixPathInTitle = true;
      _FXSortFoldersFirst = true;
    };

    trackpad = {
      Clicking = true;
      Dragging = true;
      TrackpadRightClick = true;
    };

    screencapture = {
      location = "${homeDir}/Pictures/Screenshots";
      type = "png";
      disable-shadow = true;
    };

    controlcenter = {
      Sound = true;
      NowPlaying = false;
    };

    CustomUserPreferences = {
      "com.apple.controlcenter" = {
        "NSStatusItem VisibleCC AudioVideoModule" = true;
        "NSStatusItem VisibleCC NowPlaying" = false;
      };

      "com.apple.Spotlight" = {
        "NSStatusItem VisibleCC Item-0" = false;
      };

      # The separate-Spaces preference (com.apple.spaces) is owned solely by
      # window-manager.nix, where OmniWM requires separate Spaces.

      # Do not attach a com.apple.quarantine xattr to downloaded files. Without
      # this, once an app like Skim is a file's default handler, opening a
      # download through LaunchServices triggers Gatekeeper's "Apple could not
      # verify ... is free of malware" prompt. Trade-off: this disables the
      # first-open Gatekeeper check for all downloads, not just PDFs.
      "com.apple.LaunchServices" = {
        LSQuarantine = false;
      };
    };

    loginwindow.GuestEnabled = false;
  };

  # nix-darwin's system.defaults only models predefined domains, so app
  # opt-outs go through an activation script (same pattern as
  # refreshFunctionKeyMode below). kitty hosts the long-lived herdr TUI
  # client panes: without NSAppSleepDisabled macOS App Nap throttles the
  # occluded GUI app once the display is off/locked, stalling its socket
  # reads so the server queues frames for a client that never drains them
  # (contributing factor in the 2026-12-04 herdr server freeze).
  system.activationScripts.kittyAppNap.text = ''
    user_uid="$(id -u ${username})"
    launchctl asuser "$user_uid" sudo --user=${username} --set-home \
      /usr/bin/defaults write net.kovidgoyal.kitty NSAppSleepDisabled -bool true \
      || echo "WARNING: could not set kitty NSAppSleepDisabled" >&2
  '';

  system.activationScripts.ensureScreenshotDirectory.text = ''
    mkdir -p ${homeDir}/Pictures/Screenshots
    chown ${username}:staff ${homeDir}/Pictures ${homeDir}/Pictures/Screenshots 2>/dev/null || true
  '';

  system.activationScripts.refreshFunctionKeyMode.text = ''
    user_uid="$(id -u ${username})"
    launchctl asuser "$user_uid" sudo --user=${username} --set-home \
      /usr/bin/defaults write -g com.apple.keyboard.fnState -bool true \
      || echo "WARNING: could not set keyboard fnState" >&2

    if [ -n "$user_uid" ]; then
      for label in \
        org.pqrs.service.agent.Karabiner-Core-Service-rev2 \
        org.pqrs.service.agent.karabiner_console_user_server \
        org.pqrs.service.agent.Karabiner-Menu \
        org.pqrs.service.agent.Karabiner-NotificationWindow; do
        launchctl asuser "$user_uid" launchctl kickstart -k "gui/$user_uid/$label" 2>/dev/null || true
      done
    fi
  '';

  # nix-darwin only sources preActivation/extraActivation/postActivation;
  # the named scripts above are evaluated but never executed on their own.
  # Run them from postActivation (after Home Manager and app defaults).
  system.activationScripts.postActivation.text = lib.mkAfter ''
    ${config.system.activationScripts.kittyAppNap.text}
    ${config.system.activationScripts.ensureScreenshotDirectory.text}
    ${config.system.activationScripts.refreshFunctionKeyMode.text}
  '';
}
