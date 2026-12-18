#!/bin/bash
# Build the Mac installer, NOLGIA-for-Adobe-<version>.pkg, from the signed .zxp.
# Runs on macOS (pkgbuild, productbuild). The version is the .zxp's own
# ExtensionBundleVersion.
#
#   installer/mac/build-pkg.sh dist/nolgia-adobe-0.3.1.zxp dist
#
# Signing, when its settings are there (installer/README.md):
#   MAC_INSTALLER_IDENTITY   "Developer ID Installer: <name> (<team>)", in the keychain
#   APPLE_ID, APPLE_TEAM_ID, APPLE_APP_PASSWORD   notarize and staple as well
# Without them the package is unsigned and macOS asks the person to allow it once.
set -euo pipefail

ZXP="${1:?the signed .zxp}"
OUT="${2:?the output folder}"
HERE="$(cd "$(dirname "$0")" && pwd)"

VERSION="$(unzip -p "$ZXP" CSXS/manifest.xml | sed -n 's/.*ExtensionBundleVersion="\([^"]*\)".*/\1/p' | head -1)"
if [ -z "$VERSION" ]; then
  echo "no ExtensionBundleVersion in $ZXP" >&2
  exit 1
fi
unzip -l "$ZXP" META-INF/signatures.xml >/dev/null || { echo "$ZXP is not signed" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/scripts" "$WORK/resources" "$OUT"
cp "$HERE/scripts/postinstall" "$WORK/scripts/postinstall"
chmod 755 "$WORK/scripts/postinstall"
cp "$ZXP" "$WORK/scripts/nolgia-adobe.zxp"
for f in welcome.html conclusion.html; do
  sed "s/@VERSION@/$VERSION/g" "$HERE/resources/$f" > "$WORK/resources/$f"
done
sed "s/@VERSION@/$VERSION/g" "$HERE/distribution.xml" > "$WORK/distribution.xml"

pkgbuild --nopayload --scripts "$WORK/scripts" --identifier ai.nolgia.adobe.installer \
  --version "$VERSION" "$WORK/core.pkg"

PKG="$OUT/NOLGIA-for-Adobe-$VERSION.pkg"
productbuild --distribution "$WORK/distribution.xml" --resources "$WORK/resources" \
  --package-path "$WORK" "$WORK/unsigned.pkg"

if [ -n "${MAC_INSTALLER_IDENTITY:-}" ]; then
  productsign --sign "$MAC_INSTALLER_IDENTITY" "$WORK/unsigned.pkg" "$PKG"
  pkgutil --check-signature "$PKG"
  if [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ] && [ -n "${APPLE_APP_PASSWORD:-}" ]; then
    xcrun notarytool submit "$PKG" --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" \
      --password "$APPLE_APP_PASSWORD" --wait
    xcrun stapler staple "$PKG"
    echo "signed, notarized and stapled"
  else
    echo "signed, not notarized (no Apple ID settings)"
  fi
else
  cp "$WORK/unsigned.pkg" "$PKG"
  echo "unsigned (no MAC_INSTALLER_IDENTITY)"
fi
echo "$PKG"
