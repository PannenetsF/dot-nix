{ lib, pkgs, username, homeDir, ... }: {
  environment.systemPackages = [ pkgs.duti ];

  system.activationScripts.postActivation.text = lib.mkAfter ''
    write_user_default() {
      launchctl asuser "$(id -u ${username})" sudo --user=${username} -- defaults write "$@"
    }

    echo >&2 "app defaults..."
    write_user_default com.raycast.macos onboardingCompleted -bool true
    write_user_default com.raycast.macos onboarding_setupAlias -bool true
    write_user_default com.raycast.macos onboarding_setupHotkey -bool true
    write_user_default com.raycast.macos raycastPreferredWindowMode -string compact
    write_user_default com.raycast.macos raycastShouldFollowSystemAppearance -bool true
    write_user_default com.raycast.macos showGettingStartedLink -bool false
    write_user_default com.raycast.macos useHyperKeyIcon -bool false
    write_user_default com.raycast.macos onboardingSkipped -bool true
    write_user_default com.raycast.macos onboarding_showTasksProgress -bool true
    write_user_default com.raycast.macos alwaysAllowCommandDeeplinking -dict-add builtin_command_createQuicklink -bool true
    write_user_default com.raycast.macos "permissions.folders.read:${homeDir}/Desktop" -bool true
    write_user_default com.raycast.macos "permissions.folders.read:${homeDir}/Documents" -bool true
    write_user_default com.raycast.macos "permissions.folders.read:${homeDir}/Downloads" -bool true
    write_user_default com.raycast.macos "permissions.folders.read:cloudStorage" -bool true

    maccy_plist="${homeDir}/Library/Preferences/org.p0deje.Maccy.plist"
    install -d -o ${username} -g staff "${homeDir}/Library/Preferences"
    if [ ! -e "$maccy_plist" ]; then
      printf '%s\n' \
        '<?xml version="1.0" encoding="UTF-8"?>' \
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' \
        '<plist version="1.0"><dict/></plist>' > "$maccy_plist"
    fi
    set_maccy_default() {
      key="$1"
      type="$2"
      value="$3"
      /usr/libexec/PlistBuddy -c "Set :$key $value" "$maccy_plist" 2>/dev/null \
        || /usr/libexec/PlistBuddy -c "Add :$key $type $value" "$maccy_plist"
    }
    set_maccy_default historySize integer 200
    set_maccy_default pasteByDefault bool true
    set_maccy_default popupPosition string statusItem
    set_maccy_default removeFormattingByDefault bool false
    set_maccy_default searchMode string fuzzy
    set_maccy_default showInStatusBar bool true
    chown ${username}:staff "$maccy_plist"
    launchctl asuser "$(id -u ${username})" sudo --user=${username} -- killall cfprefsd 2>/dev/null || true

    write_user_default com.Snipaste SUEnableAutomaticChecks -bool false

    # Work around macOS 27.x AppKit NSToolTipManager bug: when a menu-bar
    # NSStatusItem misses mouseExited: (e.g. auto-hidden menu bar / dual
    # displays), _currentDisplayedNormalToolTip stays set and periodic
    # setToolTip: updates call displayToolTip: at the global cursor position.
    # Suppress tooltips on periodic-updating status-bar apps via a huge delay.
    write_user_default com.whatpulse.mac NSInitialToolTipDelay -int 99999999
    write_user_default kaboo-cli NSInitialToolTipDelay -int 99999999

    # Default app handlers
    if command -v duti >/dev/null 2>&1; then
      echo >&2 "default applications..."
      launchctl asuser "$(id -u ${username})" sudo -u ${username} duti -s org.mozilla.firefox http all || true
      launchctl asuser "$(id -u ${username})" sudo -u ${username} duti -s org.mozilla.firefox https all || true
      # com.adobe.pdf is the effective PDF UTI on this host: public.pdf is not
      # present in its LaunchServices database, so duti rejects it.
      launchctl asuser "$(id -u ${username})" sudo -u ${username} duti -s net.sourceforge.skim-app.skim com.adobe.pdf all || true
      launchctl asuser "$(id -u ${username})" sudo -u ${username} duti -s com.microsoft.VSCode public.plain-text all || true
      launchctl asuser "$(id -u ${username})" sudo -u ${username} duti -s com.microsoft.VSCode public.source-code all || true
    fi
  '';
}
