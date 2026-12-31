// An agent's ⋯ → Autonomy: follows Settings; its own YOLO needs the owner's tick, then
// saves; with Settings at YOLO it follows, and its row says so.
//   python3 scripts/check-ui.py -- node dev/agentAutonomy.check.mjs   (SHOT_DIR for the shots, ENGINE=webkit for WebKit)
import { chromium, webkit } from "playwright-core";
const base = process.env.YOKE_MOCK_URL;
const out = process.env.SHOT_DIR ?? "/tmp";
const b = await (process.env.ENGINE === "webkit" ? webkit : chromium).launch();
try {
  const page = await b.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${base}?silent=1&update=none`);
  await page.waitForSelector("html[data-mock-ready]");
  const more = page.locator('button[aria-label="More for app"]').first();
  // The ⋯ shows on hover.
  await page.locator("li.agent", { has: more }).first().hover();
  await more.click();
  await page.locator('[role="menu"] >> text=Autonomy').click();
  const dialog = page.locator('.dialog[aria-label="app\'s autonomy"]');
  await dialog.waitFor();
  const level = dialog.locator('input[name="level"]:enabled');
  const follow = dialog.locator('input[name="follow"]');
  await level.waitFor();
  const first = await dialog.locator(".help").first().innerText();
  console.log("default:", await follow.isChecked() ? "(follows Settings)" : await level.inputValue(), "|", first);
  if (!first.includes("wait for your Approve")) throw new Error("a new agent doesn't gate others' requests");
  await level.fill("4");
  if (await follow.isChecked()) throw new Error("moving the slider left Follow Settings ticked");
  if (await dialog.locator(".yolo-note").isHidden()) throw new Error("YOLO shows no note");
  await dialog.locator('button[type="submit"]').click();
  await dialog.locator(".hire-status", { hasText: "Tick that you understand" }).waitFor();
  await page.screenshot({ path: `${out}/autonomy-1-yolo-needs-tick.png` });
  await dialog.locator('input[name="responsible"]').check();
  await dialog.locator('button[type="submit"]').click();
  await dialog.locator(".hire-status", { hasText: "Saved." }).waitFor();
  const now = await dialog.locator(".help").first().innerText();
  console.log("after:", now);
  if (!now.includes("without asking you")) throw new Error("YOLO wasn't saved");
  await page.screenshot({ path: `${out}/autonomy-2-yolo-on.png` });
  await dialog.locator("button", { hasText: "Undo last change" }).click();
  await dialog.locator(".hire-status", { hasText: "Undone." }).waitFor();
  console.log("undone:", await dialog.locator(".help").first().innerText());
  const followed = "Autonomy: YOLO, from Settings";
  await page.evaluate(() => localStorage.setItem("yoke-mock-risk-levels", JSON.stringify({ ask_before_merging_at: "very-high", autonomy: "yolo", low: "a", medium: "b", high: "c", very_high: "d" })));
  await page.reload();
  await page.waitForSelector("html[data-mock-ready]");
  const row = page.locator("li.agent", { has: more }).first();
  if (!(await row.innerText()).includes("Autonomy:")) await row.locator('button[aria-label="Details for app"]').click();
  await row.locator(".agent-autonomy", { hasText: followed }).waitFor();
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/autonomy-3-row-follows-settings.png` });
  console.log("row:", followed);
  // The live view: its header's button opens the same slider, for that agent only.
  await page.evaluate(() => localStorage.setItem("yoke-mock-risk-levels", JSON.stringify({ ask_before_merging_at: "medium", autonomy: "teammate", low: "a", medium: "b", high: "c", very_high: "d" })));
  await page.goto(`${base}?silent=1&update=none`);
  await page.waitForSelector("html[data-mock-ready]");
  await page.locator('button[aria-label="Details for app"]').first().waitFor();
  if (!(await row.locator(".peek").count())) await row.locator('button[aria-label="Details for app"]').click();
  await row.locator(".peek").click();
  const button = page.locator(".live-view .live-autonomy");
  await button.filter({ hasText: /^Autonomy: Teammate$/ }).waitFor();
  await page.screenshot({ path: `${out}/autonomy-4-live-view.png` });
  await button.click();
  await level.waitFor();
  await page.screenshot({ path: `${out}/autonomy-5-live-view-slider.png` });
  await level.press("ArrowRight");
  await dialog.locator('button[type="submit"]').click();
  await dialog.locator(".hire-status", { hasText: "Saved." }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await button.filter({ hasText: /^Autonomy: Senior$/ }).waitFor();
  await page.screenshot({ path: `${out}/autonomy-6-live-view-saved.png` });
  console.log("live view:", await button.innerText());
  if (errors.length) throw new Error(errors.join("; "));
  console.log("ok");
} finally {
  await b.close();
}
