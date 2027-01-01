// Headless check of Fix with Claude: offered where a project's agents are down, it opens in a tab of
// the terminal drawer with what it is over it, the note then says it is open and offers no start,
// closing the tab closes it, and Open in Terminal instead leaves one session, in Terminal.
//   python3 scripts/check-ui.py -- node dev/fixWithClaude.check.mjs OUT_DIR
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

const out = process.argv[2] ?? ".";
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const errors = [];
  for (const [scheme, width] of [["light", 1280], ["dark", 1280], ["light", 640]]) {
    const at = `${scheme}-${width}`;
    const open = async (query) => {
      const page = await (await browser.newContext({ viewport: { width, height: 800 }, colorScheme: scheme, deviceScaleFactor: 2 })).newPage();
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&${query}`);
      await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
      return page;
    };
    const page = await open("restart=off&start=start_timed_out&fix=1");
    const note = page.locator(".restart-chat");
    const says = async (words) => note.getByText(words).waitFor();
    const press = (name) => note.getByRole("button", { name, exact: true }).click();
    await note.getByRole("button", { name: "Fix with Claude", exact: true }).waitFor();
    assert.equal(await note.getByRole("button", { name: /^Troubleshoot/ }).count(), 0, "one way to ask Claude Code");
    assert.equal(await note.locator(".primary").innerText(), "Start agents");
    await press("Start agents");
    await note.getByRole("button", { name: "Try again", exact: true }).waitFor();
    assert.equal(await note.locator(".primary").innerText(), "Fix with Claude");
    await page.screenshot({ path: `${out}/fix-offered-${at}.png`, animations: "disabled" });

    await press("Fix with Claude");
    await says("Fix with Claude is open.");
    assert.equal(await note.getByRole("button", { name: /^(Start agents|Try again)$/ }).count(), 0, "no other start meanwhile");
    const drawer = page.locator(".term-drawer");
    await drawer.getByRole("tab", { name: "Fix with Claude" }).waitFor();
    assert.match(await drawer.locator(".term-repair").innerText(), /choose Yes.*Closing Yoke ends this session\.\s*Open in Terminal instead/s);
    const [bar, box] = await Promise.all([drawer.locator(".term-repair").boundingBox(), drawer.boundingBox()]);
    assert.ok(bar.x >= box.x && bar.x + bar.width <= box.x + box.width + 1, "the words fit in the drawer");
    await page.waitForFunction(() => document.querySelector(".xterm-rows")?.textContent.replace(/\s+/g, "").includes("privateagain"));
    await page.screenshot({ path: `${out}/fix-open-${at}.png`, animations: "disabled" });

    await drawer.getByRole("button", { name: "Open in Terminal instead" }).click();
    await says("Fix with Claude is open in Terminal.");
    assert.equal(await drawer.count(), 0, "its tab goes");
    await page.screenshot({ path: `${out}/fix-terminal-${at}.png`, animations: "disabled" });
    await press("Close it");
    await note.getByRole("button", { name: "Fix with Claude", exact: true }).waitFor();

    await press("Fix with Claude");
    await says("Fix with Claude is open.");
    await drawer.getByRole("button", { name: "Close Fix with Claude" }).click();
    await note.getByRole("button", { name: "Fix with Claude", exact: true }).waitFor();
    await page.context().close();

    const fails = await open("restart=off&start=up&fix=fails");
    // The mock's first offer is there with any `fix`.
    await fails.locator(".restart-chat").getByRole("button", { name: "Fix with Claude", exact: true }).click();
    await fails.waitForFunction(() => document.querySelector(".xterm-rows")?.textContent.replace(/\s+/g, "").includes("nothingtofix"));
    await fails.context().close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
