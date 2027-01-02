// python3 scripts/check-ui.py -- node dev/deployPulls.check.mjs SCREENSHOTS [GITHUB_SNAPSHOT.json]
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const [output, snapshotPath] = process.argv.slice(2);
assert.ok(output && process.env.YOKE_MOCK_URL);
await mkdir(output, { recursive: true });
const snapshot = snapshotPath ? JSON.parse(await readFile(snapshotPath, "utf8")) : null;
const url = new URL(process.env.YOKE_MOCK_URL);
url.search = "signedin=1&silent=1&update=none&kwmode=off";
const browser = await chromium.launch({ headless: true });

async function openDeploy(options, live = null) {
  const page = await browser.newPage(options);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
  await page.goto(url.href);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.evaluate(async (recorded) => {
    const { setView, state } = await import("/src/app.ts");
    if (recorded) {
      const ipc = window.__TAURI_INTERNALS__;
      const invoke = ipc.invoke;
      ipc.invoke = async (cmd, args, options) => {
        if (cmd === "deploy_merged_count") {
          const days = Math.round((Date.now() - Date.parse(args.since)) / 86_400_000);
          return recorded.counts[days];
        }
        const value = await invoke(cmd, args, options);
        return cmd === "deploy_inspect" ? {
          ...value, repository: recorded.repository, open_pulls: recorded.pulls, knightwatch: [],
        } : value;
      };
      const project = state.projects.find(p => p.id === state.selected);
      if (project) project.name = "Yoke";
    }
    localStorage.setItem("yoke.ship", "deploys");
    setView("deploy");
  }, live);
  return { page, errors, panel: page.getByRole("region", { name: "Open pull requests" }) };
}

try {
  const { errors, panel } = await openDeploy({ viewport: { width: 1180, height: 820 } });
  await panel.getByRole("status").getByText("12 PRs merged").waitFor();
  const numbers = () => panel.locator("li[data-pull]").evaluateAll(rows => rows.map(row => Number(row.dataset.pull)));
  assert.deepEqual(await numbers(), [133, 131, 129, 127]);
  await panel.getByLabel("Sort by").selectOption("oldest");
  assert.deepEqual(await numbers(), [127, 129, 131, 133]);
  await panel.getByLabel("Sort by").selectOption("author");
  assert.deepEqual(await numbers(), [131, 127, 133, 129]);
  await panel.getByLabel("Author", { exact: true }).selectOption("wren");
  assert.deepEqual(await numbers(), [133, 129]);
  await panel.getByLabel("Merged in").selectOption("7");
  await panel.getByRole("status").getByText("2 PRs merged").waitFor();
  assert.deepEqual(await numbers(), [133, 129]);
  assert.deepEqual(errors, []);

  if (snapshot) {
    const live = await openDeploy({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, locale: "en-US" }, snapshot);
    const count = snapshot.counts[30];
    await live.panel.getByRole("status").getByText(`${count.toLocaleString("en-US")} ${count === 1 ? "PR" : "PRs"} merged`).waitFor();
    assert.equal(await live.panel.locator("li[data-pull]").count(), snapshot.pulls.length);
    if (snapshot.pulls.length) assert.match(await live.panel.locator("li a").first().getAttribute("href"), /^https:\/\/github\.com\/yoke-is\/yoke\/pull\//);
    await live.panel.evaluate(el => el.scrollIntoView({ block: "start" }));
    const box = await live.panel.boundingBox();
    const viewport = live.page.viewportSize();
    const y = Math.max(0, box.y);
    await live.page.screenshot({ path: join(output, "deploy-open-prs.png"),
      clip: { x: box.x - 12, y, width: box.width + 24, height: Math.min(box.height, viewport.height - y, 540) } });
    assert.deepEqual(live.errors, []);
  } else {
    await panel.screenshot({ path: join(output, "deploy-open-prs-mock.png") });
  }
  console.log("Deploy: PRs work with Knightwatch off; both sorts, author filtering, and period counts passed.");
  if (snapshot) console.log(`Captured ${snapshot.pulls.length} real open PRs and the 30-day merged count for ${snapshot.repository}.`);
} finally {
  await browser.close();
}
