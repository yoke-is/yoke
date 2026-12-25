// python3 scripts/check-ui.py -- node dev/agentSessions.check.mjs SCREENSHOTS
// The host's agent sessions ring their days on their own Shipped row; Settings turns them off.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { openSettings } from "./settings.mjs";

const [output] = process.argv.slice(2);
assert.ok(output && process.env.YOKE_MOCK_URL);
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? "after";
const KEY = "yoke-mock-agent-sessions";
const browser = await chromium.launch({ headless: true });
const errors = [];

// Each visit gets a browser of its own: the mock's Shipped chart reads its tasks only on a first visit.
async function visit(search, saved) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 } });
  if (saved) await context.addInitScript(([k, v]) => localStorage.setItem(k, v), [KEY, saved]);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  url.search = search;
  await page.route("**/*", (route) => (new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort()));
  await page.goto(url.href);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  return page;
}

async function shipped(saved) {
  const page = await visit("signedin=1&silent=1&update=none&kwmode=off", saved);
  const host = await page.evaluate(async () => (await import("/src/app.ts")).call("host_name"));
  await page.evaluate(async () => { localStorage.setItem("yoke.ship", "deploys"); (await import("/src/app.ts")).setView("deploy"); });
  const section = page.getByRole("region", { name: "Shipped by person" });
  await section.locator("li[data-person]").first().waitFor();
  const mine = section.locator(`li[data-person="${host}"]`);
  return { page, section, mine, host };
}

try {
  // On from the first launch, with nothing set.
  const on = await shipped(null);
  await on.mine.locator(".ship-sessions").first().waitFor();
  const rings = await on.mine.locator(".ship-sessions").count();
  const others = await on.section.locator(`li[data-person]:not([data-person="${on.host}"]) .ship-sessions`).count();
  const tally = await on.mine.locator(".ship-person span").textContent();
  console.log(JSON.stringify({ host: on.host, rings, others, tally }));
  assert.ok(rings > 20, "the owner's row rings the days their sessions started");
  assert.equal(others, 0, "only the owner's row has sessions");
  assert.match(tally, /agent sessions from this Mac$/);
  await on.section.screenshot({ path: join(output, `shipped-sessions-${tag}.png`) });

  // Settings: checked from the first launch; unchecking saves it off.
  const settings = await visit("silent=1&update=none&kwmode=off", null);
  await openSettings(settings);
  await settings.locator("nav.settings-nav").getByRole("button", { name: "Shipped chart" }).click();
  const box = settings.locator('input[name="agent_sessions"]');
  assert.equal(await box.isChecked(), true, "on from the first launch");
  await box.locator("xpath=ancestor::section[1]").screenshot({ path: join(output, `settings-sessions-${tag}.png`) });
  await box.uncheck();
  await settings.waitForFunction(() => !document.querySelector('input[name="agent_sessions"]')?.disabled);
  const saved = await settings.evaluate((k) => localStorage.getItem(k), KEY);
  assert.equal(saved, "off");

  // Off: no rings, no count and no legend entry.
  const off = await shipped(saved);
  await off.page.waitForTimeout(500);
  assert.equal(await off.section.locator("li .ship-sessions").count(), 0, "turning it off removes them");
  assert.doesNotMatch(await off.mine.locator(".ship-person span").textContent(), /session/);
  assert.doesNotMatch(await off.section.locator(".ship-legend").textContent(), /sessions/);
  await off.section.screenshot({ path: join(output, `shipped-sessions-off-${tag}.png`) });
  assert.deepEqual(errors, []);
  console.log("ok: sessions ring the host's days, and turning them off removes them");
} finally {
  await browser.close();
}
