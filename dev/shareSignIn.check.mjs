// Share while signed out, headless: the Sign in step says why before the browser opens and what to do
// while it waits, in both themes and at a narrow width, and once signed in the same Share window is there.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? "evidence/share-sign-in";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
try {
  for (const [name, width, colorScheme] of [["light", 1280, "light"], ["dark", 1280, "dark"], ["narrow", 760, "light"]]) {
    const page = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2, colorScheme });
    await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&silent=1&update=none`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await page.locator("button.people-invite, button.toolbar-share").first().click();
    const step = page.getByRole("dialog", { name: "Sign up or log in" });
    await step.getByText("Sharing needs a free Yoke account: it's your own, and your agents don't need one.").waitFor();
    await page.screenshot({ path: `${out}/${name}-1-why.png` });
    const share = page.locator("[role=\"dialog\"][aria-label^=\"Share the \"]");
    assert.equal(await share.count(), 1, `${name}: Share is open behind the step`);
    await step.getByRole("button", { name: "Sign up" }).click();
    await step.getByText("Sign up on the page Yoke opened in your browser.").waitFor();
    assert.deepEqual(await step.getByRole("button").allTextContents().then((l) => l.filter(Boolean)), ["Cancel", "Open it again"]);
    for (const b of await step.getByRole("button").all()) {
      const box = await b.boundingBox(), outer = await step.boundingBox();
      assert.ok(box.x >= outer.x && box.x + box.width <= outer.x + outer.width, `${name}: buttons stay inside the step`);
    }
    await page.screenshot({ path: `${out}/${name}-2-waiting.png` });
    await step.waitFor({ state: "detached" });
    assert.equal(await share.count(), 1, `${name}: signed in, the same Share window is there`);
    await page.screenshot({ path: `${out}/${name}-3-share.png` });
    await page.close();
  }
} finally {
  await browser.close();
}
