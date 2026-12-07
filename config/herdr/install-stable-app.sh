#!/usr/bin/env bash
# Keep a fixed-path, stable-code-identity copy of Herdr for macOS TCC grants.
#
# The Nix binary is ad-hoc signed with a cdhash-only designated requirement and
# lives under a generation-specific /nix/store path. A TCC grant for that file
# therefore stops matching after every upgrade. Signing a copy at a fixed path
# with a persistent local code-signing certificate gives every build the same
# designated requirement:
#
#   identifier "local.herdr.stable" and certificate leaf = H"..."
#
# The certificate is created once in the login keychain. Replacing the app
# binary does not change that requirement, so Accessibility / FDA / Screen
# Recording decisions survive Herdr upgrades. This does NOT grant any TCC
# service by itself: the user still approves Herdr.app once in System Settings.

set -euo pipefail

APP_DIR="${HERDR_STABLE_APP:-$HOME/Applications/Herdr.app}"
BUNDLE_ID="${HERDR_BUNDLE_ID:-local.herdr.stable}"
IDENTITY="${HERDR_SIGNING_IDENTITY:-Herdr Local Code Signing}"
CODESIGN="${HERDR_CODESIGN:-/usr/bin/codesign}"
SECURITY="${HERDR_SECURITY:-/usr/bin/security}"
OPENSSL="${HERDR_OPENSSL:-openssl}"
LSREGISTER="${HERDR_LSREGISTER:-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}"

WORKDIR=""
cleanup() {
  if [ -n "$WORKDIR" ] && [ -d "$WORKDIR" ]; then
    rm -rf "$WORKDIR"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: install-stable-app.sh [install|ensure-identity|status]

install         create the signing identity if needed, copy and sign Herdr at
                HERDR_STABLE_APP (default: ~/Applications/Herdr.app)
ensure-identity only create/import the persistent signing certificate
status          show the installed app's designated requirement

Required for install:
  HERDR_SOURCE_CLI  path to the raw Mach-O Herdr binary from Nix

Optional environment:
  HERDR_STABLE_APP, HERDR_BUNDLE_ID, HERDR_SIGNING_IDENTITY,
  HERDR_OPENSSL, HERDR_CODESIGN, HERDR_SECURITY
EOF
}

identity_exists() {
  "$SECURITY" find-identity -p codesigning 2>/dev/null \
    | grep -F "\"$IDENTITY\"" >/dev/null 2>&1
}

ensure_identity() {
  if identity_exists; then
    echo "signing identity present: $IDENTITY" >&2
    return 0
  fi

  if ! command -v "$OPENSSL" >/dev/null 2>&1; then
    echo "ERROR: openssl is required to create the one-time Herdr signing identity" >&2
    return 1
  fi

  WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/herdr-signing.XXXXXX")"
  local key="$WORKDIR/signing-key.pem"
  local cert="$WORKDIR/signing-cert.pem"
  local p12="$WORKDIR/signing-identity.p12"
  # This password only protects a temporary PKCS#12 file that is deleted on
  # exit. The imported identity is protected by the login keychain instead.
  local p12_pass="herdr-temporary-export"

  echo "creating one-time local code-signing identity: $IDENTITY" >&2
  "$OPENSSL" req -x509 -newkey rsa:2048 -nodes \
    -keyout "$key" -out "$cert" -days 3650 \
    -subj "/CN=$IDENTITY" \
    -addext "basicConstraints=critical,CA:FALSE" \
    -addext "keyUsage=critical,digitalSignature" \
    -addext "extendedKeyUsage=codeSigning" >/dev/null 2>&1

  # OpenSSL 3's modern PKCS#12 defaults are not accepted by macOS securityd on
  # every supported release. -legacy is the compatible export; fall back for
  # builds where that flag was removed.
  if ! "$OPENSSL" pkcs12 -export -legacy \
      -out "$p12" -inkey "$key" -in "$cert" \
      -passout "pass:$p12_pass" >/dev/null 2>&1; then
    "$OPENSSL" pkcs12 -export \
      -out "$p12" -inkey "$key" -in "$cert" \
      -passout "pass:$p12_pass" >/dev/null 2>&1
  fi

  # Import into the default (login) keychain. -T lets /usr/bin/codesign use
  # the private key without a separate ACL confirmation.
  "$SECURITY" import "$p12" -P "$p12_pass" -T /usr/bin/codesign >/dev/null

  if ! identity_exists; then
    echo "ERROR: identity import finished but '$IDENTITY' is still not visible" >&2
    echo "       unlock the login keychain and retry from a GUI terminal" >&2
    return 1
  fi
  echo "created signing identity: $IDENTITY" >&2
}

