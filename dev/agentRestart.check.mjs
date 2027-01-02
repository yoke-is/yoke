// Restart in the ⋯ menu of an agent held for a turn that was never seen to end: it says what it keeps
// and what it ends, shows it is under way, and is gone once the agent is back.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&heldrestart`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const shot = async (name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` }); };
  // The ⋯ shows on hover.
  const open = async (name) => {
    const more = page.locator(`button.more-btn[aria-label="More for ${name}"]`).first();
    await page.locator("li.agent", { has: more }).first().hover();
    await more.click();
  };
  const menu = page.locator(".agent-menu");

  await open("app");
  await menu.waitFor();
  assert.equal(await menu.getByRole("menuitem", { name: "Restart", exact: true }).count(), 0);
  await page.keyboard.press("Escape");

  const held = page.locator("li.agent", { has: page.locator('button.more-btn[aria-label="More for reviewer"]') }).first().locator(".peek");
  assert.notEqual(await held.innerText(), "", "a closed row says why its agent is held");
  await open("reviewer");
  const restart = menu.getByRole("menuitem", { name: "Restart", exact: true });
  await restart.waitFor();
  assert.match(await restart.innerText(), /It keeps its conversation\. If its last turn is still running, that turn ends\./);
  await shot("agent-restart-menu");
  await restart.click();
  await open("reviewer");
  await menu.getByText("Restarting…").waitFor();
  assert.equal(await restart.count(), 0);
  await shot("agent-restart-under-way");
  await menu.getByText("Restarting…").waitFor({ state: "detached" });
  assert.equal(await restart.count(), 0);
  await held.waitFor({ state: "detached" });
  await shot("agent-restart-back");
} finally {
  await browser.close();
}
