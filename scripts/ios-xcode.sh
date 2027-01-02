#!/usr/bin/env bash
# ios-xcode.sh VERSION: build the rest of this GitHub Actions job with Xcode VERSION, as the runner
# image installs it (/Applications/Xcode_VERSION.app), by selecting it for the whole machine: the
# Tauri CLI starts xcodebuild without DEVELOPER_DIR, so setting that would not reach the app's build.
# App Store Connect refuses an app built with an iOS SDK older than MIN_SDK, and the image's
# default Xcode can be older, so the workflows name the one they build with. Fails, naming the
# Xcodes the runner has, when VERSION isn't installed, reports another version, or ships an older
# iOS SDK. YOKE_XCODE_APPS stands in for /Applications in tests.
set -euo pipefail

MIN_SDK=26
want=${1:?usage: ios-xcode.sh VERSION}
apps=${YOKE_XCODE_APPS:-/Applications}
app="$apps/Xcode_$want.app"
dev="$app/Contents/Developer"

if [ ! -x "$dev/usr/bin/xcodebuild" ]; then
  echo "ios-xcode: Xcode $want isn't on this runner ($app is missing). It has:" >&2
  found=$(ls -d "$apps"/Xcode*.app 2>/dev/null || true)
  echo "${found:-  no Xcode at all}" >&2
  echo "ios-xcode: App Store Connect takes only apps built with the iOS $MIN_SDK SDK or later: use a runner image with Xcode $want, or name one it has in the workflow." >&2
  exit 1
fi

version=$("$dev/usr/bin/xcodebuild" -version | sed -n '1s/^Xcode //p')
sdk=$("$dev/usr/bin/xcodebuild" -version -sdk iphoneos SDKVersion)
if [ "$version" != "$want" ]; then
  echo "ios-xcode: $app reports Xcode '$version', not $want" >&2
  exit 1
fi
major=${sdk%%.*}
case $major in
  "" | *[!0-9]*)
    echo "ios-xcode: $app reports no iOS SDK version ('$sdk')" >&2
    exit 1
    ;;
esac
if [ "$major" -lt "$MIN_SDK" ]; then
  echo "ios-xcode: $app's iOS SDK is $sdk; App Store Connect needs $MIN_SDK or later" >&2
  exit 1
fi

sudo xcode-select -s "$dev"
echo "Xcode $version with the iOS $sdk SDK ($dev)"
