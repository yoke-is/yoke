// python3 scripts/check-ui.py --base origin/main -- node dev/pictureActions.check.mjs OUT_DIR
// A reply with five pictures: each has Copy and Download beside the thumbs and Sketch, and the
// message has Download all. Copy leaves the picture on the clipboard, and a download asks for the
// message's own bytes under the picture's caption.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { openReplies } from "./threadFixture.mjs";

const out = process.argv[2] ?? ".";
const tag = process.env.SHOT_TAG ?? "after";
mkdirSync(out, { recursive: true });
const HERE = "01SEEDLOCAL";
const CAPTIONS = ["Calm paper", "Night shift", "Bold poster", "Soft grid", "Field notes"];
const COLORS = ["#e9dcc3", "#1f2a44", "#d4552d", "#8fb8a8", "#6b7f3a"];
const now = Date.now();

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // Real pictures, the third a JPEG, drawn here so their bytes are known.
  await page.goto("about:blank");
  const pictures = await page.evaluate(([captions, colors]) => captions.map((name, i) => {
    const c = Object.assign(document.createElement("canvas"), { width: 480, height: 270 });
    const g = c.getContext("2d");
    g.fillStyle = colors[i]; g.fillRect(0, 0, 480, 270);
    g.fillStyle = "#ffffffcc"; g.fillRect(40, 40, 400, 60); g.fillRect(40, 130, 180 + i * 40, 100);
    return { name, data: c.toDataURL(i === 2 ? "image/jpeg" : "image/png") };
  }), [CAPTIONS, COLORS]);
  const text = ["Five concepts for the landing page.", ...pictures.map((p) => `![${p.name}](${p.data})`)].join("\n\n");
  const seed = [`yoke-mock-thread-${HERE}`, [
    { type: "sent", id: "01CONCEPTS", at: now - 180_000, to: HERE, label: "AD", text: "Draw five concepts" },
    { type: "reply", id: "01CONCEPTS", at: now - 120_000, file: "a.md", seq: null, is_final: true, text },
  ]];
  await page.addInitScript(([key, events]) => localStorage.setItem(key, JSON.stringify(events)), seed);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await openReplies(page, "Five concepts for the landing page.");
  const msg = page.locator(".thread-panel .msg").filter({ hasText: "Five concepts for the landing page." }).last();
  const media = msg.locator(".message-media");
  await media.nth(4).waitFor();
  // Hover scrolls too, and retries if a redraw replaces the picture while it is settling.
  await media.nth(0).hover();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${out}/picture-actions-${tag}.png` });

  assert.equal(await media.count(), 5);
  for (let i = 0; i < 5; i++) {
    const spoken = await media.nth(i).getByRole("toolbar").ariaSnapshot();
    assert.deepEqual([...spoken.matchAll(/button "([^"]+)"/g)].map((m) => m[1]), ["Thumbs up", "Thumbs down", "Copy picture", "Download picture", "Sketch"]);
  }
  // A caption beside or under its toolbar keeps its words whole.
  const captions = () => media.evaluateAll((els) => els.map((el) => {
    const caption = el.querySelector(".media-caption");
    const words = document.createRange();
    words.selectNodeContents(caption);
    return new Set([...words.getClientRects()].map((r) => Math.round(r.top))).size;
  }));
  assert.deepEqual(await captions(), [1, 1, 1, 1, 1], "each caption is on one line");
  const asked = () => page.evaluate(() => window.saved ?? []);
  const toast = (words) => page.locator(".toast", { hasText: words }).waitFor({ timeout: 5000 });

  // Copied: a PNG on the clipboard, for the JPEG too, that draws as the picture does.
  for (const i of [0, 2]) {
    await media.nth(i).hover();
    await media.nth(i).getByRole("button", { name: "Copy picture" }).click();
    await media.nth(i).getByRole("button", { name: "Copied" }).waitFor({ timeout: 5000 });
    const copied = await page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      const bitmap = await createImageBitmap(await item.getType("image/png"));
      const c = Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height });
      const g = c.getContext("2d");
      g.drawImage(bitmap, 0, 0);
      return { types: item.types, size: [bitmap.width, bitmap.height], corner: [...g.getImageData(5, 5, 1, 1).data.slice(0, 3)] };
    });
    console.log(`copied ${CAPTIONS[i]}: ${JSON.stringify(copied)}`);
    assert.deepEqual([copied.types, copied.size], [["image/png"], [480, 270]]);
    const want = [1, 3, 5].map((at) => parseInt(COLORS[i].slice(at, at + 2), 16));
    assert.ok(copied.corner.every((v, k) => Math.abs(v - want[k]) <= 4), `${copied.corner} is ${want}`);
  }

  await media.nth(2).getByRole("button", { name: "Download picture" }).click();
  await toast("Saved Bold poster.jpg to Downloads.");
  assert.deepEqual((await asked())[0], [pictures[2]]);

  await msg.locator(":scope > .who").hover();
  const all = msg.locator(".who-tools").getByRole("button", { name: "Download all 5 pictures" });
  await all.hover();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${out}/picture-download-all-${tag}.png` });
  await page.evaluate(() => { window.__downloadMs = 3000; });
  await all.click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".thread-panel .download-all")).opacity === "0.5", null, { timeout: 5000 });
  await all.click();
  await toast("Saved 5 pictures to Downloads.");
  await page.screenshot({ path: `${out}/picture-saved-${tag}.png` });
  assert.deepEqual((await asked()).slice(1), [pictures], "one press or two, saved once, with every picture's own bytes");

  await page.evaluate(() => { window.__downloadFails = true; });
  await all.click();
  await page.locator(".toast", { hasText: "Couldn't save those pictures" }).waitFor({ timeout: 5000 });

  // Narrow: the row and the picture's toolbar stay inside the window.
  await page.setViewportSize({ width: 820, height: 800 });
  await media.nth(1).hover();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${out}/picture-actions-narrow-${tag}.png` });
  assert.deepEqual(await captions(), [1, 1, 1, 1, 1], "each caption is on one line in a narrow window");
  for (const el of [media.nth(1).getByRole("toolbar"), msg.locator(".who-tools")]) {
    const box = await el.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 820, JSON.stringify(box));
  }

  // On a touch screen the actions always show, and a long time or place stops short of them.
  const touch = await browser.newContext({ viewport: { width: 1280, height: 860 }, hasTouch: true, isMobile: true });
  const tapped = await touch.newPage();
  await tapped.addInitScript(([key, events]) => localStorage.setItem(key, JSON.stringify(events)), seed);
  await tapped.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await tapped.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await openReplies(tapped, "Five concepts for the landing page.");
  const row = await tapped.locator(".thread-panel .msg", { has: tapped.locator(".download-all") }).last().evaluate((m) => {
    const at = m.querySelector(".who > .who-at");
    at.textContent = "another project, ".repeat(12);
    const tools = m.querySelector(".who-tools");
    return { at: at.getBoundingClientRect().right, tools: tools.getBoundingClientRect().left, all: getComputedStyle(tools.querySelector(".download-all")).opacity };
  });
  console.log(`touch: ${JSON.stringify(row)}`);
  await tapped.screenshot({ path: `${out}/picture-touch-${tag}.png` });
  assert.equal(row.all, "1");
  assert.ok(row.at <= row.tools, "the time stops short of the actions");
  assert.deepEqual(errors, []);
  console.log("ok picture actions");
} finally {
  await browser.close();
}
