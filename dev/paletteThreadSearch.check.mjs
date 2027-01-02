// Search a reply in a real rendered thread, including alongside many matching tasks.
// python3 scripts/check-ui.py -- node dev/paletteThreadSearch.check.mjs [OUT_DIR] [chromium|webkit]
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import * as playwright from "playwright-core";

const out = process.argv[2] ?? "/tmp/palette-thread-search";
mkdirSync(out, { recursive: true });
const quote = (id) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: "Owner", text: "Planning" })}\n[End quoted Yoke message]`;
const events = [
  { type: "sent", id: "search-root", at: 1, text: "Planning", to: "01SEEDLOCAL", label: "AD" },
  { type: "reply", id: "search-root", at: 2, file: "answer.md", seq: null, is_final: true, text: "quokkaonly discussion" },
  { type: "sent", id: "search-child", at: 3, text: "capybaraonly follow-up", to: "01SEEDLOCAL", label: "AD", context: quote("search-root") },
  { type: "reply", id: "search-child", at: 4, file: "follow-up.md", seq: null, is_final: true, text: "A feature only in this thread reply." },
];
const browser = await playwright[process.argv[3] ?? 'chromium'].launch({ headless: true });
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

  // Another project's tasks arrive after the person chose a result and wheeled away from it.
  for (const moves of [false, true]) {
    await page.evaluate(() => {
      const core = window.__TAURI_INTERNALS__;
      const invoke = core.invoke;
      let first = true;
      core.invoke = (cmd, args, ...rest) => {
        if (cmd !== "beads_list") return invoke(cmd, args, ...rest);
        if (first) { first = false; return Promise.resolve(Array.from({ length: 60 }, (_, n) => ({ id: `task-${n}`, title: `Old feature ${n}`, status: "open", issue_type: "task" }))); }
        return new Promise((done) => (window.late ??= []).push(done));
      };
      window.late = [];
    });
    await page.keyboard.press("Meta+k");
    await page.locator('.command-palette [role="combobox"]').fill("feature");
    await page.waitForFunction(() => document.querySelectorAll('[aria-label="Tasks"] .command-option, [aria-label="More tasks"] .command-option').length >= 60);
    // Shown to within a pixel: the browser rounds how far it scrolls.
    const look = () => page.evaluate(() => {
      const list = document.querySelector(".command-results");
      const rows = [...list.querySelectorAll(".command-option")];
      const row = list.querySelector('[aria-selected="true"]');
      const r = row.getBoundingClientRect(), l = list.getBoundingClientRect();
      return { top: Math.round(list.scrollTop), chosen: row.textContent, index: rows.indexOf(row), rows: rows.length, shown: r.top >= l.top - 1 && r.bottom <= l.bottom + 1 };
    });
    // The second time, the pointer still rests over the list from the first.
    await page.waitForTimeout(200);
    assert.equal((await look()).index, 0, "a pointer at rest leaves the best match chosen");
    await page.locator(".command-results").hover();
    // The pointer's move chooses the row under it, so walk from there, before the wheel, to the first message,
    // or to the last task shown before the messages, which a better match pushes down below them.
    const wanted = await page.locator('.command-results [aria-label="Tasks"] .command-option').count() - (moves ? 1 : 0);
    for (let at; (at = (await look()).index) !== wanted;) await page.keyboard.press(at < wanted ? "ArrowDown" : "ArrowUp");
    await page.mouse.wheel(0, 1200);
    await page.waitForFunction(() => document.querySelector(".command-results").scrollTop > 900);
    await page.waitForTimeout(200);
    const left = await look();
    assert.equal(left.shown, false, "the chosen result is scrolled out of view");
    await page.evaluate((title) => { for (const [n, done] of window.late.entries()) done(n ? [] : [{ id: "late-1", title, status: "open", issue_type: "task" }]); }, moves ? "Feature" : "Zebra feature");
    await page.waitForFunction((rows) => document.querySelectorAll(".command-results .command-option").length > rows, left.rows);
    const now = await look();
    console.log(JSON.stringify({ moves, left, now }));
    assert.equal(now.chosen, left.chosen, "the same result stays chosen");
    assert.equal(now.index !== left.index, moves, "the late task lands on the side of the chosen result this case needs");
    if (moves) assert(now.shown, "a chosen result that moved is brought into view");
    else assert.equal(now.top, left.top, "late tasks leave the list where the person scrolled it");
    await page.screenshot({ path: `${out}/late-tasks-${moves ? "moved" : "kept"}.png` });
    await page.keyboard.press("Escape");
  }
} finally {
  await browser.close();
}
