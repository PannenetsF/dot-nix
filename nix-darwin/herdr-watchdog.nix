{ pkgs, config, homeDir, username, herdrPkg, ... }:
let
  # The script body is tracked standalone (./herdr-watchdog.sh) so the test
  # suite can execute it directly with mock seams. Substitute the two
  # absolute paths here; the script has no other Nix interpolations.
  watchdogScript = pkgs.writeShellScript "herdr-watchdog" (builtins.replaceStrings [
    "@HERDR_BIN@"
    "@TIMEOUT_BIN@"
  ] [
    "${herdrPkg}/bin/herdr"
    "${pkgs.coreutils}/bin/timeout"
  ] (builtins.readFile ./herdr-watchdog.sh));
in {
  launchd.user.agents.herdrWatchdog.serviceConfig = {
    Label = "org.nix-community.home.herdr-watchdog";
    Program = "${watchdogScript}";
    KeepAlive = true;
    RunAtLoad = true;
    StandardOutPath = "${homeDir}/Library/Logs/herdr-watchdog/watchdog.log";
    StandardErrorPath = "${homeDir}/Library/Logs/herdr-watchdog/watchdog.err.log";
  };

  system.activationScripts.herdrWatchdog.text = ''
    echo >&2 "herdr watchdog..."
    install -d -o ${username} -g staff "${homeDir}/Library/Logs/herdr-watchdog"
    install -d -o ${username} -g staff "${homeDir}/.local/state/herdr-watchdog"
    launchctl kickstart -k "gui/$(id -u ${username})/org.nix-community.home.herdr-watchdog" 2>/dev/null || true
  '';

  # Named activation scripts are not executed by this nix-darwin version.
  # extraActivation runs before userLaunchd, so the stdout/stderr log dir
  # exists when launchd opens the agent, and the kickstart restarts an
  # already-loaded agent on switch.
  system.activationScripts.extraActivation.text = ''
    ${config.system.activationScripts.herdrWatchdog.text}
  '';
}
