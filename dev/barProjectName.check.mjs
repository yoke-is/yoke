// Where the project's name shows in the app bar: on a wide window the sidebar names the project, so
// the bar's name is a heading for screen readers only and the tabs keep
// its middle. Folded to its icon tiles, the sidebar names no project, so the bar shows the name, and it
// hides again once the sidebar opens. A narrow guest window hides the sidebar behind a pane
// toggle, so there the bar shows the name too, and an admitted Owner's first row keeps the pane
// toggle at its right end.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const shot = async (page, name) => process.env.SHOT_DIR && page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png`, clip: { x: 0, y: 0, width: page.viewportSize().width, height: 110 } });
const bar = (page) => page.evaluate(() => {
  const el = document.querySelector(".app-bar");
  const box = (s) => { const r = el.querySelector(s)?.getBoundingClientRect(); return r && { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), width: Math.round(r.width) }; };
  return { middle: ((r) => (r.left + r.right) / 2)(el.getBoundingClientRect()), name: el.querySelector("h1")?.textContent, cut: ((h) => h && h.scrollWidth > h.clientWidth)(el.querySelector("h1")), h1: box("h1"), toggle: box(".view-toggle"), pane: box(".guest-pane-toggle") };
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&${query}`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await page.locator(".app-bar .view-toggle").waitFor();
  };

  await open("relay=up");
  const wide = await bar(page);
  assert.equal(wide.name, "Yoke", "the bar's heading still names the project");
  assert.ok(wide.h1.width <= 1, `the wide bar shows the project's name: ${JSON.stringify(wide)}`);
  assert.ok(Math.abs((wide.toggle.left + wide.toggle.right) / 2 - wide.middle) <= 1, `the tabs aren't in the bar's middle: ${JSON.stringify(wide)}`);
  await shot(page, "host-wide");

  // Folded to its icon tiles, the sidebar names no project, so the bar shows the name again.
  await page.getByRole("button", { name: "Collapse the sidebar" }).click();
  await page.locator("nav.side.collapsed").waitFor();
  const folded = await bar(page);
  assert.ok(folded.h1.width > 20, `the bar hides the project's name while the sidebar is folded: ${JSON.stringify(folded)}`);
  await shot(page, "host-folded");
  await page.getByRole("button", { name: "Open the sidebar" }).click();
  await page.locator("nav.side:not(.collapsed)").waitFor();
  const opened = await bar(page);
  assert.ok(opened.h1.width <= 1, `the bar still shows the project's name once the sidebar opens: ${JSON.stringify(opened)}`);

  for (const [query, owner] of [["mode=guest", false], ["mode=guest&access=owner", true]]) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => localStorage.clear());
    await open(query);
    await page.setViewportSize({ width: 400, height: 800 });
    await page.locator(".window.compact-guest").waitFor();
    const narrow = await bar(page);
    const at = `${owner ? "Owner" : "guest"}, 400px: ${JSON.stringify(narrow)}`;
    assert.ok(narrow.h1.width > 20, `${at}: the narrow bar hides the project's name`);
    assert.ok(!narrow.cut, `${at}: the narrow bar cuts off a name it has room for`);
    if (owner) {
      assert.ok(narrow.pane && narrow.pane.left > narrow.h1.right && narrow.pane.top < narrow.toggle.top, `${at}: the pane toggle isn't at the right of the name's row`);
    }
    await shot(page, owner ? "owner-narrow" : "guest-narrow");
  }
  console.log("the bar names the project where the sidebar can't");
} finally {
  await browser.close();
}
