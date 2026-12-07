#!/usr/bin/env bash
# Stubbed tests for config/herdr/install-stable-app.sh. No real keychain or
# codesign identity is touched; /bin/ls is only a convenient Mach-O source.
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "skip: stable Herdr.app signing is macOS-only"
  exit 0
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/herdr-stable-app-test.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"

cat >"$tmp/bin/security" <<'EOF'
#!/usr/bin/env bash
# The signing identity already exists, so the installer never creates/imports
# a real certificate in this test.
printf '  1) ABCDEF123456 "Herdr Local Code Signing"\n'
EOF

cat >"$tmp/bin/codesign" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = "-d" ]; then
  for last; do :; done
  printf 'Executable=%s\n' "$last"
  printf 'designated => identifier "local.herdr.stable" and certificate leaf = H"abc123"\n'
  exit 0
fi
exit 0
EOF

cat >"$tmp/bin/codesign-fail" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "-d" ]; then
  exit 1
fi
echo "stub: codesign refused keychain access" >&2
exit 1
EOF

chmod +x "$tmp/bin/security" "$tmp/bin/codesign" "$tmp/bin/codesign-fail"

app="$tmp/Herdr.app"
run_install() {
  local codesign="$1"
  local source="$2"
  HERDR_STABLE_APP="$app" \
  HERDR_SOURCE_CLI="$source" \
  HERDR_SECURITY="$tmp/bin/security" \
  HERDR_CODESIGN="$codesign" \
  HERDR_LSREGISTER="$tmp/bin/lsregister-absent" \
    bash config/herdr/install-stable-app.sh install
}

run_install "$tmp/bin/codesign" /bin/ls >"$tmp/install.out" 2>"$tmp/install.err"

[ -x "$app/Contents/MacOS/herdr" ] || { echo "FAIL: herdr executable missing"; exit 1; }
grep -q '<string>local.herdr.stable</string>' "$app/Contents/Info.plist" \
  || { echo "FAIL: bundle id missing from Info.plist"; exit 1; }
grep -q 'identifier "local.herdr.stable" and certificate leaf' "$tmp/install.err" \
  || { echo "FAIL: stable requirement not reported"; cat "$tmp/install.err"; exit 1; }

# Re-running is idempotent and keeps the same fixed bundle identity.
run_install "$tmp/bin/codesign" /bin/ls >/dev/null 2>"$tmp/reinstall.err"
grep -q 'identifier "local.herdr.stable" and certificate leaf' "$tmp/reinstall.err" \
  || { echo "FAIL: reinstall lost the requirement"; exit 1; }

# A failed refresh must not replace the last good executable.
cp "$app/Contents/MacOS/herdr" "$tmp/last-good"
if run_install "$tmp/bin/codesign-fail" /bin/echo >/dev/null 2>"$tmp/fail.err"; then
  echo "FAIL: failing codesign unexpectedly returned success"
  exit 1
fi
cmp -s "$tmp/last-good" "$app/Contents/MacOS/herdr" \
  || { echo "FAIL: failed refresh replaced the working executable"; exit 1; }

# A shell-script wrapper is not accepted as the raw source.
cat >"$tmp/wrapper.sh" <<'EOF'
#!/bin/sh
exec /bin/ls "$@"
EOF
chmod +x "$tmp/wrapper.sh"
if HERDR_STABLE_APP="$tmp/other.app" \
   HERDR_SOURCE_CLI="$tmp/wrapper.sh" \
   HERDR_SECURITY="$tmp/bin/security" \
   HERDR_CODESIGN="$tmp/bin/codesign" \
     bash config/herdr/install-stable-app.sh install >/dev/null 2>&1; then
  echo "FAIL: wrapper script accepted as raw Mach-O source"
  exit 1
fi

echo "herdr stable app test OK"
