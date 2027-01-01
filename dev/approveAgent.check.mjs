// The host's Approve on an Owner's new agent while another one is starting: the Inbox and Share say
// Queued, Waiting for room, Starting, Failed (with Retry) and Added, and a second Approve isn't offered.
//   python3 scripts/check-ui.py -- node dev/approveAgent.check.mjs [OUT_DIR]
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const base = process.env.YOKE_MOCK_URL;
const out = process.argv[2];
const b = await chromium.launch();
try {
  const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
  await p.goto(base + "?members=1&relay=up&heldhire=busy&silent=1&update=none");
  await p.waitForSelector("html[data-mock-ready]");
  await p.locator("nav.side").getByRole("button", { name: /^Inbox/ }).click();
  const section = p.locator("section[aria-label='Requests to your agents']");
  const row = section.locator(".inbox-request", { hasText: "Finch" });
  const buttons = () => row.locator("button").allTextContents();
  const shot = async (name) => { if (out) await p.screenshot({ path: `${out}/approve-agent-${name}.png` }); };
  const move = (to) => p.evaluate((x) => window.__hire(x), to);
  await row.getByRole("button", { name: "Approve", exact: true }).click();
  await row.locator(".inbox-hire-note", { hasText: "Queued. New agents start one at a time, and this one starts by itself when it's its turn." }).waitFor();
  assert.deepEqual(await buttons(), ["Deny"]);
  await shot("queued");
  await move("room");
  await row.locator(".inbox-hire-note", { hasText: "Waiting for room." }).waitFor();
  assert.deepEqual(await buttons(), ["Cancel"]);
  await shot("room");
  await move("starting");
  await row.locator(".inbox-hire-note", { hasText: "Starting Finch…" }).waitFor();
  assert.deepEqual(await buttons(), []);
  await shot("starting");
  await move("This Mac has no room for another agent");
  await row.locator(".inbox-hire-note", { hasText: "Failed: This Mac has no room for another agent." }).waitFor();
  assert.deepEqual(await buttons(), ["Retry", "Deny"]);
  await shot("failed");
  // Share says the same of it.
  await p.locator(".side button.people-invite").click();
  const share = p.getByRole("dialog", { name: /^Share the .+ project$/ });
  const held = share.locator(".room-held", { hasText: "Finch" });
  assert.equal(await held.locator(".room-hire-note").textContent(), "Failed: This Mac has no room for another agent.");
  assert.deepEqual(await held.locator("button").allTextContents(), ["Retry", "Deny"]);
  await held.scrollIntoViewIfNeeded();
  await shot("share");
  await p.keyboard.press("Escape");
  await share.waitFor({ state: "detached" });
  await row.getByRole("button", { name: "Retry", exact: true }).click();
  await row.locator(".inbox-hire-note", { hasText: "Queued." }).waitFor();
  await move("added");
  await section.locator(".inbox-hire-added", { hasText: "Added Finch." }).waitFor();
  assert.deepEqual(await buttons(), []);
  await shot("added");
  console.log("ok");
} finally {
  await b.close();
}
