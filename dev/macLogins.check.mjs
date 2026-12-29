// Settings → Accounts, the person's other Macs: signing in to a second Claude login on one, end to
// end over the mock, and one refused. Pictures go to OUT.
//   python3 scripts/check-ui.py -- node dev/macLogins.check.mjs OUT
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";

const base = process.env.YOKE_MOCK_URL;
const out = process.argv[2];
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const [name, query, size] of [["done", "", [1280, 900]], ["refused", "&signin=fail", [1280, 900]], ["narrow", "", [760, 900]]]) {
    const page = await browser.newPage({ viewport: { width: size[0], height: size[1] } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${base}?accounts&othermacs&update=none${query}`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await page.evaluate(async () => (await import("/src/app.ts")).setMode({ kind: "settings" }));
    const box = page.locator(".mac-logins");
    await box.waitFor({ timeout: 20_000 });
    await box.scrollIntoViewIfNeeded();
    assert.equal(await box.locator(".mac-sign-in").count(), 1, "only the Mac that can use a login offers one");
    if (name === "done") await box.screenshot({ path: `${out}/before.png` });
    await box.locator(".mac-sign-in").click();
    await box.locator('input[name="signin-code"]').fill("example#code");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("name")), "signin-code", "a redraw keeps the code box's focus");
    await box.screenshot({ path: `${out}/open-${name}.png` });
    const past = await box.locator(".account").first().evaluate((card) => {
      const edge = card.getBoundingClientRect().right;
      return [...card.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > edge).map((e) => e.textContent || e.tagName);
    });
    assert.deepEqual(past, [], `${name}: nothing runs past the Mac's card`);
    await box.getByRole("button", { name: "Send code" }).click();
    const said = name === "refused" ? "studio-mini already has that Claude login" : "Signed in on studio-mini. It now has 2 Claude logins";
    await box.getByText(said).waitFor({ timeout: 10_000 });
    await box.screenshot({ path: `${out}/${name}.png` });
    if (name === "done") {
      await box.locator(".mac-login-remove").click();
      await page.screenshot({ path: `${out}/remove.png` });
      await page.getByRole("button", { name: "Remove login", exact: true }).click();
      await box.locator(".mac-login-remove").waitFor({ state: "detached" });
      assert.equal(await box.locator(".account .muted").first().textContent(), "One Claude login.");
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("macLogins: ok");
} finally {
  await browser.close();
}
