// A channel for chosen people: + offers everyone in the project or only those ticked, the row
// says who it is for, its settings change it and Undo there sets the earlier list back.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&members=3&relay=up`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const panel = page.getByRole("navigation", { name: "Channels" });
  await panel.locator(".channel-row").first().waitFor();

  await panel.getByRole("button", { name: "Add a channel" }).click();
  await panel.getByRole("textbox", { name: "Channel name" }).fill("plans");
  const note = panel.locator(".channel-note");
  assert.equal(await note.textContent(), "From now on, only you and the people chosen can read what's said here.");
  await panel.locator(".channel-everyone").uncheck();
  await panel.locator(".channel-pick", { hasText: "Sam Ortiz" }).locator(".channel-person").check();
  await panel.locator(".channel-pick", { hasText: "Priya Nair" }).locator(".channel-person").check();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channel-people-choice.png` });
  await panel.getByRole("button", { name: "Add", exact: true }).click();
  const row = panel.locator(".channel-row.current");
  await row.locator(".channel-people").filter({ hasText: "for you + 2" }).waitFor();
  assert.equal(await row.getAttribute("title"), "Meant for you, Sam Ortiz and Priya Nair. From now on, only you and the people chosen can read what's said here.");

  const gear = panel.locator(".channel-settings");
  await gear.click();
  const form = page.locator(".channel-settings-panel");
  await form.locator(".channel-pick", { hasText: "Priya Nair" }).locator(".channel-person").uncheck();
  await form.locator(".channel-settings-save").click();
  await row.locator(".channel-people").filter({ hasText: "for you + 1" }).waitFor();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channel-people-changed.png` });
  await gear.click();
  await form.locator(".channel-people-undo").click();
  await row.locator(".channel-people").filter({ hasText: "for you + 2" }).waitFor();
  await form.locator(".channel-people-undo").waitFor({ state: "detached" });
  assert.equal(await panel.locator(".channel-old").count(), 0, "everyone here can read it");

  // Priya's Yoke is too old to read a private channel: said before one is made, and on it after.
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&members=3&relay=up&oldyoke`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await panel.locator(".channel-row").first().waitFor();
  await panel.getByRole("button", { name: "Add a channel" }).click();
  await panel.getByRole("textbox", { name: "Channel name" }).fill("budget");
  await panel.locator(".channel-everyone").uncheck();
  await panel.locator(".channel-pick", { hasText: "Priya Nair" }).getByText("needs newest Yoke").waitFor();
  assert.equal(await panel.locator(".channel-pick .channel-old").count(), 1);
  await panel.locator(".channel-pick", { hasText: "Priya Nair" }).locator(".channel-person").check();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channel-old-choice.png` });
  await panel.getByRole("button", { name: "Add", exact: true }).click();
  await panel.getByText("Priya Nair can't read this until they open this project in the newest Yoke for Mac.").waitFor();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channel-old-row.png` });

  // On the project's server a private channel stays private: said before one is added.
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&members=3&relay=up&movedproject`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await panel.locator(".channel-row").first().waitFor();
  await panel.getByRole("button", { name: "Add a channel" }).click();
  await panel.locator(".channel-everyone").uncheck();
  await panel.getByText("it can't be opened to everyone again").waitFor({ timeout: 5000 });
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channel-people-moved-${process.env.SHOT_TAG ?? "after"}.png` });
  console.log("Channel people: plans made for Sam and Priya, changed to Sam alone, and Undo set both back; Priya is marked as needing the newest Yoke.");
} finally {
  await browser.close();
}
