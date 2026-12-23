// python3 scripts/check-ui.py -- node dev/taskFromEpic.check.mjs OUT_DIR
// A task's card shows what it takes from its epic: the epic's pill and title, its Discussion
// (opening the epic's card) and its canvases (each opening as the epic's), beside the task's own.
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
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.locator(".board .card:not(.epic-card)", { hasText: "Mock data for the board" }).first().click();
  const drawer = page.locator(".drawer");
  const from = drawer.locator(".from-epic");
  await from.locator('.canvas-thumb[data-canvas="plan"] img').waitFor({ timeout: 30_000 });
  assert.equal(await from.locator("h3").textContent(), "From its epic");
  assert.match(await from.textContent(), /epic-7k2/);
  assert.match(await from.locator(".epic-discussion-open").textContent(), /^Its Discussion/);
  assert.equal(await from.locator(".from-epic-canvases").textContent(), "Its canvases (1)");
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
  assert.deepEqual(errors, []);
  console.log(`Screenshots in ${out}`);
} finally {
  await browser.close();
}
