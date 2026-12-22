// Build's Chat | Board tabs and the first item of the project's bar above them line up with the General
// channel's highlight: the same left edge, so the white space beside them matches the space beside it.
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
  const seg = page.locator(".build-bar .build-views");
  await seg.waitFor();
  // The project's bar (it holds Build | Deploy | Shipped) and the left edge of its first item.
  assert.equal(await page.locator(".app-bar > .view-toggle").count(), 1, "the project bar holds the View toggle");
  const edges = () => page.evaluate(() => {
    const box = (s) => document.querySelector(s).getBoundingClientRect();
    return { highlight: box(".channels .channel-row.current").left, tabs: box(".build-bar .build-views").left, bar: [...document.querySelectorAll(".app-bar > *")].map((el) => el.getBoundingClientRect()).find((r) => r.width > 1).left, column: box(".channels").left };
  });
  const at = await edges();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/sidebar-indent-${process.env.SHOT_TAG ?? "after"}.png`, clip: { x: 0, y: 0, width: 640, height: 260 } });
  console.log(JSON.stringify(at));
  assert.ok(Math.abs(at.tabs - at.highlight) <= 0.5, `Chat | Board starts at ${at.tabs}px, the General highlight at ${at.highlight}px`);
  assert.ok(Math.abs(at.bar - at.highlight) <= 0.5, `The project bar starts at ${at.bar}px, the General highlight at ${at.highlight}px`);
  // Board keeps the tabs where Chat had them.
  await page.locator(".build-views button", { hasText: "Board" }).click();
  await page.locator("main.board").waitFor();
  const board = await page.evaluate(() => document.querySelector(".build-bar .build-views").getBoundingClientRect().left);
  assert.ok(Math.abs(board - at.highlight) <= 0.5, `On Board, Chat | Board starts at ${board}px`);

  // An invited person's narrow window runs the channels above the thread; the three still line up.
  // Board, chosen above, is kept across loads: start this one on Chat.
  await page.evaluate(() => localStorage.clear());
  await page.setViewportSize({ width: 400, height: 800 });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&demochannels&mode=guest`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator(".window.compact-guest .channels .channel-row.current").waitFor();
  const narrow = await edges();
  console.log(JSON.stringify({ narrow }));
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/sidebar-indent-narrow-${process.env.SHOT_TAG ?? "after"}.png`, clip: { x: 0, y: 0, width: 400, height: 220 } });
  for (const k of ["tabs", "bar"]) assert.ok(Math.abs(narrow[k] - narrow.highlight) <= 0.5, `In a narrow guest window, ${k} starts at ${narrow[k]}px, the General highlight at ${narrow.highlight}px`);
} finally {
  await browser.close();
}
