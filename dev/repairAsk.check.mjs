// What Fix with Claude waits for: Yoke's own dialog says who asks and what a yes does, Cancel has
// the focus, Escape is a no, and one of Yoke's buttons runs only once it is pressed.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [flag, title, yes] of [
    ["start", /^Start .+'s agents again\?$/, "Start agents"],
    ["permissions", /agent folder private again\?$/, "Make it private"],
    ["sign_in", /^Sign in to Claude\?$/, "Sign in to Claude"],
    ["install_claude", /^Install Claude Code\?$/, "Install Claude Code"],
    ["update_yoke", /^Check for a Yoke update\?$/, "Check for updates"],
  ]) {
    for (const [width, answer] of [[1280, true], [640, false]]) {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&repair=${flag}`);
      const dialog = page.locator("dialog.repair-ask");
      await dialog.waitFor();
      assert.match(await dialog.locator("h2").innerText(), title);
      assert.match(await dialog.locator("p").innerText(), /^Fix with Claude /);
      assert.ok(await dialog.locator(".repair-ask-cancel").evaluate((b) => b === document.activeElement), "Cancel has the focus");
      const box = await dialog.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width, `it fits at ${width}`);
      if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/repair-${flag}-${width}.png` });
      assert.equal(await page.evaluate(() => window.__repairAnswers), undefined, "no answer before a press");
      if (answer) await dialog.getByRole("button", { name: yes, exact: true }).click();
      else await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      assert.deepEqual(await page.evaluate(() => window.__repairAnswers), [["r1", answer]]);
      await page.close();
    }
  }
} finally {
  await browser.close();
}
