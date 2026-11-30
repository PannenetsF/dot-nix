# Single source of truth for the personal TRAE-enabled Herdr pin.
#
# Upstream Herdr is herdrdev/herdr; the personal fork PannenetsF/herdr adds the
# reviewed experimental traex/traecli agent integration on top of upstream
# master. Its Cargo version stays 0.9.5, so releases carry personal
# pre-release tags of the form v0.9.5-traex.N (not upstream stable versions).
#
# Two consumption modes, selected per system in ./default.nix:
#   1. published per-platform release binaries (bare, static on Linux musl),
#      keyed by Nix system in releaseAssets;
#   2. a Nix source build (./source.nix), used for systems without a published
#      asset (x86_64-apple-darwin, which the release workflow does not build).
#
# Bump procedure when the release thread (t-0019) publishes a new tag:
#   - move `tag` (and every releaseAssets entry) to the new tag;
#   - refresh srcHash: nix-prefetch-url --unpack the GitHub tag archive and
#     convert with `nix hash to-sri` (this is the unpacked NAR hash, NOT the
#     flat tarball checksum printed in the release notes);
#   - refresh cargoHash by building ./source.nix once and copying the hash Nix
#     reports in the mismatch error (the zig dependency hash only changes when
#     vendor/libghostty-vt/build.zig.zon changes);
#   - fill each released asset's hash in releaseAssets via
#     `nix-prefetch-url --type sha256 <asset URL>` then `nix hash to-sri`
#     (fetchurl hashes the bare file, so the flat release SHA256 converts
#     directly);
#   - sync AGENTS.md and tests/herdr_package_test.sh.
{
  owner = "PannenetsF";
  repo = "herdr";

  # Pinned to the cross-platform GitHub Release coordinated by release thread
  # t-0019 (prerelease). All three release assets and the source archive were
  # independently re-fetched and hash-verified before pinning.
  tag = "v0.9.5-traex.7";

  # NAR hash (SRI) of the unpacked GitHub tag source archive; computed via
  # nix-prefetch-url --unpack on the tag tarball. The release notes' flat
  # tarball SHA256 is a different hash and must not be used here.
  srcHash = "sha256-jWoBSg0FkEyiRXzzIyD7OqRdCYn54GX6wbqSzo3k7dI=";

  # cargoHash covers Cargo.lock/crates.io deps (the cargo vendor staging
  # output). The fork adds signal-hook and toml_edit over upstream 0.9.5, so it
  # differs from nixpkgs' official herdr. The vendored tree is plain source and
  # therefore platform-independent: this one hash serves both the unstable
  # (aarch64-darwin/Linux) and nixos-26.05 (x86_64-darwin) package sets.
  # Cargo.lock is unchanged from v0.9.5-traex.4 through traex.7 (only UI and
  # CI changes landed after the dependency set was established).
  cargoHash = "sha256-hppCIcIEAbefGYz1PgHmGuwCcnsr5iS9WtjTA+gCI2M=";

  # vendor/libghostty-vt/build.zig.zon is unchanged from upstream 0.9.5, so the
  # zig dependency set hash is identical to nixpkgs-unstable's herdr recipe.
  zigDepsHash = "sha256-Cy0DdSvce+fhOFIfxHMQGF2b2j16UkS27UpGbfC42XI=";

  # Per-system published release binaries; systems absent from this map build
  # from source. Asset naming mirrors the upstream release workflow:
  #   herdr-macos-aarch64, herdr-linux-x86_64, herdr-linux-aarch64
  # (bare uncompressed binaries, Linux builds statically linked against musl).
  # x86_64-darwin has no release asset and therefore uses the source build.
  releaseAssets = {
    "aarch64-darwin" = {
      asset = "herdr-macos-aarch64";
      hash = "sha256-aTP3lePO30HzaLPBWR8wOVoA0jFVFhUq8XH7tOsove4=";
    };
    "x86_64-linux" = {
      asset = "herdr-linux-x86_64";
      hash = "sha256-EVNMjBVuE0L8JaK5/Ko7EQDj6cTk307lYHqCx3Lwdoc=";
    };
    "aarch64-linux" = {
      asset = "herdr-linux-aarch64";
      hash = "sha256-77Oz8pEfWGzS6C4Y7Les4YuvsPCxQqn0twYVWTahjpo=";
    };
  };
}
