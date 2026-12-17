#!/bin/sh
# Both headless checks of visual work's preview wrapper, from one command. Run under check-ui.py,
# which starts the mock server and sets YOKE_MOCK_URL:
#   (cd src-tauri && ../scripts/cargo-slot.sh test --features dev-tools,update-e2e --lib --no-run)
#   python3 scripts/check-ui.py --timeout 600 -- sh dev/previewChecks.sh OUT_DIR
# The Rust test protocol_response_is_scoped_single_use_and_refused_while_stopped records the
# yoke-preview protocol's responses for this server's origin into OUT_DIR/fixture.json; the two
# checks replay them in the browser. Screenshots go to OUT_DIR.
set -e
out=${1:?"Name a folder for the fixture and screenshots."}
: "${YOKE_MOCK_URL:?Run this under scripts/check-ui.py, which starts the mock server.}"
mkdir -p "$out"
out=$(cd "$out" && pwd)
origin=${YOKE_MOCK_URL%/dev/mock.html}
(cd src-tauri && YOKE_PREVIEW_TEST_URL="$origin/dev/visualWorkPage.html" YOKE_PREVIEW_FIXTURE="$out/fixture.json" \
  ../scripts/cargo-slot.sh test --features dev-tools,update-e2e --lib page_preview::tests::protocol_response)
PREVIEW_ORIGIN="$origin" PREVIEW_FIXTURE="$out/fixture.json" SCREENSHOT_DIR="$out" node dev/previewWrapper.check.mjs
PREVIEW_ORIGIN="$origin" PREVIEW_FIXTURE="$out/fixture.json" SCREENSHOT_DIR="$out" node dev/visualWork.check.mjs
echo "Preview checks passed. Screenshots: $out"
