// Discuss's Chat | Sketch tabs line up with the General channel's highlight: the same left edge, so
// the white space beside them matches the space beside it.
//   python3 scripts/check-ui.py -- node dev/sidebarIndent.check.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const row = page.getByRole("navigation", { name: "Channels" }).locator(".channel-row.current");
  await row.waitFor();
  const seg = page.locator(".build-bar .discuss-views");
  await seg.waitFor();
  const edges = () => page.evaluate(() => {
    const box = (s) => document.querySelector(s).getBoundingClientRect();
    return { highlight: box(".channels .channel-row.current").left, tabs: box(".build-bar .discuss-views").left, column: box(".channels").left };
  });
  const at = await edges();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/sidebar-indent-${process.env.SHOT_TAG ?? "after"}.png`, clip: { x: 0, y: 0, width: 640, height: 260 } });
  console.log(JSON.stringify(at));
  assert.ok(Math.abs(at.tabs - at.highlight) <= 0.5, `Chat | Sketch starts at ${at.tabs}px, the General highlight at ${at.highlight}px`);
  // An invited person's narrow window runs the channels above the thread; the two still line up.
  await page.evaluate(() => localStorage.clear());
  await page.setViewportSize({ width: 400, height: 800 });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&demochannels&mode=guest`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator(".window.compact-guest .channels .channel-row.current").waitFor();
  const narrow = await edges();
  console.log(JSON.stringify({ narrow }));
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/sidebar-indent-narrow-${process.env.SHOT_TAG ?? "after"}.png`, clip: { x: 0, y: 0, width: 400, height: 220 } });
  for (const k of ["tabs"]) assert.ok(Math.abs(narrow[k] - narrow.highlight) <= 0.5, `In a narrow guest window, ${k} starts at ${narrow[k]}px, the General highlight at ${narrow.highlight}px`);
} finally {
  await browser.close();
}
