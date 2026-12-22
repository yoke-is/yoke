// The Concierge's row says how long the oldest person's message has waited for its answer.
//   python3 scripts/check-ui.py -- node dev/oldestWait.check.mjs   (SHOT_DIR for the shot)
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

const out = process.env.SHOT_DIR ?? "/tmp";
const b = await chromium.launch();
try {
  const page = await b.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // Nobody answers, so the message keeps waiting.
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  assert.equal(await page.locator(".oldest-wait").count(), 0, "nothing waits before a message is sent");
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Which release has the sidebar fix?");
  await composer.press("Enter");
  const wait = page.locator("li.agent .oldest-wait");
  await wait.waitFor();
  assert.equal(await wait.count(), 1, "only the Concierge's row says it");
  assert.match(await wait.innerText(), /^Oldest message waiting \d+ s$/);
  // It keeps counting between redraws.
  const secs = async () => Number(/(\d+) s$/.exec(await wait.innerText())[1]);
  const before = await secs();
  await page.waitForTimeout(3000);
  assert.ok((await secs()) >= before + 2, "the wait keeps counting");
  const row = page.locator("li.agent", { has: page.locator(".oldest-wait") });
  await row.screenshot({ path: `${out}/oldest-wait-row.png` });
  console.log("row:", (await row.innerText()).replace(/\s+/g, " "));
  assert.deepEqual(errors, []);
  console.log("ok");
} finally {
  await b.close();
}
