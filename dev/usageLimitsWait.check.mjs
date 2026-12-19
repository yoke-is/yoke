// Settings → Usage limits: the help and the saved notice say the watcher lets an agent whose
// limit resets soon wait.
//   python3 scripts/check-ui.py -- node dev/usageLimitsWait.check.mjs   (SHOT_DIR for the shot)
import { chromium } from "playwright-core";
import { openSettings } from "./settings.mjs";
const base = process.env.YOKE_MOCK_URL;
const out = process.env.SHOT_DIR ?? "/tmp";
const tag = process.env.SHOT_TAG ?? "after";
const b = await chromium.launch();
try {
  const page = await b.newPage({ viewport: { width: 1400, height: 900 } });
  await page.goto(`${base}?silent=1&update=none`);
  await page.waitForSelector("html[data-mock-ready]");
  await openSettings(page);
  const section = page.locator("#settings-usage-limits");
  await section.scrollIntoViewIfNeeded();
  const box = section.locator('input[name="move_paused"]');
  if (await box.isChecked()) await box.uncheck();
  await box.check();
  const notice = page.getByText("Yoke will move agents paused on a limit to another of your accounts", { exact: false });
  await notice.first().waitFor();
  console.log("notice:", await notice.first().innerText());
  await section.locator("summary", { hasText: "More" }).click();
  const help = section.getByText("Yoke moves one agent at a time", { exact: false });
  await help.waitFor();
  console.log("help:", await help.innerText());
  await section.screenshot({ path: `${out}/usage-limits-${tag}.png` });
} finally {
  await b.close();
}
