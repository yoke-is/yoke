// Headless check, with the app's own registration: drag over part of the window, press the life-buoy set apart
// from the other actions, and exactly one ticket of type bug goes, with the selection's words and picture. The
// panel then thanks the person, and a comment answers in that same ticket. A failure says so and can be tried again.
//   python3 scripts/check-ui.py -- node dev/selectionSupport.check.mjs [OUT_DIR]
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const out = process.argv[2];
const browser = await chromium.launch({ headless: true });
const errors = [];
async function open(query = "") {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none${query}`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached", timeout: 90_000 });
  await page.evaluate(async () => {
    const app = await import("/src/app.ts");
    app.setMode({ kind: "view" });
    app.setView("chat");
    window.__sent = [];
    const mock = window.__TAURI_INTERNALS__;
    const invoke = mock.invoke.bind(mock);
    mock.invoke = (cmd, args, o) => {
      if (cmd.startsWith("support_ticket_") && cmd !== "support_ticket_read") window.__sent.push({ cmd, ...args });
      return invoke(cmd, args, o);
    };
    const card = document.createElement("div");
    card.id = "selected-card";
    card.setAttribute("data-yoke-context", JSON.stringify({ kind: "region", text: "Save is greyed out" }));
    card.style.cssText = "position: fixed; left: 420px; top: 300px; width: 220px; height: 90px; background: #ddd; z-index: 20";
    document.body.append(card);
  });
  return page;
}
async function select(page) {
  const { x, y, width, height } = await page.locator("#selected-card").boundingBox();
  await page.mouse.move(x + 2, y + 2);
  await page.mouse.down();
  await page.mouse.move(x + width - 2, y + height - 2, { steps: 5 });
  await page.mouse.up();
  const viewer = page.getByRole("dialog", { name: "Selection" });
  await viewer.waitFor();
  return viewer;
}
const shot = async (page, name) => { if (out) await page.screenshot({ path: `${out}/${name}.png` }); };
const sent = (page) => page.evaluate(() => window.__sent);

try {
  const page = await open();
  const viewer = await select(page);
  const main = viewer.getByRole("group", { name: "Image actions" });
  const support = viewer.getByRole("group", { name: "Support" });
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 860 });
    const [a, b] = [await main.boundingBox(), await support.boundingBox()];
    assert.ok(b.x >= a.x + a.width + 4 || b.y >= a.y + a.height + 4, `the two boxes touch at ${width}px`);
    assert.ok(a.x >= 0 && b.x >= 0 && b.x + b.width <= width, `a box is off screen at ${width}px`);
    await shot(page, `support-1-icon-${width}`);
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  assert.deepEqual(await sent(page), [], "nothing goes before the press");
  await support.getByRole("button", { name: "Get support" }).dblclick();
  const panel = page.locator("aside.ticket-panel");
  await panel.locator(".ticket-thanks").waitFor();
  const [made, ...more] = await sent(page);
  assert.deepEqual(more, [], "one ticket from a double press");
  assert.equal(made.cmd, "support_ticket_create");
  assert.equal(made.bug, true);
  assert.match(made.message, /^About \S.*\n\nProject “/);
  assert.match(made.message, /\nkind: region, text: Save is greyed out$/);
  assert.match(made.picture, /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/);
  assert.ok(made.picture.length <= 400 * 1024);
  assert.match((await panel.locator(".ticket-top").innerText()).replace(/\s+/g, " "), /^Thank you\. Yoke's support team has this picture and the text of what you selected\. Created ticket #42 /);
  const [thanks, body] = [await panel.locator(".ticket-thanks").boundingBox(), await panel.locator(".side-panel-body").boundingBox()];
  assert.ok(thanks.y >= body.y, "the thank-you is scrolled out of view");
  await shot(page, "support-2-filed");
  const box = panel.locator("textarea.ticket-box");
  assert.equal(await box.getAttribute("placeholder"), "Add a comment (optional)");
  await box.fill("It started today");
  await box.press("Enter");
  await panel.locator(".ticket-line.mine").nth(1).waitFor();
  assert.deepEqual((await sent(page)).slice(1), [{ cmd: "support_ticket_send", number: 42, message: "It started today" }]);

  // A picture over the limit is made smaller by the browser before it goes.
  await page.evaluate(async () => {
    const c = Object.assign(document.createElement("canvas"), { width: 1600, height: 1000 });
    const g = c.getContext("2d"), noise = g.createImageData(1600, 1000);
    for (let i = 0; i < noise.data.length; i++) noise.data[i] = i % 4 === 3 ? 255 : (i * 7919) % 251 ^ (i >> 7) % 256;
    g.putImageData(noise, 0, 0);
    window.__big = c.toDataURL("image/png").length;
    const { bugReport } = await import("/src/help.ts");
    bugReport()((await import("/src/app.ts")).selectedProject(), { context: "", picture: c.toDataURL("image/png") });
  });
  await page.waitForFunction(() => window.__sent.length === 3);
  assert.ok(await page.evaluate(() => window.__big) > 400 * 1024, "the picture starts over the limit");
  const big = (await sent(page))[2];
  assert.match(big.picture, /^data:image\/jpeg;base64,/);
  assert.ok(big.picture.length <= 400 * 1024);

  // From any other screen the panel shows beside it, saying what became of the press, and what was typed there stays.
  for (const kind of ["settings", "inbox", "people", "add"]) {
    const page = await open("&support=fail");
    await page.evaluate(async (kind) => (await import("/src/app.ts")).setMode({ kind }), kind);
    const typed = page.locator("main input[type=text], main input:not([type])").first();
    if (kind === "add") await typed.fill("zqxv");
    await (await select(page)).getByRole("button", { name: "Get support" }).click();
    const panel = page.locator("aside.ticket-panel");
    await panel.getByRole("button", { name: "Try again" }).waitFor({ timeout: 5000 });
    assert.equal(await page.evaluate(async () => (await import("/src/app.ts")).state.mode.kind), kind);
    if (kind === "add") assert.equal(await typed.inputValue(), "zqxv", "what was typed in Add project is lost");
    const [side, main] = [await panel.boundingBox(), await page.locator("main").boundingBox()];
    assert.ok(side.x >= main.x + main.width - 1 && side.x + side.width <= 1281, `the panel covers ${kind}`);
    await shot(page, `support-4-${kind}`);
    await page.evaluate(async () => (await import("/src/app.ts")).setMode({ kind: "view" }));
    await panel.waitFor();
    await page.evaluate(async (kind) => (await import("/src/app.ts")).setMode({ kind: kind === "inbox" ? "settings" : "inbox" }), kind);
    await panel.waitFor({ state: "detached", timeout: 5000 });
    await page.close();
  }

  // All of the person's tickets open over it in the same panel, and one picked there stays beside Settings too.
  const away = await open();
  await away.evaluate(async () => (await import("/src/app.ts")).setMode({ kind: "settings" }));
  await (await select(away)).getByRole("button", { name: "Get support" }).click();
  const filed = away.locator("aside.ticket-panel");
  await filed.locator(".ticket-thanks").waitFor();
  assert.equal(await filed.getByRole("button", { name: "View all your tickets" }).count(), 1);
  await filed.getByRole("button", { name: "View all your tickets" }).click();
  const list = away.locator("aside.ticket-list-panel");
  await list.locator(".ticket-row").nth(1).waitFor();
  await shot(away, "support-5-list");
  await list.locator(".ticket-row").nth(1).click();
  await filed.locator(".ticket-line:not(.mine)").first().waitFor({ timeout: 5000 });
  assert.equal(await away.evaluate(async () => (await import("/src/app.ts")).state.mode.kind), "settings");
  await away.close();

  const down = await open("&support=fail");
  await (await select(down)).getByRole("button", { name: "Get support" }).click();
  const failed = down.locator("aside.ticket-panel");
  await failed.getByRole("button", { name: "Try again" }).waitFor();
  assert.equal(await failed.getByRole("alert").first().innerText(), "Not sent. Support on yoke.is can't be reached right now. Try again in a few minutes.");
  assert.equal(await failed.locator(".ticket-thanks").count(), 0);
  assert.equal(await failed.locator("textarea").isVisible(), false);
  await shot(down, "support-3-failed");
  await failed.getByRole("button", { name: "Try again" }).click();
  await down.waitForFunction(() => window.__sent.length === 2);
  assert.deepEqual(errors, []);
  console.log("Get support: one press makes one bug ticket with the selection and its picture.");
} finally {
  await browser.close();
}
