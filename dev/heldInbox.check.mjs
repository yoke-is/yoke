// The Inbox with a request from an invited person waiting for Approve, and Share's held rows.
import { chromium } from "playwright-core";
const base = process.env.YOKE_MOCK_URL;
const out = process.env.SHOTS ?? ".";
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  await page.goto(`${base}?members=3&held=1&relay=up`);
  await page.waitForSelector("html[data-mock-ready]");
  await page.locator(".side button", { hasText: "Inbox" }).first().click();
  const section = page.getByRole("region", { name: "Requests to your agents" });
  await section.waitFor();
  const rows = section.locator(".inbox-request");
  await rows.first().waitFor();
  console.log("rows:", await rows.allInnerTexts());
  await page.screenshot({ path: `${out}/inbox-requests.png` });
  await rows.first().getByRole("button", { name: "Approve" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".inbox-request").length === 1);
  console.log("after Approve:", await section.locator(".inbox-request").allInnerTexts());
  await page.screenshot({ path: `${out}/inbox-requests-after.png` });
} finally {
  await browser.close();
}
