#!/usr/bin/env bash
# Tests for scripts/ios-xcode.sh against fake Xcode folders: each has an xcodebuild stand-in that
# prints the version and iOS SDK it was made with.
# Run: bash scripts/tests/ios-xcode.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

failures=0
check() { # name expected-substring actual
  case "$3" in *"$2"*) echo "ok   $1" ;; *) echo "FAIL $1: expected [$2] in [$3]"; failures=$((failures + 1)) ;; esac
}
refute() { # name unexpected-substring actual
  case "$3" in *"$2"*) echo "FAIL $1: [$2] in [$3]"; failures=$((failures + 1)) ;; *) echo "ok   $1" ;; esac
}
# xcode DIR NAME VERSION SDK: a fake DIR/Xcode_NAME.app whose xcodebuild reports VERSION and SDK.
xcode() {
  local bin="$1/Xcode_$2.app/Contents/Developer/usr/bin"
  mkdir -p "$bin"
  cat >"$bin/xcodebuild" <<EOF
#!/usr/bin/env bash
case "\$*" in
  "-version -sdk iphoneos SDKVersion") echo "$4" ;;
  "-version") printf 'Xcode %s\nBuild version 17C529\n' "$3" ;;
  *) exit 64 ;;
esac
EOF
  chmod +x "$bin/xcodebuild"
}
# A fake sudo records what it was asked to run, so the test never changes this machine's Xcode.
mkdir -p "$tmp/bin"
printf '#!/usr/bin/env bash\necho "$*" >>"%s/sudo"\n' "$tmp" >"$tmp/bin/sudo"
chmod +x "$tmp/bin/sudo"
# run DIR VERSION: the script against apps folder DIR; prints its output and, last, its exit
# status and what it ran with sudo.
run() {
  : >"$tmp/sudo"
  local out status
  out=$(PATH="$tmp/bin:$PATH" YOKE_XCODE_APPS="$1" bash scripts/ios-xcode.sh "$2" 2>&1)
  status=$?
  printf '%s\nstatus=%s\nsudo=%s\n' "$out" "$status" "$(cat "$tmp/sudo")"
}

apps="$tmp/Applications"
xcode "$apps" 16.4 16.4 18.5
xcode "$apps" 26.3 26.3 26.2

out=$(run "$apps" 26.3)
check "the named Xcode is selected machine-wide" "sudo=xcode-select -s $apps/Xcode_26.3.app/Contents/Developer" "$out"
check "and its version and SDK are printed" "Xcode 26.3 with the iOS 26.2 SDK" "$out"
check "and it succeeds" "status=0" "$out"

out=$(run "$apps" 26.4)
check "a missing Xcode fails" "status=1" "$out"
check "and says which it wanted" "Xcode 26.4 isn't on this runner" "$out"
check "and lists the ones the runner has" "$apps/Xcode_16.4.app" "$out"
check "and why the version matters" "iOS 26 SDK or later" "$out"
refute "and selects nothing" "xcode-select" "$out"

out=$(run "$tmp/none" 26.3)
check "a runner with no Xcode says so" "no Xcode at all" "$out"

xcode "$tmp/wrong" 26.3 26.1 26.1
out=$(run "$tmp/wrong" 26.3)
check "an Xcode reporting another version fails" "reports Xcode '26.1', not 26.3" "$out"
check "and exits 1" "status=1" "$out"

xcode "$tmp/old" 16.4 16.4 18.5
out=$(run "$tmp/old" 16.4)
check "an iOS SDK older than 26 fails" "iOS SDK is 18.5; App Store Connect needs 26 or later" "$out"
refute "and selects nothing" "xcode-select" "$out"

xcode "$tmp/nosdk" 26.3 26.3 ""
out=$(run "$tmp/nosdk" 26.3)
check "an Xcode without the iOS SDK fails" "reports no iOS SDK version" "$out"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
