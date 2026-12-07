{ config, pkgsUnstable, system, username, homeDir, herdrPkg, ... }: {
  imports = [
    ./app-defaults.nix
    ./gui-apps.nix
    ./herdr.nix
    ./herdr-remote.nix
    ./herdr-watchdog.nix
    ./homebrew.nix
    ./macos-defaults.nix
    ./window-manager.nix
  ];

  system.stateVersion = 6;
  system.primaryUser = username;

  users.users.${username}.home = homeDir;

  # Determinate Nix Installer manages the Nix daemon itself. Let it own the Nix
  # installation so nix-darwin does not conflict with Determinate's daemon.
  nix.enable = false;
  nixpkgs.config.allowUnfree = true;

  # Use Touch ID for sudo on local interactive sessions. Reattach keeps the
  # prompt working from terminal multiplexers such as tmux and screen.
  security.pam.services.sudo_local.touchIdAuth = true;
  security.pam.services.sudo_local.reattach = true;

  # Home Manager owns the user zsh setup and initializes completion.
  # Avoid a second system-wide compinit from /etc/zshrc.
  programs.zsh.enableCompletion = false;
  programs.zsh.enableBashCompletion = false;

  services.openssh.enable = true;
  networking.wakeOnLan.enable = true;

  # Always-on machine: the Ovis reverse SSH tunnel and herdr server must stay
  # reachable overnight on BOTH AC and battery. `-a` replaces the old AC-only
  # (`-c`) line, which left battery disksleep=10 and standby=1. Idle-sleep=0
  # does NOT stop lid-close Clamshell Sleep on battery (65 maintenance-sleep
  # cycles observed 2026-12-04 16:39-18:08); only `disablesleep 1` sets
  # SleepDisabled so the lid close event cannot sleep the system either.
  system.activationScripts.alwaysOnPowerAvailability.text = ''
    echo "configuring always-on power (no sleep on AC or battery)..." >&2
    # SleepDisabled first: this is the setting that actually stops
    # lid-close Clamshell Sleep on battery. Keep the remaining timers
    # non-fatal so one unsupported pmset key cannot abort activation
    # before the watchdog agent is installed.
    pmset -a disablesleep 1 || echo "WARNING: pmset disablesleep failed" >&2
    pmset -a sleep 0 displaysleep 0 disksleep 0 womp 1 tcpkeepalive 1 ttyskeepawake 1 standby 0 powernap 1 \
      || echo "WARNING: some pmset timer settings were rejected" >&2
  '';

  # nix-darwin only sources preActivation/extraActivation/postActivation;
  # arbitrary named activationScripts entries evaluate but never run. Hook
  # the power body into extraActivation (before launchd/userLaunchd).
  system.activationScripts.extraActivation.text = ''
    ${config.system.activationScripts.alwaysOnPowerAvailability.text}
  '';

  # Belt-and-suspenders alongside disablesleep: holds PreventSystemSleep while
  # the machine is on AC, so a pmset preference reset after an OS update still
  # leaves an active assertion until the next darwin switch re-converges.
  launchd.daemons.acPowerCaffeinate = {
    command = "/usr/bin/caffeinate -s";
    serviceConfig = {
      KeepAlive = true;
      RunAtLoad = true;
    };
  };

  system.activationScripts.remoteManagementCurtainMode.text = ''
    echo "configuring Remote Management for curtain mode..." >&2
    defaults write /Library/Preferences/com.apple.RemoteManagement ARD_AllLocalUsers -bool false
    defaults write /Library/Preferences/com.apple.RemoteManagement ARD_AllLocalUsersPrivs -int 0
    defaults write /Library/Preferences/com.apple.RemoteManagement LoadRemoteManagementMenuExtra -bool false
    defaults write /Library/Preferences/com.apple.RemoteManagement ScreenSharingReqPermEnabled -bool false
    defaults write /Library/Preferences/com.apple.RemoteManagement VNCLegacyConnectionsEnabled -bool false
    dscl . -create /Users/${username} naprivs -1073741569
    launchctl enable system/com.apple.screensharing
    launchctl load -wF /System/Library/LaunchDaemons/com.apple.screensharing.plist >/dev/null 2>&1 || true
    launchctl kickstart -k system/com.apple.screensharing >/dev/null 2>&1 || true
  '';

  home-manager = {
    useGlobalPkgs = true;
    useUserPackages = true;
    backupFileExtension = "backup";
    extraSpecialArgs = {
      inherit pkgsUnstable system username homeDir herdrPkg;
      isHost = true;
      isDocker = false;
    };
    users.${username} = import ../home.nix;
  };
}
