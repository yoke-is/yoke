// python3 scripts/check-ui.py -- node dev/builderIndexAccount.check.mjs SCREENSHOTS
// Settings → Integrations: the Builder Index username and API key, empty, filled and forgotten.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { openSettings } from "./settings.mjs";

const [output] = process.argv.slice(2);
assert.ok(output && process.env.YOKE_MOCK_URL);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
const errors = [];

try {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  url.search = "silent=1&update=none&kwmode=off";
  await page.route("**/*", (route) => (new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort()));
  await page.goto(url.href);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await openSettings(page);
  await page.locator("nav.settings-nav").getByRole("button", { name: "Integrations" }).click();
  const section = page.locator("section.integrations");
  const user = section.locator('input[name="builder_index_username"]');
  const key = section.locator('input[name="builder_index_key"]');
  const box = section.locator('input[name="builder_index"]');
  await user.waitFor();

  // Empty: nothing saved, no forget button.
  assert.equal(await user.inputValue(), "");
  assert.equal(await key.getAttribute("placeholder"), "Paste your API key");
  assert.equal(await section.locator(".builder-index-forget").count(), 0);
  await section.screenshot({ path: join(output, "builder-index-empty.png") });

  // Switched on before an account: it says what is missing.
  await box.check();
  await section.locator(".builder-index-waiting").waitFor();
  assert.equal(await section.locator(".builder-index-waiting").textContent(), "Turn the switch off and on again to start reporting.");

  // Filled: username and a made-up key saved; the key field empties and says it's in the Keychain.
  await user.fill("ada");
  await key.fill("bi_fake_key_for_the_mock");
  await section.locator(".builder-index-save").click();
  await page.getByText("Saved your Builder Index account.").waitFor();
  assert.equal(await key.inputValue(), "");
  assert.equal(await key.getAttribute("placeholder"), "Saved in the Keychain");
  assert.equal(await section.locator(".builder-index-waiting").count(), 0, "saving both while on is consent");
  assert.ok(!(await page.content()).includes("bi_fake_key_for_the_mock"), "the key isn't on the page");
  await section.screenshot({ path: join(output, "builder-index-filled.png") });

  // Forgotten: back to empty and off.
  await section.locator(".builder-index-forget").click();
  await page.getByText("Turned off. Your Builder Index username and API key are gone from this Mac. Reports already sent stay on the Builder Index.").waitFor();
  assert.equal(await user.inputValue(), "");
  assert.equal(await box.isChecked(), false);
  assert.equal(await section.locator(".builder-index-forget").count(), 0);
  await section.screenshot({ path: join(output, "builder-index-forgotten.png") });

  assert.deepEqual(errors, []);
  console.log("builder index account: empty, waiting, filled and forgotten as expected");
} finally {
  await browser.close();
}
