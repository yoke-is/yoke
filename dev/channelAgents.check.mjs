// Changing the agents a channel holds: Agents opens the list, Save changes it, Undo sets the earlier
// one back, and an agent retired since is marked on the channel and in the list.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const shot = async (name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` }); };
  const panel = page.getByRole("navigation", { name: "Channels" });
  await panel.locator(".channel-row").first().waitFor();
  await panel.getByRole("button", { name: "Add a channel" }).click();
  await panel.getByRole("textbox", { name: "Channel name" }).fill("room");
  await panel.locator(".channel-every").uncheck();
  await panel.locator('.channel-agent[value="app"]').check();
  await panel.getByRole("button", { name: "Add", exact: true }).click();
  const row = panel.locator(".channel-row.current");
  const held = (text) => row.locator(".channel-agents").filter({ hasText: new RegExp(`^${text}$`) }).waitFor();
  await held("app");

  const form = panel.locator(".channel-agents-form");
  await panel.locator(".channel-agents-edit").click();
  await form.locator('.channel-agent[value="reviewer"]').check();
  await shot("channel-agents-change");
  await form.getByRole("button", { name: "Save" }).click();
  await held("app, reviewer");
  await panel.getByRole("button", { name: "Undo change" }).click();
  await held("app");

  // None ticked is refused, with the reason in the form.
  await panel.locator(".channel-agents-edit").click();
  await form.locator('.channel-agent[value="app"]').uncheck();
  await form.getByRole("button", { name: "Save" }).click();
  await form.getByRole("alert").filter({ hasText: "Choose at least one agent, or let every agent in." }).waitFor();
  await form.locator('.channel-agent[value="app"]').check();
  await form.locator('.channel-agent[value="reviewer"]').check();
  await form.getByRole("button", { name: "Save" }).click();
  await held("app, reviewer");

  const gone = panel.locator("p.channel-gone");
  assert.equal(await gone.count(), 0);
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("agent_retire", { id: "01SEEDLOCAL", cook: "reviewer" }));
  await gone.filter({ hasText: "reviewer isn't in this project any more." }).waitFor();
  await panel.locator(".channel-agents-edit").click();
  await form.locator(".channel-pick", { hasText: "reviewer" }).getByText("not in the project").waitFor();
  await shot("channel-agents-retired");
  await form.locator('.channel-agent[value="reviewer"]').uncheck();
  await form.getByRole("button", { name: "Save" }).click();
  await held("app");
  await gone.waitFor({ state: "detached" });
  console.log("Channel agents: room changed from app to app and reviewer, Undo set app back, and reviewer, retired, was marked and taken out.");
} finally {
  await browser.close();
}
