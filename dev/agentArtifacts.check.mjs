// python3 scripts/check-ui.py -- node dev/agentArtifacts.check.mjs OUT_DIR
// What an agent makes out of a conversation shows on the epic's card while it is open, and opens in
// the Library to be read: the document drawn as one, the sketch full size, in light and dark, wide
// and narrow.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const [name, width, colorScheme] of [["light", 1280, "light"], ["dark-narrow", 760, "dark"]]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const open = async () => {
      await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&artifacts`);
      await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
      await page.locator('.view-toggle button[aria-label^="Build"]').click();
      await page.locator('.epic-card[data-epic="yoke-7k2"]').click();
      await page.locator(".drawer .card-files").waitFor();
    };
    await open();
    const files = page.locator(".drawer .card-files");
    assert.equal(await files.locator("h3").textContent(), "Files", "nothing yet");
    // It lands while the card is open, with nobody pressing anything.
    const doc = files.locator(".lib-tile", { hasText: "Repair cafe framework" });
    const sketch = files.locator(".lib-tile", { hasText: "How the evening runs" });
    await doc.waitFor({ timeout: 15_000 });
    assert.equal(await files.locator("h3").textContent(), "Files (2)");
    const words = await doc.locator(".words").textContent();
    assert.match(words, /^Repair cafe: a framework\n/);
    assert.doesNotMatch(words, /[#*]/, "no Markdown marks");
    await sketch.locator("img").waitFor();
    assert.equal(await sketch.locator("img").evaluate((e) => getComputedStyle(e).objectFit), "contain", "the whole sketch");
    await files.scrollIntoViewIfNeeded();
    await page.locator(".drawer").screenshot({ path: `${out}/artifacts-card-${name}.png` });

    await doc.click();
    const read = page.locator(".lib-item.lib-focus .lib-doc");
    await read.waitFor();
    assert.equal(await read.locator("table tr").count(), 4);
    assert.equal(await read.locator("ol li").count(), 3);
    const row = await page.locator(".lib-item.lib-focus").boundingBox();
    const list = await page.locator(".lib-items").boundingBox();
    assert.ok(row.width > list.width - 4, `the document has the whole row: ${row.width} of ${list.width}`);
    assert.ok(await read.evaluate((e) => e.scrollWidth <= e.clientWidth), "nothing is cut off at its side");
    await page.locator("main.library").screenshot({ path: `${out}/artifacts-document-${name}.png` });

    // The window would open again where it was left, in the Library.
    await page.evaluate(() => localStorage.clear());
    await open();
    await sketch.click({ timeout: 15_000 });
    const drawn = page.locator(".lib-item.lib-focus .lib-preview.image img");
    await drawn.waitFor();
    await drawn.evaluate((e) => e.decode());
    const shelf = await page.locator(".lib-items").boundingBox();
    assert.ok((await drawn.boundingBox()).width > shelf.width * 0.85, "as wide as the Library allows");
    assert.match(await page.locator(".lib-item.lib-focus .lib-labels").textContent(), /Sketch/);
    await page.locator("main.library").screenshot({ path: `${out}/artifacts-sketch-${name}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Screenshots in ${out}`);
} finally {
  await browser.close();
}
