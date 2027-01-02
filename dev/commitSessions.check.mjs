// python3 scripts/check-ui.py -- node dev/commitSessions.check.mjs SCREENSHOTS
// Settings matches commits to agent sessions only once it is turned on, on the other Macs only once they are ticked too,
// and says when Kitchen is too old for it.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { openSettings } from "./settings.mjs";

const [output] = process.argv.slice(2);
assert.ok(output && process.env.YOKE_MOCK_URL);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
const errors = [];
const NAME = "Match commits to agent sessions on this Mac";

try {
  for (const width of [1180, 760]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.on("pageerror", (error) => errors.push(error.message));
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.search = "silent=1&update=none&kwmode=off&old-kitchen";
    await page.goto(url.href);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await openSettings(page);
    if (width > 1000) await page.locator("nav.settings-nav").getByRole("button", { name: "Pull requests" }).click();
    const box = page.getByRole("checkbox", { name: NAME });
    const section = box.locator("xpath=ancestor::section[1]");
    await section.scrollIntoViewIfNeeded();
    assert.equal(await box.isChecked(), false, "off until the host turns it on");
    assert.equal(await page.getByRole("checkbox", { name: "Also on my other Macs" }).count(), 0, "nothing about other Macs while it is off");
    assert.equal(await section.getByRole("status").count(), 0, "nothing about Kitchen while it is off");
    await section.screenshot({ path: join(output, `commit-sessions-off-${width}.png`) });
    await box.check();
    await section.getByRole("status").waitFor();
    assert.match(await section.getByRole("status").textContent(), /needs an update before Yoke can match commits/);
    assert.equal(await box.isChecked(), true);
    assert.ok(await section.evaluate((el) => el.scrollWidth <= el.clientWidth), "nothing runs past its edge");
    await section.screenshot({ path: join(output, `commit-sessions-on-${width}.png`) });
    const others = page.getByRole("checkbox", { name: "Also on my other Macs" });
    assert.equal(await others.isChecked(), false, "the other Macs wait for a tick of their own");
    await others.check();
    await page.waitForFunction(() => localStorage.getItem("yoke-mock-commit-sessions-others") === "true");
    await section.screenshot({ path: join(output, `commit-sessions-others-${width}.png`) });
    await others.uncheck();
    await page.waitForFunction(() => localStorage.getItem("yoke-mock-commit-sessions-others") === "false");
    await others.check();
    await box.uncheck();
    await others.waitFor({ state: "detached" });
    await section.getByRole("status").waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => localStorage.getItem("yoke-mock-commit-sessions")), "false");
    await box.check();
    await others.waitFor();
    assert.equal(await others.isChecked(), false, "turning it on again starts with this Mac alone");
    await page.evaluate(() => localStorage.clear());
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log("ok: the switch is off at first, turns on and off, and says when Kitchen needs an update");
} finally {
  await browser.close();
}
