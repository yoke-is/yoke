// Compare Chat, command search and the prompt rail using a synthetic message.
// python3 scripts/check-ui.py -- node dev/markdownPreviews.check.mjs
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
const out = process.argv[2] ?? process.env.SCREENSHOT_DIR ?? join(tmpdir(), "markdown-previews");
mkdirSync(out, { recursive: true });
const url = process.env.YOKE_MOCK_URL;
assert.ok(url, "run through scripts/check-ui.py");
const baseline = process.env.PREVIEW_BASELINE === "1";
const expected = baseline ? "Springboard" : "# Springboard";
const events = [];
for (let i = 0; i < 20; i++) {
  events.push({ type: "sent", id: `m${i}`, at: 1793491200000 + i * 60000,
    text: i === 19 ? "~~# Springboard~~" : i === 18 ? "Opened [Garden plan](https://example.com/garden)" : `Planning note ${i}`, to: "01SEEDLOCAL", label: "AD" });
  events.push({ type: "reply", id: `m${i}`, at: 1793491230000 + i * 60000,
    file: `r${i}`, seq: 0, is_final: true, text: `Ready for review ${i}.` });
}
// The question follows the host's messages, which would otherwise answer it.
events.push({ type: "posted", id: "preview-ask", at: 1793492400000, file: "ask.md", text: "<!-- yoke:needs-answer -->\n**Ship the fix\nbefore Friday?**" });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  await page.route("**/__preview_thread", r => r.fulfill({ body: JSON.stringify(events), contentType: "application/json" }));
  await page.addInitScript(() => {
    const key = "yoke-mock-thread-01SEEDLOCAL";
    const request = new XMLHttpRequest();
    request.open("GET", "/__preview_thread", false);
    request.send();
    let value = request.responseText;
    const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
    Storage.prototype.getItem = function(k) { return k === key ? value : get.call(this, k); };
    Storage.prototype.setItem = function(k,v) { if (k === key) value = v; else set.call(this,k,v); };
  });
  await page.goto(`${url}?signedin=1&silent=1&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator('.thread [data-msg="m19"]').waitFor();
  assert.match(await page.locator('.thread [data-msg="m19"]').innerText(), /# Springboard/);
  await page.locator('.thread [data-msg="preview-ask#0"]').waitFor();
  await page.keyboard.press("Meta+k");
  await page.locator('.command-palette [role="combobox"]').fill("Springboard");
  const snippet = page.locator('.command-results [aria-label="Messages"] .command-snippet');
  await snippet.waitFor();
  assert.equal((await snippet.textContent()).trim(), expected);
  await page.screenshot({ path: join(out, baseline ? "before-palette.png" : "after-palette.png") });
  await page.keyboard.press("Escape");
  const box = await page.locator('.rail-line:not(.rail-answers) i:not(.cur)').last().boundingBox();
  assert.ok(box, "the prompt rail holds a message tick");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const railText = page.locator('.rail-text');
  await railText.waitFor();
  assert.equal((await railText.textContent()).trim(), expected);
  await page.screenshot({ path: join(out, baseline ? "before-rail.png" : "after-rail.png") });
  if (!baseline) {
    await page.keyboard.press("Meta+k");
    await page.locator('.command-palette [role="combobox"]').fill("example.com/garden");
    await snippet.waitFor();
    assert.equal((await snippet.textContent()).trim(), "Opened Garden plan");
    await page.getByRole("button", { name: "Has a link", exact: true }).click();
    assert.equal((await snippet.textContent()).trim(), "Opened Garden plan");
    await page.screenshot({ path: join(out, "after-link-search.png") });
    await page.keyboard.press("Escape");
    await page.evaluate(async () => (await import("/src/app.ts")).setMode({ kind: "inbox" }));
    const row = page.locator('.inbox-text').filter({ hasText: "Ship the fix" });
    await row.waitFor();
    assert.equal(await row.textContent(), "Ship the fix");
    await page.screenshot({ path: join(out, "after-inbox.png") });
    console.log("Markdown destinations remain searchable under Has a link; Inbox reads multiline bold without its marks");
  }
  assert.deepEqual(errors, []);
  console.log(`Chat reads # Springboard; command search and prompt rail read ${expected}`);
} finally {
  await browser.close();
}
