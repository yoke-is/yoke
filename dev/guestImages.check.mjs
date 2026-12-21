// An invited person pastes three screenshots into one message and sends it: all three reach the
// thread and the agents, and together they fit one room message. Two sets: three busy full-screen
// shots (together far past one message; main refused the second), and three of the app's own
// windows on a Retina screen, which must stay readable.
//   python3 scripts/check-ui.py --timeout 300 --base origin/main -- node dev/guestImages.check.mjs OUT_DIR
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? "after";
const ROOM_IMAGE_LIMIT = 160 * 1024;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });

/** A busy 2880×1800 screen: panels of text from edge to edge. */
async function busyShots(page) {
  return page.evaluate(() => Promise.all([0, 1, 2].map(async (n) => {
    const c = document.createElement("canvas");
    c.width = 2880; c.height = 1800;
    const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
    for (let i = 0; i < 6; i++) { g.fillStyle = `hsl(${(n * 70 + i * 40) % 360} 40% 92%)`; g.fillRect(40 + i * 470, 120, 440, 1600); }
    g.fillStyle = "#15140f";
    for (let y = 160; y < 1760; y += 34) {
      g.font = `${y % 3 ? 22 : 26}px system-ui`;
      for (let x = 60; x < 2800; x += 470) g.fillText(`Screenshot ${n + 1} line ${y}: build ${(y * 7919 + x) % 100000} failed at step ${x % 97}`, x, y);
    }
    return c.toDataURL("image/png").slice("data:image/png;base64,".length);
  })));
}

/** The app's own Chat, Board and Library, as a Retina Mac captures them. */
async function appShots() {
  const shooter = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await shooter.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
  await shooter.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await shooter.getByRole("textbox", { name: "Message", exact: true }).waitFor();
  await shooter.waitForTimeout(500);
  const shots = [await shooter.screenshot()];
  await shooter.locator(".build-views button", { hasText: "Board" }).click();
  await shooter.locator("main.board").waitFor();
  await shooter.waitForTimeout(500);
  shots.push(await shooter.screenshot());
  await shooter.getByRole("button", { name: "Library" }).first().click();
  await shooter.waitForTimeout(500);
  shots.push(await shooter.screenshot());
  await shooter.close();
  return shots.map((b) => b.toString("base64"));
}

/** Paste `pngs` (base64) as an invited person, send them with `words`, and return what the agents got. */
async function send(name, pngs, words) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&mode=guest`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await box.waitFor();
  const sizes = pngs.map((b64) => Math.floor(b64.length * 3 / 4));
  await box.evaluate((el, list) => {
    const dt = new DataTransfer();
    list.forEach((b64, n) => dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], `Screenshot ${n + 1}.png`, { type: "image/png" })));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, pngs);
  await page.waitForFunction(() => document.querySelectorAll(".composer-wrap img").length >= 3 || document.querySelector(".attach-note.error"), null, { timeout: 30_000 });
  const error = page.locator(".attach-note.error");
  if (await error.count()) {
    await page.screenshot({ path: `${out}/guest-images-${name}-${tag}.png` });
    assert.fail(`${name}: attaching failed: ${await error.textContent()}`);
  }
  assert.equal(await page.locator(".composer-wrap img").count(), 3, `${name}: three attached`);
  await box.fill(words);
  await box.press("Enter");
  await page.waitForFunction((w) => [...document.querySelectorAll(".thread .msg")].some((m) => m.textContent.includes(w) && m.querySelectorAll("img").length >= 3), words, { timeout: 15_000 });
  await page.screenshot({ path: `${out}/guest-images-${name}-${tag}.png` });
  const ticket = await page.evaluate((w) => window.__yokeTickets.findLast((t) => t.body.includes(w)), words);
  const pictures = [...ticket.body.matchAll(/!\[[^\]]*\]\((data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+)\)/g)].map((m) => m[1]);
  const dims = await page.evaluate((urls) => Promise.all(urls.map(async (u) => { const i = new Image(); i.src = u; await i.decode(); return i.naturalWidth; })), pictures);
  await page.close();
  console.log(JSON.stringify({ name, pastedBytes: sizes, sentBytes: pictures.map((p) => p.length), widths: dims }));
  assert.equal(pictures.length, 3, `${name}: all three pictures reach the agents`);
  assert.ok(pictures.reduce((n, p) => n + p.length, 0) <= ROOM_IMAGE_LIMIT, `${name}: together they fit one room message`);
  return { sizes, dims };
}

try {
  const scratch = await browser.newPage();
  const busy = await busyShots(scratch);
  await scratch.close();
  const dense = await send("busy", busy, "Here's what I see on all three.");
  assert.ok(dense.sizes.every((s) => s > 2_000_000), `busy screenshots are large PNGs: ${dense.sizes}`);
  const windows = await appShots();
  const app = await send("app", windows, "These are the three windows.");
  assert.ok(app.dims.every((w) => w >= 1000), `the app's windows stay readable: ${app.dims}`);

  // Six at once: five are kept, and the note says to send the rest in another message.
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&mode=guest`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await box.waitFor();
  await box.evaluate((el, list) => {
    const dt = new DataTransfer();
    list.forEach((b64, n) => dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], `Screenshot ${n + 1}.png`, { type: "image/png" })));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, [...windows, ...windows]);
  await page.locator(".attach-note.error").waitFor({ timeout: 30_000 });
  assert.equal(await page.locator(".composer-wrap img").count(), 5, "five pictures kept");
  assert.match(await page.locator(".attach-note.error").textContent(), /A message can carry 5 pictures\. Send the rest in another message\./);
  await page.screenshot({ path: `${out}/guest-images-six-${tag}.png` });
  await page.close();
  console.log("guest images: OK");
} finally {
  await browser.close();
}
