// Headless check of the Jobs dialog on the mock page: empty, then Marketing set up with a
// lead, workers and one blocking rule. Run with scripts/check-ui.py; SHOTS names the folder.
import assert from "node:assert/strict";
import { webkit } from "playwright-core";

const out = process.env.SHOTS ?? ".";
const browser = await webkit.launch({ headless: true });
try {
  for (const width of [1440, 1000]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(process.env.YOKE_MOCK_URL + "?silent&signedin=1&update=none");
    await page.locator("html[data-mock-ready]").waitFor();
    await page.evaluate(async () => {
      const { state } = await import("/src/app.ts");
      const { openJobs } = await import("/src/components/dialogs.ts");
      openJobs(state.selected);
    });
    const dialog = page.locator(".dialog .jobs-form");
    await dialog.locator('[data-job="marketing"]').waitFor();
    await page.screenshot({ path: `${out}/jobs-empty-${width}.png` });

    const job = dialog.locator('[data-job="marketing"]');
    await job.getByLabel("Turn on Marketing").check();
    const lead = job.getByLabel("Marketing lead");
    const names = await lead.locator("option").evaluateAll((o) => o.map((x) => x.value).filter(Boolean));
    assert.ok(names.length >= 2, `agents to pick from: ${names}`);
    await lead.selectOption(names[0]);
    await job.getByLabel(` ${names[1]}`, { exact: true }).check();
    await job.getByRole("button", { name: "Add rule" }).click();
    await job.getByLabel("Rule 1 words").fill("Only the Copywriter writes marketing copy. If there isn't one, hold the draft and ask the lead.");
    await job.getByText("Check it against the project's tasks").click();
    await job.getByLabel("Rule 1 Task label").fill("copy");
    await job.getByLabel("Rule 1 Who may do it").fill("copywriter");
    await job.getByLabel("Rule 1 Otherwise").fill("Assign campaign copy to a copywriter");
    await job.getByText("A confirmed break stops the work").click();
    await job.getByRole("button", { name: "Save", exact: true }).click();
    await job.getByText("Saved.", { exact: true }).waitFor();
    assert.ok(await job.getByText("Rules, version 1").isVisible());
    assert.ok(await job.getByRole("button", { name: "Undo" }).isVisible());
    await page.screenshot({ path: `${out}/jobs-marketing-rules-${width}.png` });
    await dialog.evaluate((el) => (el.scrollTop = 0));
    await page.screenshot({ path: `${out}/jobs-marketing-lead-${width}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log("jobs dialog ok");
