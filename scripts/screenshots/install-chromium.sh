#!/bin/bash
set -eu

# Chromium's libraries come from Ubuntu. An outage on the runner's Microsoft feed can fail apt's update.
sudo rm -f /etc/apt/sources.list.d/microsoft-prod.list
npx playwright-core install --with-deps chromium
