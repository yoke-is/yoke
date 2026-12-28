// python3 scripts/check-ui.py -- node dev/unlistedPreview.check.mjs
// The Ship tab shows a product the relay has up that this Mac never logged, and Take down removes it.
import { chromium } from "playwright-core";
import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = process.env.YOKE_SCREENSHOTS ?? join(tmpdir(), "yoke-unlisted-preview");
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [1440, 700]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    await page.goto(process.env.YOKE_MOCK_URL + "?signedin=1&site=unlisted&silent=1&update=none");
    await page.waitForSelector("html[data-mock-ready]");
    await page.evaluate(async () => { const app = await import("/src/app.ts"); localStorage.setItem("yoke.ship", "deploys"); app.setView("deploy"); });
    const section = page.locator(".deploy-unlisted");
    await section.waitFor();
    assert.match(await section.innerText(), /Product missing from this Mac[\s\S]*To keep it, add a product with its old name\.[\s\S]*Paid through/);
    // The tab's reads end one after another as it opens, and each redraws the section, which can replace it mid-shot.
    const shoot = () => section.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? "after"}-unlisted-${width}.png` });
    await shoot().catch(shoot).catch(shoot);
    await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? "after"}-deploy-${width}.png`, fullPage: true });
    await section.getByRole("button", { name: "Take down" }).click();
    await section.waitFor({ state: "detached" });
    await page.close();
  }
  console.log("unlisted preview check passed:", out);
} finally { await browser.close(); }
