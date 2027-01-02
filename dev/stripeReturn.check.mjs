// Run against the isolated local Worker, never a live checkout or payment page.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
const origin = process.env.STRIPE_TEST_URL;
assert.ok(origin && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(origin), "STRIPE_TEST_URL must be the local isolated Worker");
const out = process.env.SCREENSHOT_DIR;
assert.ok(out, "set SCREENSHOT_DIR outside the source tree"); mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [960, 375]) {
    const page = await browser.newPage({ viewport: { width, height: 720 } });
    const response = await page.goto(origin + "/api/credits/return?success=true&order=not-payment-proof");
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-security-policy"], /frame-ancestors 'none'/);
    assert.equal(await page.locator("h1").innerText(), "Return to Yoke");
    assert.match(await page.locator("body").innerText(), /This was a test checkout/);
    assert.match(await page.locator("body").innerText(), /even if you close this page/);
    assert.equal(await page.locator("input,button,script,iframe").count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: `${out}/stripe-return-${width}.png` });
    await page.close();
  }
  console.log("Local return page passes at 960px and 375px; no payment action or browser proof accepted.");
} finally { await browser.close(); }
