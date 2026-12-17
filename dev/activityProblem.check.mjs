// Shows a project's activity failure as a line in its chat, and takes it away once a read works.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const why = "Couldn't read the agents' activity on studio-mac. Yoke tries again in five minutes.";
  await page.evaluate(async (why) => {
    const { state, render } = await import("/src/app.ts");
    const { chat } = await import("/src/chat.ts");
    chat.activityError.set(state.selected, why);
    render();
  }, why);
  const line = page.locator(".activity-problem");
  await line.waitFor();
  assert.equal(await line.textContent(), why);
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/activity-problem-${process.env.SHOT_TAG ?? "after"}.png` });
  await page.evaluate(async () => {
    const { state, render } = await import("/src/app.ts");
    const { chat } = await import("/src/chat.ts");
    chat.activityError.delete(state.selected);
    render();
  });
  await line.waitFor({ state: "detached" });
  console.log("The activity failure showed as one line in the project's chat and went away once cleared.");
} finally {
  await browser.close();
}
