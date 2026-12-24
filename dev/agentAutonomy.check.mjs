// An agent's ⋯ → Autonomy: follows Settings; its own YOLO needs the owner's tick, then
// saves; with Settings at YOLO it follows, as its dialog says and its open row doesn't; its live
// view's header shows its level and opens the same slider.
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
  if (!now.includes("while Settings is below YOLO")) throw new Error("YOLO wasn't saved, or claims more than Settings allows");
  await page.screenshot({ path: `${out}/autonomy-2-yolo-on.png` });
  await dialog.locator("button", { hasText: "Undo last change" }).click();
  await dialog.locator(".hire-status", { hasText: "Undone." }).waitFor();
  console.log("undone:", await dialog.locator(".help").first().innerText());
  await page.evaluate(() => localStorage.setItem("yoke-mock-risk-levels", JSON.stringify({ ask_before_merging_at: "very-high", autonomy: "yolo", low: "a", medium: "b", high: "c", very_high: "d" })));
  await page.reload();
  await page.waitForSelector("html[data-mock-ready]");
  const row = page.locator("li.agent", { has: more }).first();
  const details = row.locator('button[aria-label="Details for app"]');
  if ((await details.getAttribute("aria-expanded")) !== "true") await details.click();
  await row.locator('button[aria-label="Details for app"][aria-expanded="true"]').waitFor();
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/autonomy-3-open-row.png` });
  const text = await row.innerText();
  console.log("open row:", JSON.stringify(text));
  if (/Autonomy|YOLO/.test(text)) throw new Error("the open row shows the agent's autonomy");
  await row.hover();
  await more.click();
  await page.locator('[role="menu"] >> text=Autonomy').click();
  await dialog.locator("label.follow-settings", { hasText: "Follow Settings (YOLO)" }).waitFor();
  if (!(await follow.isChecked())) throw new Error("an agent with no level of its own doesn't follow Settings");
  const follows = await dialog.locator(".help").first().innerText();
  if (!follows.includes("runs Owners' requests without asking you")) throw new Error(`at Settings' YOLO it says: ${follows}`);
  await page.screenshot({ path: `${out}/autonomy-4-follows-settings.png` });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  // The live view: its header's button opens the same slider, for that agent only.
  await page.evaluate(() => localStorage.setItem("yoke-mock-risk-levels", JSON.stringify({ ask_before_merging_at: "medium", autonomy: "teammate", low: "a", medium: "b", high: "c", very_high: "d" })));
  await page.goto(`${base}?silent=1&update=none`);
  await page.waitForSelector("html[data-mock-ready]");
  await page.locator('button[aria-label="Details for app"]').first().waitFor();
  if (!(await row.locator(".peek").count())) await row.locator('button[aria-label="Details for app"]').click();
  await row.locator(".peek").click();
  const button = page.locator(".live-view .live-autonomy");
  await button.filter({ hasText: /^Autonomy: Teammate$/ }).waitFor();
  await page.screenshot({ path: `${out}/autonomy-5-live-view.png` });
  await button.click();
  await level.waitFor();
  await page.screenshot({ path: `${out}/autonomy-6-live-view-slider.png` });
  await level.press("ArrowRight");
  await dialog.locator('button[type="submit"]').click();
  await dialog.locator(".hire-status", { hasText: "Saved." }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await button.filter({ hasText: /^Autonomy: Senior$/ }).waitFor();
  await page.screenshot({ path: `${out}/autonomy-7-live-view-saved.png` });
  console.log("live view:", await button.innerText());
  if (errors.length) throw new Error(errors.join("; "));
  console.log("ok");
} finally {
  await b.close();
}
