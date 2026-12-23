// An invited person is taken out of a private channel while writing in it: the words stay, the
// window names the channel they were for, and nothing is sent until the person chooses another.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [name, width] of [["wide", 1280], ["narrow", 420]]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&demochannels&silent&update=none`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    const shot = async (what) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channel-gone-${name}-${what}.png` }); };
    await page.locator('.channel-row[data-channel="c-design"]').evaluate((b) => b.click());
    const box = page.locator(".composer-wrap .vc-text");
    await box.click();
    await page.keyboard.type("Only we should see this icon");
    const closed = page.evaluate(() => window.__closeChannel("01SEEDLOCAL", "c-design", ["m2"]));
    await closed;
    const asks = page.locator(".words-for");
    await asks.getByText("design is gone, or you’re not in it any more.").waitFor();
    assert.equal(await page.locator(".composer-wrap .vc-send").isDisabled(), true);
    await box.press("Enter");
    const said = page.locator(".msg.me").filter({ hasText: "Only we should see this icon" });
    assert.equal(await said.count(), 0, "sent before a channel was chosen");
    // The notice and every channel in it stay inside the window.
    const { left, right } = await asks.evaluate((e) => e.getBoundingClientRect());
    assert.ok(left >= 0 && right <= width, `${left}-${right} in ${width}`);
    await shot("asks");
    await asks.getByRole("button", { name: "#launch" }).click();
    assert.equal(await asks.count(), 0);
    assert.match(await box.innerText().catch(() => box.inputValue()), /Only we should see this icon/);
    assert.equal(await said.count(), 0, "choosing sent it");
    await shot("chosen");
    await box.press("Enter");
    await said.first().waitFor();
    await page.close();
  }
  console.log("ok: words written for a channel that is gone wait for a choice");
} finally {
  await browser.close();
}
