// The sidebar's row for a project closed to whoever is signed in: no name, why, and the kept text.
import { chromium } from "playwright-core";
const base = process.env.YOKE_MOCK_URL;
const out = process.env.SHOT_DIR ?? ".";
const browser = await chromium.launch();
let failed = 0;
for (const why of ["signed_out", "not_a_member", "not_confirmed", "record_unreadable"]) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${base}?closed=${why}`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const trigger = page.locator(".project-switcher button").first();
  await trigger.click();
  const row = page.locator("li.closed-project");
  await row.waitFor();
  const text = await row.innerText();
  if (!text.includes("A project closed to you") || /moved-1\b(?!\.json)/.test(text) || /host|owner/i.test(text)) { console.log(`FAIL ${why}: ${text}`); failed++; }
  else console.log(`ok ${why}: ${text.replace(/\n/g, " | ")}`);
  await page.locator(".project-menu").screenshot({ path: `${out}/closed-${why}.png` });
  await page.close();
}
await browser.close();
process.exit(failed ? 1 : 0);
