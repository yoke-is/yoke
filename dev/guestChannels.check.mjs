// An invited person's Channels panel: the channels they can read and no other, each with only its
// own messages, and a message sent in one stays there. With an older host there is no panel.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const shot = async (page, name) => process.env.SHOT_DIR && page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&demochannels&${query}`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await page.getByRole("textbox", { name: "Message", exact: true }).waitFor();
  };
  const panel = page.getByRole("navigation", { name: "Channels" });
  const names = () => panel.locator(".channel-name").allTextContents();

  await open("members=3&relay=up");
  await panel.getByText("hiring").waitFor();
  assert.deepEqual(await names(), ["General", "launch", "design", "hiring"]);
  await panel.locator('[data-channel="c-launch"]').click();
  await shot(page, "host-channels");

  await page.evaluate(() => localStorage.clear());
  await open("mode=guest");
  await panel.getByText("launch").waitFor();
  assert.deepEqual(await names(), ["General", "launch", "design"], "never the one he isn't in");
  assert.equal(await panel.locator(".channel-add").count(), 0);
  assert.equal(await page.getByText("candidates for the support role").count(), 0);
  await shot(page, "guest-general");
  await panel.locator('[data-channel="c-design"]').click();
  await page.locator(".thread").getByText("settle the icon").waitFor();
  assert.equal(await page.locator(".thread").getByText("Launch is Thursday").count(), 0);
  await shot(page, "guest-private-channel");
  await panel.locator('[data-channel="c-launch"]').click();
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await box.fill("The pricing page is ready to check.");
  await box.press("Enter");
  const said = page.locator(".thread").getByText("The pricing page is ready to check.");
  await said.waitFor();
  await shot(page, "guest-channel");
  await panel.locator('[data-channel="general"]').click();
  await said.waitFor({ state: "detached" });
  await panel.locator('[data-channel="c-launch"]').click();
  await said.waitFor();

  // A narrow window has the channels above the thread, which still scrolls and fills it.
  await page.setViewportSize({ width: 400, height: 800 });
  await page.locator(".window.compact-guest").waitFor();
  const [strip, thread] = [await panel.boundingBox(), await page.locator(".thread-box > .thread").boundingBox()];
  assert.ok(strip.y + strip.height <= thread.y + 1 && thread.width > 350, `beside each other: ${JSON.stringify([strip, thread])}`);
  await said.waitFor();
  await shot(page, "guest-narrow");
  await page.setViewportSize({ width: 1280, height: 800 });

  await open("mode=guest&oldhost");
  await page.locator(".thread").getByText("Launch is Thursday").waitFor();
  assert.equal(await panel.count(), 0, "an older host shares no channels");
  console.log("Guest channels: General, launch and design listed, hiring never named, a message sent in launch stays there, and no panel with an older host.");
} finally {
  await browser.close();
}
