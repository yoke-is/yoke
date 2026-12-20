// An agent's ⋯ → Autonomy: follows Settings; its own YOLO needs the owner's tick, then
// saves; with Settings at YOLO it follows, as its dialog says and its open row doesn't.
//   python3 scripts/check-ui.py -- node dev/agentAutonomy.check.mjs   (SHOT_DIR for the shots)
import { chromium } from "playwright-core";
const base = process.env.YOKE_MOCK_URL;
const out = process.env.SHOT_DIR ?? "/tmp";
const b = await chromium.launch();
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
  const level = dialog.locator('select[name="level"]');
  await page.waitForFunction(() => document.querySelector('.dialog select[name="level"] option'));
  const first = await dialog.locator(".help").first().innerText();
  console.log("default:", await level.inputValue() || "(follows Settings)", "|", first);
  if (!first.includes("wait for your Approve")) throw new Error("a new agent doesn't gate others' requests");
  await level.selectOption("yolo");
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
  await level.locator("option", { hasText: "Follow Settings (YOLO)" }).waitFor({ state: "attached" });
  if (await level.inputValue()) throw new Error("an agent with no level of its own doesn't follow Settings");
  await page.screenshot({ path: `${out}/autonomy-4-follows-settings.png` });
  if (errors.length) throw new Error(errors.join("; "));
  console.log("ok");
} finally {
  await b.close();
}
