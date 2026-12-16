{ config, pkgs, lib, system ? pkgs.stdenv.hostPlatform.system, ... }:
let
  isDarwin = lib.hasSuffix "-darwin" system;
  isLinux = lib.hasSuffix "-linux" system;
  homeDir = config.home.homeDirectory;
  stateDir = "${homeDir}/.local/state/tailscale";
  socketPath = "${stateDir}/tailscaled.sock";
  statePath = "${stateDir}/tailscaled.state";
  envFile = "${homeDir}/.config/tailscale-user/env";
  sshdDir = "${homeDir}/.config/tailscale-user-sshd";

  # Unprivileged pubkey-only sshd for Linux hosts whose system sshd on port 22
  # is Kerberos/GSSAPI-only (unavailable off-VPN, from mobile, or over Tailscale
  # userspace loopback proxy). Listens on all interfaces on port 2222 by default
  # (override via TAILSCALE_USER_SSHD_LISTEN_ADDR), pubkey-only, and parked
  # unless authorized_keys exists.
  startTailscaleUserSshd = pkgs.writeShellScript "start-tailscale-user-sshd" ''
    set -eu
    dir="''${TAILSCALE_USER_SSHD_DIR:-${sshdDir}}"
    port="''${TAILSCALE_USER_SSHD_PORT:-2222}"
    listen_addr="''${TAILSCALE_USER_SSHD_LISTEN_ADDR:-}"
    auth_keys="$dir/authorized_keys"
    host_key="$dir/ssh_host_ed25519_key"
    cfg="$dir/sshd_config"
    pid_file="$dir/sshd.pid"

    mkdir -p "$dir"
    chmod 0700 "$dir"

    if [ ! -s "$auth_keys" ]; then
      echo "tailscale-user-sshd: $auth_keys missing or empty; exiting" >&2
      exit 0
    fi
    chmod 0600 "$auth_keys"

    if [ ! -f "$host_key" ]; then
      "${pkgs.openssh}/bin/ssh-keygen" -q -t ed25519 -N "" -f "$host_key"
      chmod 0600 "$host_key"
    fi

    {
      echo "Port $port"
      if [ -n "$listen_addr" ]; then
        echo "ListenAddress $listen_addr"
      else
        echo "AddressFamily any"
      fi
      cat <<EOF
HostKey $host_key
PidFile $pid_file
AuthorizedKeysFile $auth_keys
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
PermitRootLogin no
StrictModes yes
PerSourcePenalties no
Subsystem sftp internal-sftp
EOF
    } > "$cfg"
    chmod 0600 "$cfg"

    exec "${pkgs.openssh}/bin/sshd" -D -e -f "$cfg"
  '';

  # Fast dual-stack TCP reachability probe for OpenSSH `Match host X !exec`
  # primary->fallback rules (prefer direct intranet SSH; fall back to Tailscale
  # only when the direct TCP endpoint is unreachable).
  sshDirectProbe = pkgs.runCommand "ssh-direct-probe" {
    nativeBuildInputs = [ pkgs.stdenv.cc ];
  } ''
    mkdir -p "$out/bin"
    "$CC" -O2 -Wall -Wextra -Werror \
      ${../config/ssh/ssh-direct-probe.c} \
      -o "$out/bin/ssh-direct-probe"
  '';

  # Wrapper around `tailscale` pinned to the user-space tailscaled socket so
  # interactive shells, LaunchAgents, systemd units, and OpenSSH ProxyCommand
  # all talk to the same unprivileged daemon without passing --socket by hand.
  tailscaleUser = pkgs.writeShellScriptBin "tailscale-user" ''
    set -eu
    sock="''${TAILSCALE_USER_SOCKET:-${socketPath}}"
    exec "${pkgs.tailscale}/bin/tailscale" --socket="$sock" "$@"
  '';

  # Unprivileged user-space tailscaled launcher. Never creates a TUN/utun
  # interface or touches system routes/DNS (safe alongside corporate VPNs such
  # as SealSuite on macOS and non-root Linux dev hosts). Machine-local overrides
  # live in ~/.config/tailscale-user/env (never tracked in git).
  startTailscaledUser = pkgs.writeShellScript "start-tailscaled-user" ''
    set -eu
    state_dir="''${TAILSCALE_USER_STATE_DIR:-${stateDir}}"
    env_file="''${TAILSCALE_USER_ENV_FILE:-${envFile}}"

    mkdir -p "$state_dir"
    chmod 0700 "$state_dir" 2>/dev/null || true

    # Drop inherited HTTP(S)/ALL proxy env vars (e.g. systemd user corporate
    # proxies that tear down long-lived DERP tunnels); hosts that genuinely need
    # an outbound proxy can set it explicitly in ~/.config/tailscale-user/env.
    unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY

    if [ -f "$env_file" ]; then
      set -a
      . "$env_file"
      set +a
    fi

    sock="''${TAILSCALE_USER_SOCKET:-$state_dir/tailscaled.sock}"
    state="''${TAILSCALE_USER_STATE:-$state_dir/tailscaled.state}"
    socks5="''${TAILSCALED_SOCKS5_ADDR-127.0.0.1:1055}"
    http_proxy_listen="''${TAILSCALED_HTTP_PROXY_ADDR-127.0.0.1:1056}"

    set -- \
      --tun=userspace-networking \
      --state="$state" \
      --socket="$sock"

    if [ -n "$socks5" ]; then
      set -- "$@" --socks5-server="$socks5"
    fi
    if [ -n "$http_proxy_listen" ]; then
      set -- "$@" --outbound-http-proxy-listen="$http_proxy_listen"
    fi

    if [ -n "''${TAILSCALED_EXTRA_ARGS:-}" ]; then
      # Intentional word-splitting for operator-supplied extra flags.
      # shellcheck disable=SC2086
      set -- "$@" $TAILSCALED_EXTRA_ARGS
    fi

    exec "${pkgs.tailscale}/bin/tailscaled" "$@"
  '';
