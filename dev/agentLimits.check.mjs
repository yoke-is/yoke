// Settings → Accounts lists each agent with its account's limits, in Chromium and WebKit, at a
// wide and a narrow window.
//   python3 scripts/check-ui.py -- node dev/agentLimits.check.mjs   (SHOT_DIR for the shots)
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright-core";
import { openSettings } from "./settings.mjs";

const out = process.env.SHOT_DIR ?? "/tmp";
for (const [name, engine] of Object.entries({ chromium, webkit })) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
    await page.goto(`${process.env.YOKE_MOCK_URL}?accounts&codexused=12&remotecooks&silent=1&update=none`);
    await page.waitForSelector("html[data-mock-ready]");
    await openSettings(page);
    const list = page.locator(".agent-limits");
    await list.waitFor();
    await list.getByText("58% used").waitFor();
    const rows = await list.locator(".agent-limits-row").evaluateAll((els) => els.map((e) => [...e.children].map((c) => c.innerText.replace(/\s+/g, " ").trim())));
    console.log(name, JSON.stringify(rows));
    const row = (who, runs) => rows.find((r) => r[0].startsWith(who) && r[1].startsWith(runs));
    assert.match(row("app", "Claude Code")?.[2] ?? "", /5-hour: 62% used, resets in 2h.* 7-day: 81% used, resets in 4d/);
    assert.match(row("mock", "Codex")?.[2] ?? "", /^7-day: 12% used, resets in 4d/);
    assert.match(row("sun-2", "Claude Code")?.[2] ?? "", /^5-hour: 47% used, resets in 2h 7-day: 73% used, resets in 4d \d+h As of its last reply$/);
    assert.match(row("sun-4", "Claude Code")?.[2] ?? "", /^No limits reported from Sunroom iMac yet$/);
    assert.match(row("sun-1", "Codex")?.[2] ?? "", /^7-day: 58% used, resets in 3d/);
    assert.match(row("sun-3", "Codex")?.[2] ?? "", /^No limits reported from Sunroom iMac yet$/);
    for (const width of [1400, 760]) {
      await page.setViewportSize({ width, height: 1600 });
      await list.scrollIntoViewIfNeeded();
      const over = await list.evaluate((e) => [e, ...e.querySelectorAll("*")].filter((x) => !x.closest("svg") && x.scrollWidth > x.clientWidth + 1 && x.clientWidth > 0).map((x) => x.className));
      assert.deepEqual(over, [], `nothing spills at ${width}`);
      await list.screenshot({ path: `${out}/agent-limits-${name}-${width}.png` });
    }
  } finally {
    await browser.close();
  }
}
