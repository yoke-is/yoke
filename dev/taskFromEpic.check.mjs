// python3 scripts/check-ui.py -- node dev/taskFromEpic.check.mjs OUT_DIR
// A task's card shows what it takes from its epic: the epic's pill and title, its Discussion
// (opening the epic's card), its canvases (each opening as the epic's) and its files, beside the task's own.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : "";
mkdirSync(out, { recursive: true });
const scene = JSON.stringify({
  type: "excalidraw", version: 2, source: "check", appState: { viewBackgroundColor: "#ffffff" }, files: {},
  elements: [{ id: "r1", type: "rectangle", x: 0, y: 0, width: 240, height: 120, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "#a5d8ff", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 0, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false }],
});
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?filed&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  // The epic has one canvas added, as the backend records it: a scene and a comment naming it.
  const linked = await page.evaluate((s) => window.__TAURI_INTERNALS__.invoke("canvas_save", { id: "p1", bead: "yoke-7k2", canvas: "plan", scene: s }), scene);
  assert.equal(linked, "linked");
  // And one file, added on the epic's card.
  const picture = await page.evaluate(() => {
    const c = Object.assign(document.createElement("canvas"), { width: 240, height: 160 });
    const g = c.getContext("2d");
    g.fillStyle = "#a5d8ff";
    g.fillRect(0, 0, 240, 160);
    g.fillStyle = "#1e1e1e";
    g.fillRect(40, 40, 160, 80);
    return c.toDataURL("image/png").split(",")[1];
  });
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.locator('.epic-card[data-epic="yoke-7k2"]').click();
  await page.locator(".drawer .card-files input.card-files-input").setInputFiles({ name: "epic-plan.png", mimeType: "image/png", buffer: Buffer.from(picture, "base64") });
  await page.locator(".drawer .card-files .lib-tile", { hasText: "epic-plan.png" }).waitFor({ timeout: 30_000 });
  await page.locator(".drawer button.close").first().click();
  await page.locator(".board .card:not(.epic-card)", { hasText: "Mock data for the board" }).first().click();
  const drawer = page.locator(".drawer");
  const from = drawer.locator(".from-epic");
  await from.locator('.canvas-thumb[data-canvas="plan"] img').waitFor({ timeout: 30_000 });
  assert.equal(await from.locator("h3").textContent(), "From its epic");
  assert.match(await from.textContent(), /epic-7k2/);
  assert.match(await from.locator(".epic-discussion-open").textContent(), /^Its Discussion/);
  assert.equal(await from.locator(".from-epic-canvases").textContent(), "Its canvases (1)");
  assert.equal(await from.locator(".from-epic-files").textContent(), "Its files (1)");
  assert.deepEqual(await from.locator(".lib-tile .lib-tile-name").allTextContents(), ["epic-plan.png"]);
  // The task's own Files stay its own.
  assert.equal(await drawer.locator(".card-files h3").textContent(), "Files");
  assert.equal(await drawer.locator(".card-files .lib-tile").count(), 0);
  await from.locator(".lib-tile img").waitFor({ timeout: 10_000 });
  await from.scrollIntoViewIfNeeded();
  await drawer.screenshot({ path: `${out}/task-from-epic${tag}.png` });

  // Its canvas opens as the epic's, over the task's card.
  await from.locator('.canvas-thumb[data-canvas="plan"]').click();
  const panel = page.locator(".canvas-panel");
  await panel.waitFor();
  assert.equal(await panel.locator(".task-title").textContent(), "Voice composer");
  await page.screenshot({ path: `${out}/task-from-epic-canvas${tag}.png` });
  await panel.locator('button[aria-label="Canvas"][aria-pressed="true"]').click();
  await panel.waitFor({ state: "detached" });

  // Its Discussion opens the epic's own card, which has the Discussion and nothing from an epic.
  await from.locator(".epic-discussion-open").click();
  await drawer.locator(".card-discussion.epic-discussion").waitFor();
  assert.equal(await drawer.locator(".from-epic").count(), 0);

  // Its file opens in the Library.
  await drawer.locator("button.close").first().click();
  await page.locator(".board .card:not(.epic-card)", { hasText: "Mock data for the board" }).first().click();
  await from.locator(".lib-tile").click();
  await page.locator("main.library .lib-item", { hasText: "epic-plan.png" }).waitFor();
  assert.deepEqual(errors, []);
  console.log(`Screenshots in ${out}`);
} finally {
  await browser.close();
}
