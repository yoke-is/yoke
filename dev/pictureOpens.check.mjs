// A picture in a chat message opens large with the bar a dragged capture has: Copy, Download,
// Sketch and Share. A click grows it and another shows all of it again.
//   python3 scripts/check-ui.py --base origin/main -- node dev/pictureOpens.check.mjs OUT_DIR
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { openReplies } from "./threadFixture.mjs";

const out = process.argv[2] ?? ".";
const tag = process.env.SHOT_TAG ?? "after";
mkdirSync(out, { recursive: true });
const HERE = "01SEEDLOCAL";
const WORDS = "Two layouts for the garden page.";
const now = Date.now();

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("about:blank");
  const pictures = await page.evaluate(() => ["Wide beds", "Two columns"].map((name, n) => {
    const c = Object.assign(document.createElement("canvas"), { width: 1200, height: 750 });
    const g = c.getContext("2d");
    g.fillStyle = "#f4efe3"; g.fillRect(0, 0, 1200, 750);
    g.fillStyle = "#2f4a3a"; g.fillRect(0, 0, 1200, 90);
    g.fillStyle = "#fff"; g.font = "600 36px system-ui"; g.fillText("Community garden", 40, 58);
    for (let i = 0; i < (n ? 4 : 3); i++) {
      const [x, y, w, h] = n ? [40 + (i % 2) * 580, 130 + Math.floor(i / 2) * 300, 540, 270] : [40, 130 + i * 200, 1120, 170];
      g.fillStyle = ["#cfe3d6", "#f3d9a4", "#e5c3b3", "#c9d6e8"][i]; g.fillRect(x, y, w, h);
      g.fillStyle = "#15140f"; g.font = "28px system-ui"; g.fillText(["Tomatoes", "Squash", "Peppers", "Beans"][i], x + 24, y + 50);
    }
    return { name, data: c.toDataURL(n ? "image/jpeg" : "image/png") };
  }));
  const text = [WORDS, ...pictures.map((p) => `![${p.name}](${p.data})`)].join("\n\n");
  await page.addInitScript(([key, events]) => localStorage.setItem(key, JSON.stringify(events)), [`yoke-mock-thread-${HERE}`, [
    { type: "sent", id: "01LAYOUTS", at: now - 180_000, to: HERE, label: "AD", text: "Draw two layouts" },
    { type: "reply", id: "01LAYOUTS", at: now - 120_000, file: "a.md", seq: null, is_final: true, text },
  ]]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await openReplies(page, WORDS);
  const media = page.locator(".thread-panel .msg").filter({ hasText: WORDS }).last().locator(".message-media");
  const viewer = page.locator(".image-dialog");
  const img = viewer.locator(":scope > img");
  const press = (name) => viewer.getByRole("button", { name, exact: true }).click();

  await media.nth(0).getByRole("button", { name: "Enlarge Wide beds" }).click();
  await img.evaluate((el) => el.decode());
  await page.screenshot({ path: `${out}/picture-opens-${tag}.png` });
  await press("Share");
  await viewer.locator(".viewer-share-options").waitFor();
  await page.screenshot({ path: `${out}/picture-share-${tag}.png` });
  await press("Share");
  const fit = await img.boundingBox();
  await img.click();
  await page.screenshot({ path: `${out}/picture-clicked-${tag}.png` });
  assert.ok(Math.abs((await img.boundingBox()).width - fit.width * 2) <= 1, "a click grows the picture");
  await img.click();
  assert.deepEqual(await img.boundingBox(), fit, "another click shows all of it");
  const spoken = await viewer.getByRole("group", { name: "Image actions" }).ariaSnapshot();
  assert.deepEqual([...spoken.matchAll(/button "([^"]+)"/g)].map((m) => m[1]), ["Copy", "Download", "Sketch", "Share"]);
  await page.keyboard.press("Escape");

  // The JPEG: copied and saved as a PNG of its own size.
  await media.nth(1).getByRole("button", { name: "Enlarge Two columns" }).click();
  const note = (words) => viewer.locator(".viewer-note", { hasText: words }).waitFor();
  await press("Copy");
  await note("Image copied.");
  assert.deepEqual(await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const b = await createImageBitmap(await item.getType("image/png"));
    return [b.width, b.height];
  }), [1200, 750]);
  await press("Download");
  await note("Image saved.");
  const saved = () => page.evaluate(async () => {
    const { name, png } = window.exported.at(-1);
    const b = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
    return [name, png.startsWith("iVBOR"), b.width, b.height];
  });
  assert.deepEqual(await saved(), ["Two columns.png", true, 1200, 750]);

  // Drawn on, the picture shown is the drawing's, and that is what Download saves.
  await press("Sketch");
  await viewer.locator(".viewer-annotation .excalidraw canvas").first().waitFor({ timeout: 30_000 });
  await viewer.getByRole("button", { name: "Done" }).and(page.locator(":enabled")).waitFor({ timeout: 30_000 });
  const board = await viewer.locator(".viewer-annotation .canvas-host").boundingBox();
  const dark = () => img.evaluate(async (el) => {
    await el.decode();
    const c = Object.assign(document.createElement("canvas"), { width: 600, height: 375 });
    const g = c.getContext("2d");
    g.drawImage(el, 0, 0, 600, 375);
    // The middle of the picture, which the box drawn crosses.
    const { data } = g.getImageData(240, 130, 120, 130);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] < 330) n++;
    return n;
  });
  const bare = await dark();
  await viewer.locator('.excalidraw [data-testid="toolbar-rectangle"]').click({ force: true });
  await page.mouse.move(board.x + board.width * 0.4, board.y + board.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(board.x + board.width * 0.6, board.y + board.height * 0.6, { steps: 5 });
  await page.mouse.up();
  await page.screenshot({ path: `${out}/picture-sketch-${tag}.png` });
  await press("Done");
  await img.waitFor();
  const drawn = await dark();
  console.log(`dark pixels: ${bare} before the sketch, ${drawn} after`);
  assert.ok(drawn > bare + 50, "the drawing is on the picture");
  await press("Download");
  await note("Image saved.");
  assert.equal(await page.evaluate(() => `data:image/png;base64,${window.exported.at(-1).png}` === document.querySelector(".image-dialog > img").src), true);
  await page.keyboard.press("Escape");
  assert.equal(await viewer.count(), 0);
  assert.deepEqual(errors, []);
  console.log("ok picture opens");
} finally {
  await browser.close();
}
