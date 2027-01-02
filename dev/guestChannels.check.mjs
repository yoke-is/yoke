// An invited person's Channels panel: the channels they can read and no other, each with only its
// own messages, and a message sent in one stays there. With an older host it says why it lists none.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const shot = async (page, name) => process.env.SHOT_DIR && page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&demochannels&${query}`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    // A Viewer has no box to write in.
    if (!query.includes("access=viewer")) await page.getByRole("textbox", { name: "Message", exact: true }).waitFor();
  };
  const panel = page.getByRole("navigation", { name: "Channels" });
  const names = () => panel.locator(".channel-name").allTextContents();

  await open("members=3&relay=up");
  await panel.getByText("hiring").waitFor();
  assert.deepEqual(await names(), ["design", "hiring", "General", "launch"]);
  await panel.locator('[data-channel="c-launch"]').click();
  await shot(page, "host-channels");

  await page.evaluate(() => localStorage.clear());
  await open("mode=guest");
  await panel.getByText("launch").waitFor();
  assert.deepEqual(await names(), ["design", "General", "launch"], "never the one he isn't in");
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
  // A channel he can read is a pill that opens it; one he can't is only the words he typed.
  await box.fill("As said in #design and #hiring.");
  await box.press("Enter");
  const pills = page.locator(".thread .msg", { hasText: "As said in" }).locator(".channel-mention");
  await pills.first().waitFor();
  assert.deepEqual(await pills.allTextContents(), ["#design"]);
  await panel.locator('[data-channel="general"]').click();
  await said.waitFor({ state: "detached" });
  await panel.locator('[data-channel="c-launch"]').click();
  await said.waitFor();

  // A narrow window has the channels above the thread, which still scrolls and fills it.
  await page.setViewportSize({ width: 400, height: 800 });
  await page.locator(".window.compact-guest").waitFor();
  const [strip, thread] = [await panel.boundingBox(), await page.locator(".thread-box > .thread").boundingBox()];
  assert.ok(strip.y + strip.height <= thread.y + 1 && thread.width > 350, `the channels aren't above the thread: ${JSON.stringify([strip, thread])}`);
  await said.waitFor();
  await shot(page, "guest-narrow");
  await page.setViewportSize({ width: 1280, height: 800 });

  // A channel holding one agent lists that agent alone, and a message naming no one goes to it.
  await page.evaluate(() => localStorage.clear());
  await open("mode=guest&channelagents");
  // Each listed agent's name: a closed row on a task shows its pill instead, and its caret names it.
  const rows = page.locator("aside.panel .agent .caret");
  const listed = { allTextContents: () => rows.evaluateAll((els) => els.map((el) => el.getAttribute("aria-label").replace(/^Details for /, ""))) };
  await rows.nth(1).waitFor();
  await panel.locator('[data-channel="c-build"]').click();
  await page.getByRole("heading", { name: "Agents in #build" }).waitFor();
  assert.deepEqual(await listed.allTextContents(), ["mock"]);
  assert.equal(await panel.locator(".channel-settings").count(), 0, "changing a channel is the owner's");
  assert.match(await page.locator(".composer-wrap [data-placeholder]").first().getAttribute("data-placeholder"), /^Message mock /);
  await box.fill("Is the build green?");
  await box.press("Enter");
  await page.locator(".thread .msg", { hasText: "Is the build green?" }).first().waitFor();
  await shot(page, "guest-channel-agents");
  await box.fill("@AD is the build green?");
  await box.press("Enter");
  await page.getByText("Only @mock can be asked in build.").first().waitFor();
  await page.evaluate(() => localStorage.clear());

  // An invited Admin adds a public channel, then a private one for Ana, and can undo each while empty.
  await open("mode=guest&access=owner");
  await panel.getByText("launch").waitFor();
  const add = panel.getByRole("button", { name: "New channel" });
  await add.click();
  await panel.getByLabel("Channel name").fill("press");
  await panel.getByText("Everyone in the project").waitFor();
  await shot(page, "owner-add-form");
  await panel.getByRole("button", { name: "Add", exact: true }).click();
  await panel.locator(".channel-row.current", { hasText: "press" }).waitFor();
  // In it from the start: Leave beside Undo, and nothing to join.
  await panel.getByRole("button", { name: "Leave press", exact: true }).waitFor();
  assert.equal(await panel.getByRole("button", { name: "Join press", exact: true }).count(), 0);
  assert.equal(await panel.getByRole("button", { name: "Undo", exact: true }).count(), 1);
  await shot(page, "owner-public-added");
  await add.click();
  await panel.getByLabel("Channel name").fill("plans");
  await panel.getByText("Everyone in the project").click();
  await panel.getByText("Ana", { exact: true }).click();
  assert.equal(await panel.getByText("Kim Lee").count(), 0, "not someone still waiting to be let in");
  await shot(page, "owner-add-private");
  await panel.getByRole("button", { name: "Add", exact: true }).click();
  const plans = panel.locator(".channel-row.current", { hasText: "plans" });
  await plans.waitFor();
  assert.equal(await panel.locator(".channel-settings, .channel-people-edit").count(), 0, "changing a channel is the host's");
  await shot(page, "owner-private-added");
  await panel.getByRole("button", { name: "Undo", exact: true }).click();
  await plans.waitFor({ state: "detached" });
  assert.ok((await names()).includes("press"));
  await page.evaluate(() => localStorage.clear());

  // A public channel he hasn't joined has Join by its name; Leave, once he opens it, undoes it.
  // A Viewer has both too.
  const [light, dark] = [["light", "rgb(21, 20, 15)", "rgb(255, 255, 255)"], ["dark", "rgb(239, 236, 228)", "rgb(24, 23, 21)"]];
  for (const [access, [colorScheme, ink, paper]] of [["collaborator", light], ["collaborator", dark], ["viewer", light]]) {
    const as = access === "viewer" ? "viewer" : "guest";
    await page.emulateMedia({ colorScheme });
    await page.evaluate(() => localStorage.clear());
    await open(`mode=guest&joinchannel&access=${access}`);
    const join = panel.getByRole("button", { name: "Join engineering", exact: true });
    await join.waitFor();
    assert.equal(await panel.locator(".channel-join").count(), 1, "only the one he isn't in");
    const [name, at] = [await panel.locator('[data-channel="c-engineering"] .channel-name').boundingBox(), await join.boundingBox()];
    assert.ok(at.x >= name.x + 40 && Math.abs(at.y + at.height / 2 - name.y - name.height / 2) < 4, `Join isn't right of the name: ${JSON.stringify([name, at])}`);
    const look = await join.evaluate((b) => { const s = getComputedStyle(b); return [s.borderColor, s.color, s.backgroundColor]; });
    assert.deepEqual(look, ["rgb(255, 178, 0)", ink, paper], "amber stroke, the text's colour on the page's");
    await shot(page, `${as}-join-${colorScheme}`);
    await join.click();
    await join.waitFor({ state: "detached" });
    await panel.locator('[data-channel="c-engineering"]').click();
    const leave = panel.getByRole("button", { name: "Leave engineering", exact: true });
    await leave.waitFor();
    await shot(page, `${as}-joined-${colorScheme}`);
    await leave.click();
    await join.waitFor();
  }
  await page.setViewportSize({ width: 400, height: 800 });
  await page.locator(".window.compact-guest").waitFor();
  await panel.getByRole("button", { name: "Join engineering", exact: true }).scrollIntoViewIfNeeded();
  await shot(page, "guest-join-narrow");
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => localStorage.clear());

  await open("mode=guest&oldhost");
  await page.locator(".thread").getByText("Launch is Thursday").waitFor();
  await panel.getByText("The channel list hasn't arrived yet").waitFor();
  assert.deepEqual(await names(), [], "an older host shares no channels");
  await shot(page, "guest-no-channels");
  await page.setViewportSize({ width: 400, height: 800 });
  await page.locator(".window.compact-guest").waitFor();
  const [note, whole] = [await panel.boundingBox(), await page.locator(".thread-box > .thread").boundingBox()];
  assert.ok(note.y + note.height <= whole.y + 1 && note.height < 120 && whole.height > 200, `the note takes the thread's room: ${JSON.stringify([note, whole])}`);
  await shot(page, "guest-no-channels-narrow");
  console.log("Guest channels: a Viewer joins and leaves one too, General, launch and design listed, hiring never named, a message sent in launch stays there, build lists and writes to its one agent, engineering is joined and left, an Admin adds a public and a private one, and a panel that says why it lists none with an older host.");
} finally {
  await browser.close();
}
