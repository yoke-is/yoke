import { chromium, webkit } from "playwright-core";
import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

// WebKit is what the Mac app draws with.
for (const engine of [chromium, webkit]) {
const out = join(process.env.YOKE_SCREENSHOTS ?? join(tmpdir(), "yoke-preview-access"), engine.name());
await mkdir(out, { recursive: true });
const browser = await engine.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.addInitScript(() => { localStorage.setItem("yoke.view", "deploy"); localStorage.setItem("yoke.ship", "deploys"); });
  await page.goto(process.env.YOKE_MOCK_URL + "?signedin=1&site=live&silent=1&update=none");
  await page.waitForSelector("html[data-mock-ready]");
  await page.evaluate(async () => { const app = await import("/src/app.ts"); app.setView("deploy"); });
  for (let n = 0; n < 10 && !await page.locator(".deploy-preview select").count(); n++) {
    const refresh = page.locator(".deploy-refresh");
    if (await refresh.count()) await refresh.click();
    await page.waitForTimeout(500);
  }
  if (!await page.locator(".deploy-preview select").count()) {
    await page.screenshot({ path: out + "/failure.png", fullPage: true });
    throw Error("Preview did not load: " + (await page.locator("body").innerText()).slice(-1000));
  }
  await page.waitForSelector(".deploy-preview select");
  const select = page.getByLabel("Preview access");
  assert.equal(await select.inputValue(), "permissioned");
  await page.screenshot({ path: out + "/permissioned.png", fullPage: true });
  const [field, off, theme] = await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.cssText = "background-color: var(--white); border: 1px solid var(--line)";
    const drop = document.querySelector(".deploy-preview select");
    const look = (e) => { const c = getComputedStyle(e); return [c.backgroundColor, c.borderTopColor, c.opacity]; };
    const field = look(drop);
    drop.disabled = true;
    const off = look(drop);
    drop.disabled = false;
    const theme = look(probe);
    probe.remove();
    return [field, off, theme];
  });
  await page.screenshot({ path: out + "/dark.png", fullPage: true });
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  assert.deepEqual(field, theme, "in the dark the drop-down has the theme's background and edge");
  assert.notEqual(off[2], field[2], "a disabled one looks disabled");
  await select.selectOption("admins");
  await page.waitForFunction(() => document.querySelector(".deploy-preview")?.textContent.includes("Admins only: only the project's owner and Admins, signed in, and anyone who used a link from Use, can open it."));
  assert.equal(await select.inputValue(), "admins");
  await page.screenshot({ path: out + "/admins.png", fullPage: true });
  await select.selectOption("permissioned");
  await page.waitForFunction(() => document.querySelector(".deploy-preview")?.textContent.includes("Permissioned: only signed-in"));
  await select.focus();
  await select.selectOption("public");
  const ask = page.locator(".deploy-preview .ask-public");
  await ask.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Cancel");
  await page.screenshot({ path: out + "/ask.png", fullPage: true });
  await ask.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await select.inputValue(), "permissioned");
  await select.selectOption("public");
  await ask.getByRole("button", { name: "Make public" }).click();
  await page.waitForFunction(() => document.querySelector(".deploy-preview")?.textContent.includes("anyone with the address"));
  assert.equal(await select.inputValue(), "public");
  await page.screenshot({ path: out + "/public.png", fullPage: true });
  await select.selectOption("permissioned");
  await page.waitForFunction(() => document.querySelector(".deploy-preview")?.textContent.includes("only signed-in project members, and anyone who used a link from Use, can open it."));
  console.log(`PASS ${engine.name()} mock Ship tab:`, "Permissioned → Admins only → Permissioned → asked → Public → Permissioned; screenshots " + out);
} finally { await browser.close(); }
}
