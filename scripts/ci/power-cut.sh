#!/usr/bin/env bash
# A stand-in for a power cut, for the encrypted copies of a moved project (src-tauri/examples/power-loss.rs).
# usage: power-cut.sh POWER_LOSS_BINARY FOLDER
#
# It mounts disk images, so it runs only on CI's throwaway Mac, in ci.yml started by hand.
#
# The tool works on a test disk: an attached disk image, whose file stands for the drive. At a random
# moment a clone of that file is taken, which is all that had reached the drive by then. Everything is
# killed, and the clone is attached in its place and checked, so what was only in memory is lost, as
# when the power goes. Each of the ten cuts goes on from the disk the last one left.
#
# A file that is never flushed is written just before each cut. If it is whole afterwards, a cut loses
# nothing and proves nothing, so at least one must not be.
#
# It can't show what a drive's own cache loses: here everything sent to the drive counts as kept.
set -euo pipefail

[ "${GITHUB_ACTIONS:-}" = true ] && [ "${YOKE_REAL_HDIUTIL:-}" = 1 ] || {
  echo "power-cut: mounts disk images, so it runs only on CI's Mac" >&2
  exit 64
}
tool=$1 dir=$2
mkdir -p "$dir/mnt"
dir=$(cd "$dir" && pwd -P)
disk=$dir/disk.dmg at=$dir/mnt
cuts=10 lost=0 writer=
STEPS=(Opened Cleared Copied Closed Reopened)

attach() { hdiutil attach -nobrowse -noautofsck -owners on -mountpoint "$at" "$disk" > /dev/null; }

# Every image attached from the test disk, then the disk itself: nothing may reach the clone.
detach_all() {
  local dev i
  hdiutil info -plist | python3 -I -c '
import plistlib, sys
for image in plistlib.loads(sys.stdin.buffer.read())["images"]:
    if image["image-path"].startswith(sys.argv[1] + "/"):
        print(min((e["dev-entry"] for e in image["system-entities"]), key=len))' "$at" > "$dir/inner"
  while read -r dev; do hdiutil detach -force "$dev" > /dev/null || true; done < "$dir/inner"
  for i in 1 2 3 4 5; do
    hdiutil detach -force "$at" > /dev/null 2>&1 && break
    sleep 1
  done
  ! mount | grep -qF " on $at" || { echo "FAIL: the test disk stayed attached"; exit 1; }
}

hdiutil create -quiet -size 5g -fs APFS -volname power-cut -type UDIF "$disk"
attach

for cut in $(seq 1 $cuts); do
  said=$dir/said-$cut.log
  "$tool" run --spare-mac "$at/t" 100 > "$said" &
  writer=$!
  # Each step of each copy in turn, then up to 1.5 s more, so a cut also lands inside what follows it.
  after="$([ "$cut" -le 5 ] && echo First || echo Second) ${STEPS[$(((cut - 1) % 5))]}"
  for _ in $(seq 1 1800); do
    grep -q " $after\$" "$said" && break
    kill -0 "$writer" 2> /dev/null || { echo "FAIL: cut $cut: the tool ended before $after"; cat "$said"; exit 1; }
    sleep 0.1
  done
  grep -q " $after\$" "$said" || { echo "FAIL: cut $cut: never reached $after"; exit 1; }
  sleep "$(python3 -I -c 'import random; print(round(random.uniform(0, 1.5), 3))')"
  head -c 20000000 /dev/urandom > "$dir/control"
  cp "$dir/control" "$at/control"
  # What was said before the cut: the record may be behind the disk, never ahead of it.
  cp "$said" "$dir/before-cut.log"
  cp -c "$disk" "$dir/cut.dmg"
  kill -9 "$writer"
  wait "$writer" 2> /dev/null || true
  # An hdiutil the tool had started goes on without it, as nothing does after a power cut.
  for _ in $(seq 1 300); do pgrep -f "hdiutil .*$at/t/round-" > /dev/null || break; sleep 0.2; done
  detach_all
  mv -f "$dir/cut.dmg" "$disk"
  attach || { echo "FAIL: cut $cut: the test disk no longer attaches"; exit 1; }
  if ! cmp -s "$dir/control" "$at/control"; then lost=$((lost + 1)); control=lost; else control=kept; fi
  rm -f "$at/control"
  last=$(tail -n 1 "$dir/before-cut.log")
  found=$("$tool" check --spare-mac "$at/t" < "$dir/before-cut.log") || { echo "FAIL: cut $cut, after '$last': $found"; exit 1; }
  echo "cut $cut, after '$last': $found; the unflushed file was $control"
done
detach_all
[ "$lost" -gt 0 ] || { echo "FAIL: no cut lost an unflushed file, so this proves nothing"; exit 1; }
echo "PASS: $cuts cuts, $lost of them lost the unflushed file"
