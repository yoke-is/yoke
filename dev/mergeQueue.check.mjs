// python3 scripts/check-ui.py -- node dev/mergeQueue.check.mjs SCREENSHOTS
// The Deploy tab's merge queue: Jump queue, its Undo and its outcomes, on the project's own Mac and for people it's shared with.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const [output] = process.argv.slice(2);
assert.ok(output && process.env.YOKE_MOCK_URL);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });

async function open(query, viewport = { width: 1180, height: 900 }) {
  const url = new URL(process.env.YOKE_MOCK_URL);
  url.search = `signedin=1&silent=1&update=none&kwmode=off&${query}`;
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
  await page.goto(url.href);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.evaluate(async () => (await import("/src/app.ts")).setView("deploy"));
  const panel = page.getByRole("region", { name: "Merge queue" });
  await panel.locator("li").first().waitFor();
  const order = () => panel.locator("li[data-queued]").evaluateAll(rows => rows.map(row => Number(row.dataset.queued)));
  return { page, errors, panel, order, shot: name => page.screenshot({ path: join(output, `${name}.png`) }) };
}

async function host() {
  const { page, errors, panel, order, shot } = await open("queue=1");
  assert.deepEqual(await order(), [127, 131, 129]);
  const pulls = page.getByRole("region", { name: "Open pull requests" });
  await pulls.getByRole("heading", { name: "Open pull requests, not in the queue" }).waitFor();
  assert.deepEqual(await pulls.locator("li[data-pull]").evaluateAll(rows => rows.map(row => Number(row.dataset.pull))), [133]);
  assert.equal(await panel.locator('[data-queued="127"] button').count(), 0);
  await shot("host-1-queue");
  const jump = panel.getByRole("button", { name: "Jump queue: move #129 to the front" });
  await jump.focus();
  await page.keyboard.press("Enter");
  const undo = panel.getByRole("button", { name: "Undo moving #129 to the front" });
  await panel.getByText(/Moves to the front in [6-9] seconds/).waitFor();
  assert.ok(await undo.evaluate(el => el === document.activeElement), "the keyboard stays on the row's button");
  assert.ok(await panel.getByRole("button", { name: /move #131/ }).isDisabled());
  await shot("host-2-waiting");
  await undo.click();
  await jump.waitFor();
  assert.deepEqual(await order(), [127, 131, 129]);
  await jump.click();
  await panel.getByText("Moved to the front by Andi, just now").waitFor({ timeout: 20_000 });
  assert.deepEqual(await order(), [129, 127, 131]);
  await shot("host-3-moved");
  assert.deepEqual(errors, []);
}

async function outcome(mode, text) {
  const { errors, panel, shot } = await open(`queue=${mode}`);
  await panel.getByRole("button", { name: /move #129/ }).click();
  await panel.getByText(text).waitFor({ timeout: 20_000 });
  await shot(`host-4-${mode}`);
  assert.deepEqual(errors, []);
}

async function shared(access, buttons) {
  const { page, errors, panel, shot } = await open(`queue=1&mode=guest&access=${access}`, { width: 900, height: 700 });
  assert.equal(await panel.getByRole("button").count(), buttons, access);
  assert.equal(await panel.locator("a").count(), 0, "the repository isn't sent, so there is no link");
  assert.equal(await page.getByRole("group", { name: "View" }).getByLabel("Deploy").getAttribute("aria-pressed"), "true");
  await shot(`shared-${access}`);
  assert.deepEqual(errors, []);
}

// Everything stopped while a move was on: the red bar says what it waits for, and Resume waits too.
async function stopped() {
  const { page, errors, shot } = await open("queue=1&stopped=jump");
  const bar = page.locator(".stop-bar");
  await bar.getByText("Not everything stopped").waitFor();
  await bar.getByText("Stop is waiting for a pull request's move to the front of the merge queue to end. You can Resume after that.").waitFor();
  assert.ok(await bar.getByRole("button", { name: "Resume" }).isDisabled());
  await shot("host-stopped");
  assert.deepEqual(errors, []);
}

try {
  await Promise.all([
    host(), stopped(), outcome("refused", "#129 wasn't moved. It has new commits"), outcome("out", "#129 is out of the merge queue"),
    outcome("unsure", "Couldn't confirm the move, and #129 isn't in the queue now. If it should be, add it again on GitHub."),
    shared("owner", 2), shared("collaborator", 0), shared("viewer", 0), shared("lead", 0),
  ]);
  console.log("Deploy: the merge queue, Jump queue, Undo and its outcomes, and who gets the button passed.");
} finally {
  await browser.close();
}
