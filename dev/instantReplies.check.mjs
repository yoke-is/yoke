// The Instant replies switch in Settings' Concierge section: off at first, on after a click,
// and with `?instant=trouble` the reason it can't work. Saves pictures of the section to OUT_DIR.
//   python3 scripts/check-ui.py -- node dev/instantReplies.check.mjs OUT_DIR
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const TROUBLE = "No Claude account has room for an instant reply. Until that changes, messages go without an instant reply.";
try {
  for (const colorScheme of ["light", "dark"]) {
    const page = await (await browser.newContext({ colorScheme, viewport: { width: 1200, height: 900 } })).newPage();
    const settings = async (query = "") => {
      await page.goto(process.env.YOKE_MOCK_URL + query);
      await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
      await page.evaluate(async () => {
        const app = await import("/src/app.ts");
        app.select(app.state.projects[0].id);
        app.setMode({ kind: "settings" });
      });
      const section = page.locator(".concierge-model-settings");
      await section.scrollIntoViewIfNeeded();
      const box = section.getByRole("checkbox", { name: "Instant replies" });
      await page.waitForFunction(() => !document.querySelector("[name=instant-replies]")?.disabled);
      return { section, box };
    };
    const { section, box } = await settings();
    assert.equal(await box.isChecked(), false, "it starts off");
    await section.screenshot({ path: `${out}/instant-off-${colorScheme}.png` });
    await box.click();
    await page.waitForFunction(() => !document.querySelector("[name=instant-replies]").disabled);
    assert.equal(await box.isChecked(), true);
    await section.screenshot({ path: `${out}/instant-on-${colorScheme}.png` });

    const bad = await settings("?instant=trouble");
    await bad.box.click();
    await bad.section.getByText(TROUBLE).waitFor();
    await bad.section.screenshot({ path: `${out}/instant-trouble-${colorScheme}.png` });
    await page.context().close();
  }
  console.log("ok: off at first, on after a click, and the reason when it can't work");
} finally {
  await browser.close();
}