in {
  home.packages = [
    pkgs.tailscale
    tailscaleUser
    sshDirectProbe
  ];

  # Stable ~/.local/bin paths so OpenSSH Match exec / ProxyCommand work even
  # when invoked from bare-PATH contexts (LaunchAgents, herdr, Ovis, Rex.app).
  home.file = {
    ".local/bin/tailscale-user" = {
      source = "${tailscaleUser}/bin/tailscale-user";
      force = true;
    };
    ".local/bin/ssh-direct-probe" = {
      source = "${sshDirectProbe}/bin/ssh-direct-probe";
      force = true;
    };
  };

  home.activation.ensureTailscaleUserDirs =
    lib.hm.dag.entryBefore [ "linkGeneration" ] ''
      mkdir -p "${stateDir}"
      chmod 0700 "${stateDir}" 2>/dev/null || true
      ${lib.optionalString isDarwin ''
        mkdir -p "${homeDir}/Library/Logs/tailscaled-user"
      ''}
    '';

  launchd.agents.tailscaled-user = lib.mkIf isDarwin {
    enable = true;
    config = {
      ProgramArguments = [ "${startTailscaledUser}" ];
      KeepAlive = true;
      RunAtLoad = true;
      ThrottleInterval = 10;
      StandardOutPath = "${homeDir}/Library/Logs/tailscaled-user/tailscaled.out.log";
      StandardErrorPath = "${homeDir}/Library/Logs/tailscaled-user/tailscaled.err.log";
    };
  };

  systemd.user.services = lib.mkIf isLinux {
    tailscaled-user = {
      Unit = {
        Description = "User-space Tailscale daemon (no root, no TUN)";
        After = [ "network-online.target" ];
      };
      Service = {
        ExecStart = "${startTailscaledUser}";
        Restart = "on-failure";
        RestartSec = "5s";
      };
      Install = {
        WantedBy = [ "default.target" ];
      };
    };

    tailscale-user-sshd = {
      Unit = {
        Description = "Pubkey-only user sshd for direct intranet and Tailscale access (port 2222)";
        After = [ "tailscaled-user.service" ];
        ConditionPathExists = "%h/.config/tailscale-user-sshd/authorized_keys";
      };
      Service = {
        ExecStart = "${startTailscaleUserSshd}";
        Restart = "on-failure";
        RestartSec = "5s";
      };
      Install = {
        WantedBy = [ "default.target" ];
      };
    };
  };
}
