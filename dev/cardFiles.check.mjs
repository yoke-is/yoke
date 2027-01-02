// python3 scripts/check-ui.py -- node dev/cardFiles.check.mjs OUT_DIR
// A file added on an epic's card and on a task's card goes into the Library labelled with that
// card, and shows on the card. An invited Collaborator's does too, without opening the Library
// first; a Viewer gets no way to add.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
// A 1x1 PNG.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator('.view-toggle button[aria-label^="Build"]').click();

  const addOn = async (open, name, shot) => {
    await open();
    const files = page.locator(".drawer .card-files");
    await files.waitFor();
    await files.locator("input.card-files-input").setInputFiles({ name, mimeType: "image/png", buffer: png });
    await files.locator(".lib-tile", { hasText: name }).waitFor({ timeout: 30_000 });
    assert.equal(await files.locator("h3").textContent(), "Files (1)");
    await files.scrollIntoViewIfNeeded();
    await page.locator(".drawer").screenshot({ path: `${out}/${shot}` });
    const card = await page.locator(".drawer .drawer-head .task-id-pill .pill-id").first().textContent();
    await page.locator(".drawer button.close").first().click();
    return card;
  };
  const epic = await addOn(() => page.locator('.epic-card[data-epic="yoke-7k2"]').click(), "epic-plan.png", "card-files-epic.png");
  const task = await addOn(() => page.locator(".card:not(.epic-card)").first().click(), "task-sketch.png", "card-files-task.png");

  // The Library lists each with its card's pill.
  await page.getByText("Library", { exact: true }).first().click();
  const row = (name) => page.locator(".lib-item", { hasText: name });
  await row("epic-plan.png").waitFor();
  assert.equal(await row("epic-plan.png").locator(".lib-card .pill-id").textContent(), epic);
  assert.equal(await row("task-sketch.png").locator(".lib-card .pill-id").textContent(), task);
  await page.locator("main.library").screenshot({ path: `${out}/card-files-library.png` });
  // Search finds an item by the name its card's pill shows.
  await page.locator("main.library input.lib-search").fill(task);
  await row("epic-plan.png").waitFor({ state: "detached" });
  assert.equal(await page.locator(".lib-item").count(), 1);
  assert.equal(await row("task-sketch.png").count(), 1);
  console.log("epic", epic, "task", task);
  assert.deepEqual(errors, []);

  for (const access of ["collaborator", "viewer"]) {
    const guest = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    guest.on("pageerror", (error) => errors.push(error.message));
    await guest.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=${access}&update=none`);
    await guest.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await guest.locator('.view-toggle button[aria-label^="Build"]').click();
    await guest.locator(".card:not(.epic-card)").first().click();
    await guest.locator(".drawer .drawer-head .task-id-pill").first().waitFor();
    const files = guest.locator(".drawer .card-files");
    if (access === "viewer") {
      assert.equal(await files.count(), 0, "a Viewer adds nothing");
    } else {
      await files.locator("input.card-files-input").setInputFiles({ name: "guest-note.png", mimeType: "image/png", buffer: png });
      await files.locator(".lib-tile", { hasText: "guest-note.png" }).waitFor({ timeout: 30_000 });
      await files.scrollIntoViewIfNeeded();
      await guest.locator(".drawer").screenshot({ path: `${out}/card-files-guest.png` });
    }
    await guest.close();
  }
  assert.deepEqual(errors, []);
  console.log(`Screenshots: ${out}/card-files-guest.png ${out}/card-files-epic.png ${out}/card-files-task.png ${out}/card-files-library.png`);
} finally {
  await browser.close();
}
