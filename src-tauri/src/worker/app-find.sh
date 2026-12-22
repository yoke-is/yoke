apps=/Applications
# Where this Mac already has the Yoke app, in either Applications folder or running from anywhere.
# Anything at that name counts, a link included, so nothing there is ever replaced.
yoke_app() {
  for at in "$apps/Yoke.app" "$HOME/Applications/Yoke.app"; do
    if [ -e "$at" ] || [ -L "$at" ]; then printf '%s\n' "$at"; return 0; fi
  done
  ps -axww -o comm= 2>/dev/null | grep -m 1 '\.app/Contents/MacOS/yoke$'
}
# The release is for Apple silicon and macOS 13 (tauri.conf.json's minimumSystemVersion).
yoke_app_runs() {
  [ "$(uname -m)" = arm64 ] || return 1
  major=$(sw_vers -productVersion 2>/dev/null | cut -d. -f1)
  [ "${major:-0}" -ge 13 ] 2>/dev/null
}
