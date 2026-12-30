// The host's Inbox lists an agent that an invited Admin's request started without Approve: who asked,
// and Retire and Dismiss, which takes it away. Whoever asked reads that it starts by itself.
//   python3 scripts/check-ui.py -- node dev/adminAgentStarted.check.mjs   (SHOT_DIR for the shots)
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const base = process.env.YOKE_MOCK_URL;
const out = process.env.SHOT_DIR;
const b = await chromium.launch();
const open = async (q, scheme = "light") => {
  const p = await b.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: scheme, deviceScaleFactor: 2 });
  await p.goto(base + q);
  await p.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  return p;
};
// The Inbox can draw a row again while its picture is taken: take it again then.
const shoot = async (of, path) => {
  for (let tries = 5; out; tries--) {
    try { return void (await of.screenshot({ path })); } catch (e) { if (tries === 1 || !/not attached/.test(e.message)) throw e; }
  }
};
try {
  for (const scheme of ["light", "dark"]) {
    const p = await open("?members&relay=up&startedhire&calm&silent=1&update=none", scheme);
    await p.getByRole("button", { name: /^Inbox/ }).first().click();
    const row = p.locator(".inbox-request", { has: p.locator(".inbox-hire-added") });
    await row.waitFor();
    assert.match(await row.innerText(), /a new agent[\s\S]*Added wren 4 min ago, without asking you\. It runs on your Mac and your agent login\./);
    await row.getByRole("button", { name: "Retire" }).waitFor();
    await shoot(row, `${out}/inbox-started-${scheme}.png`);
    await row.getByRole("button", { name: "Retire" }).click();
    await row.getByText("Retire wren?").waitFor();
    await shoot(row, `${out}/inbox-retire-${scheme}.png`);
    await row.getByRole("button", { name: "Cancel" }).click();
    await row.getByRole("button", { name: "Dismiss" }).click();
    await row.waitFor({ state: "detached" });
    await p.close();
  }
  const admin = await open("?mode=guest&access=owner&held=starting&silent=1&update=none");
  await admin.locator("aside.panel .panel-add-agent").click();
  const dialog = admin.locator('.dialog[aria-label="Add agents to Yoke"]');
  await dialog.locator(".agent-there summary").click();
  await dialog.locator('input[name="cook"]').fill("helper");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await dialog.getByText("helper starts by itself on Marlow's Mac.").waitFor();
  await dialog.getByText("helper starts on Marlow's Mac when it's its turn.").waitFor();
  await shoot(dialog, `${out}/admin-add-agents.png`);
  console.log("PASS");
} finally {
  await b.close();
}
