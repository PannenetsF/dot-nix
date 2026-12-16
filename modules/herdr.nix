{ config, lib, herdrPkg, ... }: {
  home.packages = [ herdrPkg ];

  home.activation.herdrPlugins = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    # The Rust plugin binaries live under ~/.local/bin, which a non-login
    # activation shell does not always have. ~/.cargo/bin is needed because the
    # pinned herdr-projects fork ships no release assets: `plugin install`
    # builds it with the per-user rustup toolchain (no cargo in the nix host
    # package set by design). The personal Herdr package is pinned explicitly
    # via HERDR_CLI and also prepended to PATH.
    export PATH="${herdrPkg}/bin:${config.home.profileDirectory}/bin:$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
    HERDR_CLI="${herdrPkg}/bin/herdr" \
      HERDR_TEMPLATE=${../config/herdr/config.toml} \
      HERDR_CONVERGE_CONFIG=${../config/herdr/converge-config.py} \
      HERDR_AGENT_INTEGRATIONS="claude codex" \
      HERDR_SIDEBAR_INSTALLER=${../config/herdr/install-sidebar-policy.cjs} \
      HERDR_SIDEBAR_POLICY=${../config/herdr/sidebar-policy.cjs} \
      HERDR_PORTAL_POLICY=${../config/herdr/portal-policy.py} \
      HERDR_REPO_LIST_INSTALLER=${
        ../config/herdr/install-projects-repo-list.cjs
      } \
      HERDR_REPO_LIST_PATCH=${../patches/herdr-projects-multiline-repos.patch} \
      bash ${../install-herdr-plugins.sh}
  '';
}