source_cli() {
  local src="${HERDR_SOURCE_CLI:-${HERDR_CLI:-}}"
  if [ -z "$src" ]; then
    src="$(command -v herdr || true)"
  fi
  if [ -z "$src" ] || [ ! -f "$src" ] || [ ! -x "$src" ]; then
    echo "ERROR: set HERDR_SOURCE_CLI to the raw Nix herdr binary (got '$src')" >&2
    return 1
  fi
  if command -v file >/dev/null 2>&1; then
    if ! file "$src" | grep -q 'Mach-O'; then
      echo "ERROR: $src is not a Mach-O binary (likely the Nix wrapper);" >&2
      echo "       set HERDR_SOURCE_CLI to the raw ${HERDR_SOURCE_PKG:-herdr} package binary" >&2
      return 1
    fi
  fi
  printf '%s\n' "$src"
}

write_info_plist() {
  local contents="$APP_DIR/Contents"
  mkdir -p "$contents/MacOS"
  cat >"$contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Herdr</string>
  <key>CFBundleExecutable</key>
  <string>herdr</string>
  <key>CFBundleIdentifier</key>
  <string>$BUNDLE_ID</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Herdr</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
</dict>
</plist>
EOF
}

install_app() {
  ensure_identity
  local src
  src="$(source_cli)"
  local macos_dir="$APP_DIR/Contents/MacOS"
  local staged="$macos_dir/.herdr.new.$$"

  write_info_plist
  # Stage and sign the new executable before the atomic rename. A failed
  # codesign therefore leaves the previous working app untouched.
  cp "$src" "$staged"
  chmod 0755 "$staged"
  if ! "$CODESIGN" --force --sign "$IDENTITY" \
      --identifier "$BUNDLE_ID" --timestamp=none "$staged"; then
    rm -f "$staged"
    echo "ERROR: codesign failed; unlock the login keychain or click Always Allow" >&2
    return 1
  fi

  local requirement
  requirement="$("$CODESIGN" -d -r- "$staged" 2>&1 \
    | grep '^designated =>' | tail -1 | sed 's/^designated => //')"
  case "$requirement" in
    *"identifier \"$BUNDLE_ID\""*"certificate leaf = H"*) ;;
    *)
      rm -f "$staged"
      echo "ERROR: unexpected designated requirement: $requirement" >&2
      return 1
      ;;
  esac

  mv -f "$staged" "$macos_dir/herdr"

  # Seal the bundle too. Failure here does not invalidate the executable's
  # stable requirement, so keep the app installed and report a warning.
  if ! "$CODESIGN" --force --sign "$IDENTITY" \
      --identifier "$BUNDLE_ID" --timestamp=none "$APP_DIR" >/dev/null 2>&1; then
    echo "WARNING: bundle seal failed; executable is signed and installed" >&2
  fi

  if [ -x "$LSREGISTER" ]; then
    "$LSREGISTER" -f "$APP_DIR" >/dev/null 2>&1 || true
  fi

  echo "installed: $APP_DIR" >&2
  echo "requirement: $requirement" >&2
}

show_status() {
  if identity_exists; then
    echo "identity: $IDENTITY (present)"
  else
    echo "identity: $IDENTITY (missing)"
  fi
  local bin="$APP_DIR/Contents/MacOS/herdr"
  if [ -x "$bin" ]; then
    echo "app: $APP_DIR"
    "$CODESIGN" -d -r- "$bin" 2>&1 | grep -E '^(Executable=|# designated =>)' || true
  else
    echo "app: $APP_DIR (not installed)"
  fi
}

case "${1:-install}" in
  install) install_app ;;
  ensure-identity) ensure_identity ;;
  status) show_status ;;
  -h|--help|help) usage ;;
  *) usage >&2; exit 2 ;;
esac
