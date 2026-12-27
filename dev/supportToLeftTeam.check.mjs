// python3 scripts/check-ui.py -- node dev/supportToLeftTeam.check.mjs OUT_DIR
// A membership read updates an already open To list without reopening Send DM or losing its draft.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const out = process.argv[2];
assert.ok(out, "Give an output folder");
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : "";
for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 700, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&update=none`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await page.evaluate(async () => {
      const ipc = window.__TAURI_INTERNALS__, invoke = ipc.invoke;
      window.__leftTeam = false;
      window.__teamLookups = 0;
      ipc.invoke = (cmd, args, options) => {
        if (cmd === "support_dm_team") {
          window.__teamLookups++;
          return Promise.resolve({ members: [{ handle: "cs_1", name: "DROdio" }, { handle: "cs_2", name: "Ada Park" }] });
        }
        if (cmd === "support_dm_list") return Promise.resolve({ member: window.__leftTeam ? null : "cs_2", conversations: [], last: 0, next: null });
        return invoke(cmd, args, options);
      };
      const s = await import("/src/supportDm.ts");
      window.__currentMember = s.supportMember;
      window.__availableTeam = s.supportTeammates;
      await s.refreshSupport();
      await s.writeToFounder("Hey @DROdio, I wanted to share this with you...");
      (await import("/src/app.ts")).render();
    });
    const to = page.getByRole("combobox", { name: "To", exact: true });
    await to.waitFor();
    assert.deepEqual(await to.locator('optgroup[label="Yoke team"] option').allTextContents(), ["DROdio"]);
    const box = page.locator(".support-dm-panel textarea");
    await box.fill("Keep these words");
    await page.evaluate(async () => {
      window.__keptTo = document.querySelector(".dm-to-list");
      window.__keptBox = document.querySelector(".support-dm-panel textarea");
      window.__leftTeam = true;
      const s = await import("/src/supportDm.ts");
      const account = s.supportAccount();
      s.startSupportPolling(() => account);
    });
    await page.waitForFunction(() => window.__currentMember() === null
      && window.__availableTeam().map((m) => m.name).join("|") === "DROdio"
      && document.querySelector('.dm-to-list optgroup[label="Yoke team"]')?.textContent === "DROdio", {}, { timeout: 3000 });
    assert.equal(await page.evaluate(() => window.__keptTo === document.querySelector(".dm-to-list")
      && window.__keptBox === document.querySelector(".support-dm-panel textarea")), true);
    assert.equal(await to.locator("option:checked").textContent(), "DROdio");
    assert.equal(await box.inputValue(), "Keep these words");
    assert.equal(await page.evaluate(() => window.__teamLookups), 1);
    assert.deepEqual(errors, []);
    await page.locator(".support-dm-panel").screenshot({ path: `${out}/team-left-${name}${tag}.png` });
    console.log(`${name}: polling removes only the former member; DROdio stays selected and the draft remains`);
  } finally {
    await browser.close();
  }
}
