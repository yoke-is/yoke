// The chat's Channels panel: General to start, + adds a named channel, and a message sent in a
// channel stays there. A channel holding only some agents takes a message only to one of them.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const panel = page.getByRole("navigation", { name: "Channels" });
  const rows = panel.locator(".channel-row .channel-name");
  await rows.first().waitFor();
  assert.deepEqual(await rows.allTextContents(), ["General"]);

  await panel.getByRole("button", { name: "Add a channel" }).click();
  const name = panel.getByRole("textbox", { name: "Channel name" });
  await name.fill("launch");
  await name.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".channels .channel-row").length === 2);
  assert.deepEqual(await rows.allTextContents(), ["General", "launch"]);
  assert.equal(await panel.locator(".channel-row.current .channel-name").textContent(), "launch");
  await panel.getByRole("button", { name: "Undo" }).waitFor();

  const words = "Draft the launch post for Friday.";
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(words);
  await composer.press("Enter");
  const sent = page.locator(".thread .msg", { hasText: words });
  await sent.first().waitFor();
  // Something was sent in it, so it stays.
  await panel.getByRole("button", { name: "Undo" }).waitFor({ state: "detached" });
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channels-${process.env.SHOT_TAG ?? "after"}.png` });

  await panel.locator(".channel-row", { hasText: "General" }).click();
  await sent.first().waitFor({ state: "detached" });
  await panel.locator(".channel-row", { hasText: "launch" }).click();
  await sent.first().waitFor();

  // A taken name is refused, with the reason.
  await panel.getByRole("button", { name: "Add a channel" }).click();
  await name.fill("General");
  await name.press("Enter");
  await panel.getByRole("alert").filter({ hasText: "There's already a channel named General." }).waitFor();
  await name.press("Escape");

  // A channel holding one agent: a message to the Concierge there is refused with the reason, and
  // one to that agent goes.
  await panel.getByRole("button", { name: "Add a channel" }).click();
  await name.fill("Mark's room");
  await panel.locator(".channel-every").uncheck();
  const pick = panel.locator(".channel-pick", { has: page.locator(".channel-agent") }).first();
  const label = (await pick.textContent()).trim();
  await pick.locator(".channel-agent").check();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channel-agents-choice.png` });
  await panel.getByRole("button", { name: "Add", exact: true }).click();
  const marks = panel.locator(".channel-row.current");
  await marks.locator(".channel-agents").filter({ hasText: label }).waitFor();
  assert.equal(await marks.locator(".channel-name").textContent(), "Mark's room");
  await composer.fill("Who's on this?");
  await composer.press("Enter");
  await page.getByText(/can be asked in Mark's room\. Write to one of them, or send this in General\./).first().waitFor();
  await composer.fill(`@${label} take the room's first task`);
  await composer.press("Enter");
  await page.locator(".thread .msg", { hasText: "take the room's first task" }).first().waitFor();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channel-agents-row.png` });
  console.log(`Channels: General to start, + added launch, and its message showed only in launch; Mark's room holds only ${label}, refused a message to the Concierge and took one to ${label}.`);
} finally {
  await browser.close();
}
