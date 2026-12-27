// Search a reply in a real rendered thread, including alongside many matching tasks.
// python3 scripts/check-ui.py -- node dev/paletteThreadSearch.check.mjs [OUT_DIR]
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? "/tmp/palette-thread-search";
mkdirSync(out, { recursive: true });
const quote = (id) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: "Owner", text: "Planning" })}\n[End quoted Yoke message]`;
const events = [
  { type: "sent", id: "search-root", at: 1, text: "Planning", to: "01SEEDLOCAL", label: "AD" },
  { type: "reply", id: "search-root", at: 2, file: "answer.md", seq: null, is_final: true, text: "quokkaonly discussion" },
  { type: "sent", id: "search-child", at: 3, text: "capybaraonly follow-up", to: "01SEEDLOCAL", label: "AD", context: quote("search-root") },
  { type: "reply", id: "search-child", at: 4, file: "follow-up.md", seq: null, is_final: true, text: "A feature only in this thread reply." },
];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  await page.addInitScript((events) => localStorage.setItem("yoke-mock-thread-01SEEDLOCAL", JSON.stringify(events)), events);
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator('.thread [data-msg="search-root"]').waitFor();
  for (const [query, key] of [["quokkaonly", "search-root#0"], ["capybaraonly", "search-child"]]) {
    await page.keyboard.press("Meta+k");
    await page.locator('.command-palette [role="combobox"]').fill(query);
    const hit = page.locator('[aria-label="Messages"] .command-option');
    await hit.first().waitFor();
    assert.equal(await hit.count(), 1);
    await hit.click();
    await page.locator(`.thread-panel [data-msg="${key}"].shown`).waitFor();
    console.log(`found ${query} and opened its thread at ${key}`);
  }
  await page.locator(".thread-panel .side-panel-close").click();
  await page.locator(".thread-panel").waitFor({ state: "detached" });
  await page.evaluate(() => {
    const core = window.__TAURI_INTERNALS__;
    const invoke = core.invoke;
    core.invoke = (cmd, args, ...rest) => cmd === "beads_list"
      ? Promise.resolve(Array.from({ length: 100 }, (_, n) => ({ id: `task-${n}`, title: `Feature backlog ${n}`, status: "closed", issue_type: "task" })))
      : invoke(cmd, args, ...rest);
  });
  await page.keyboard.press("Meta+k");
  await page.locator('.command-palette [role="combobox"]').fill("feature");
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="Tasks"] .command-option, [aria-label="More tasks"] .command-option').length >= 100);
  const hit = page.locator('[aria-label="Messages"] .command-option').filter({ hasText: "A feature only in this thread reply." });
  assert.equal(await hit.count(), 1, "the word found only in a thread reply is indexed");
  const bounds = await hit.boundingBox();
  const list = await page.locator(".command-results").boundingBox();
  await page.screenshot({ path: `${out}/crowded-search.png` });
  console.log(JSON.stringify({ message: bounds, results: list }));
  assert(bounds.y >= list.y && bounds.y + bounds.height <= list.y + list.height, "matching thread reply is visible without scrolling through every matching task");
  await hit.click();
  const reply = page.locator('.thread-panel [data-msg="search-child#0"].shown');
  await reply.waitFor();
  assert.match(await reply.textContent(), /A feature only in this thread reply\./);
  const opened = await reply.boundingBox();
  const thread = await page.locator(".thread-panel .thread-list").boundingBox();
  assert(opened.y >= thread.y && opened.y + opened.height <= thread.y + thread.height, "the exact reply is inside the opened thread viewport");
  await page.screenshot({ path: `${out}/opened-thread-reply.png` });
  console.log("crowded search opens the matching thread reply");
} finally {
  await browser.close();
}
