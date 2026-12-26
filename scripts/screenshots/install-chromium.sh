#!/bin/bash
set -eu

# Chromium, and any other Playwright browsers named as arguments (webkit), with their libraries.
# Those come from Ubuntu. An outage on the runner's Microsoft feed can fail apt's update.
sudo rm -f /etc/apt/sources.list.d/microsoft-prod.list

# The runner's first Ubuntu mirror (azure) usually serves the libraries in seconds, but about 1 run
# in 100 it needs 4 to 10 minutes, which is most of a job's time limit. So they get 90 seconds to
# download; after that the install below fetches what is missing from the runner's other mirrors.
# Only the download is cut short, never dpkg, so no package is left half installed.
mirrors=${YOKE_APT_MIRRORS:-/etc/apt/apt-mirrors.txt}
config=$(mktemp)
trap 'rm -f "$config"' EXIT
echo 'APT::Get::Download-Only "true";' > "$config"
if ! sudo env "PATH=$PATH" "APT_CONFIG=$config" timeout -s KILL 90 npx playwright-core install-deps chromium "$@"; then
  echo "::warning::The Ubuntu packages didn't download within 90 seconds, or failed to; trying again"
  # timeout ends npx, but the apt-get it started can live on and hold the lock the install needs.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    sudo pkill -KILL -x apt-get || break
    sleep 1
  done
  if grep -v 'azure\.' "$mirrors" 2>/dev/null | grep -q ubuntu; then
    echo "Leaving out the azure mirror"
    sudo sed -i '/azure\./d' "$mirrors"
  fi
fi
npx playwright-core install --with-deps chromium "$@"
