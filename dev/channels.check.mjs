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
  // Undoing it is in the channel's settings.
  await panel.getByRole("button", { name: "launch settings" }).click();
  const undo = page.getByRole("button", { name: "Undo adding it" });
  await undo.waitFor();

  const words = "Draft the launch post for Friday.";
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(words);
  await composer.press("Enter");
  const sent = page.locator(".thread .msg", { hasText: words });
  await sent.first().waitFor();
  // Something was sent in it, so it stays.
  await undo.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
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

  // A channel holding one agent: the list on the right shows that agent alone, a message naming no
  // one goes to it, and one to the Concierge is refused with the reason.
  // Each listed agent's name: a closed row on a task shows its pill instead, and its caret names it.
  const agents = { allTextContents: () => page.locator("aside.panel .agent .caret").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label").replace(/^Details for /, ""))) };
  const all = await agents.allTextContents();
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
  await page.getByRole("heading", { name: "Agents in #Mark's room" }).waitFor();
  assert.deepEqual(await agents.allTextContents(), [label]);
  assert.match(await composer.getAttribute("data-placeholder"), new RegExp(`^Message ${label} `));
  await composer.fill("Who's on this?");
  await page.getByText(`Goes to ${label}`).waitFor();
  await composer.press("Enter");
  await page.locator(".thread .msg", { hasText: "Who's on this?" }).first().waitFor();
  await composer.fill("@AD who's on this?");
  await composer.press("Enter");
  await page.getByText(/can be asked in Mark's room\. Write to one of them, or send this in General\./).first().waitFor();
  await composer.fill(`@${label} take the room's first task`);
  await composer.press("Enter");
  await page.locator(".thread .msg", { hasText: "take the room's first task" }).first().waitFor();
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channel-agents-row.png` });

  // A second channel with another agent has that one in the list, and General has them all again.
  await composer.fill("");
  await panel.getByRole("button", { name: "Add a channel" }).click();
  await name.fill("Reviews");
  await panel.locator(".channel-every").uncheck();
  const second = panel.locator(".channel-pick", { has: page.locator(".channel-agent") }).nth(1);
  const other = (await second.textContent()).trim();
  await second.locator(".channel-agent").check();
  await panel.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("heading", { name: "Agents in #Reviews" }).waitFor();
  assert.notEqual(other, label);
  assert.deepEqual(await agents.allTextContents(), [other]);
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/channel-agents-second.png` });
  await panel.locator(".channel-row", { hasText: "General" }).click();
  await page.getByRole("heading", { name: "Agents in Yoke" }).waitFor();
  assert.deepEqual(await agents.allTextContents(), all);
  console.log(`Channels: General to start, + added launch, and its message showed only in launch; Mark's room holds only ${label}, listed it alone on the right, took a message naming no one and refused one to the Concierge; Reviews listed only ${other}.`);
} finally {
  await browser.close();
}
