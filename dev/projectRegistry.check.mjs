// python3 scripts/check-ui.py -- node dev/projectRegistry.check.mjs
// Set YOKE_SHOTS to an existing folder to keep both screenshots.
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
const browser = await chromium.launch();
try {
  for (const guest of [false, true]) {
    const page = await browser.newPage({ viewport: { width: guest ? 360 : 1140, height: 800 } });
    page.setDefaultTimeout(20000);
    await page.goto(process.env.YOKE_MOCK_URL + (guest ? "?mode=guest&access=viewer" : ""));
    await page.waitForSelector("html[data-mock-ready]");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.copied = text; } } }));
    const registry = page.getByRole("button", { name: "Project registry", exact: true });
    if (guest) await page.getByRole("button", { name: "Projects", exact: true }).click();
    await registry.click();
    const modal = page.locator(".project-registry");
    await modal.getByText("WebDAV", { exact: false }).waitFor();
    await modal.getByText("Copy for an agent").click();
    const copied = await page.evaluate(() => window.copied);
    assert.match(copied,/team\/api/);
    const edit = modal.getByText("Edit repositories");
    if (guest) {
      assert.equal(await edit.count(),0);
      await modal.getByText("Compare with a teammate").click();
      const input = modal.getByRole("textbox");
      await input.fill(copied);
      await modal.getByText("Both IDs and the project details match.").waitFor();
      await input.fill(copied.replace("01MOCKHOSTPROJECT", "OTHER"));
      await modal.getByText("Different project IDs.", { exact: false }).waitFor();
      await modal.getByText("Compare with a teammate").click();
      assert.match(copied,/01MOCKHOSTPROJECT/);

    } else {
      await edit.click();
      await modal.getByRole("textbox").fill("team/web\nteam/service");
      await modal.getByText("Save repositories").click();
      await modal.getByText("team/service", {exact:false}).waitFor();
      await edit.click();
    }
    if (process.env.YOKE_SHOTS) await modal.screenshot({ path: process.env.YOKE_SHOTS + (guest ? "/guest.png" : "/host.png") });
    assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth));
    if (!guest) {
      await modal.getByText("Undo last change").click();
      await modal.getByText("team/api", {exact:false}).waitFor();
    }
    await page.keyboard.press("Escape");
    await modal.waitFor({state:"detached"});
    console.log(guest ? "Viewer passed" : "Host passed");
    await page.close();
  }
} finally { await browser.close(); }
