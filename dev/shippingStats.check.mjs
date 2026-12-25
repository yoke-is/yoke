// python3 scripts/check-ui.py -- node dev/shippingStats.check.mjs SCREENSHOTS [TASKS.json HOST MEMBERS.json]
// With a `bd list --json --all` dump, the host's name and the room's members, the graph is drawn
// from that project's own tasks; without one, from a made-up year.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const [output, tasksPath, host, membersPath] = process.argv.slice(2);
assert.ok(output && process.env.YOKE_MOCK_URL);
await mkdir(output, { recursive: true });
const real = tasksPath ? {
  beads: JSON.parse(await readFile(tasksPath, "utf8")),
  host,
  members: membersPath ? JSON.parse(await readFile(membersPath, "utf8")) : [],
} : sample();
/** A made-up year for two people, so the graph has something to draw without a dump. */
function sample() {
  const beads = [{ id: "s-epic", title: "Voice", status: "open", issue_type: "epic", created_by: "Sam Rivera" }];
  for (let i = 0; i < 160; i++) {
    const daysAgo = (i * 37) % 360;
    const at = new Date(Date.now() - daysAgo * 86_400_000 - (i % 5) * 3_600_000).toISOString();
    beads.push({ id: `s-${i}`, title: `Task ${i}`, status: "closed", issue_type: "task", closed_at: at,
      parent: i % 3 === 0 ? "s-epic" : null, close_reason: i % 7 === 0 ? "Lesson recorded" : `Merged in #${1000 + i}` });
  }
  return { beads, host: "Me", members: [{ name: "Sam Rivera", admitted: true, role: "owner" }] };
}
const url = new URL(process.env.YOKE_MOCK_URL);
url.search = "signedin=1&silent=1&update=none&kwmode=off";
const browser = await chromium.launch({ headless: true });

try {
  const page = await browser.newPage({ viewport: { width: 1180, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => (new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort()));
  await page.goto(url.href);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.evaluate(async (recorded) => {
    const { setView, state } = await import("/src/app.ts");
    if (recorded) {
      const ipc = window.__TAURI_INTERNALS__;
      const invoke = ipc.invoke;
      ipc.invoke = async (cmd, args, options) => {
        if (cmd === "beads_list") return recorded.beads;
        if (cmd === "host_name") return recorded.host;
        if (cmd === "room_view") return { members: recorded.members };
        if (cmd === "accountable_list") return {};
        return invoke(cmd, args, options);
      };
      const project = state.projects.find((p) => p.id === state.selected);
      if (project) project.name = "Yoke";
    }
    localStorage.setItem("yoke.ship", "deploys");
    setView("deploy");
  }, real);
  const section = page.getByRole("region", { name: "Shipped by person" });
  await section.locator("li[data-person]").first().waitFor();
  const people = await section.locator("li[data-person]").evaluateAll((rows) => rows.map((row) => ({
    name: row.dataset.person,
    days: row.querySelectorAll(".ship-days > .ship-day").length,
    shipped: [...row.querySelectorAll("[data-count]")].reduce((n, d) => n + Number(d.dataset.count), 0),
    // What the squares say of each day, to hold the line's other totals to.
    ...Object.fromEntries([['closed', /(\d+) closed without naming a merge/], ['sessions', /(\d+) agent sessions?/]].map(([key, said]) =>
      [key, [...row.querySelectorAll(".ship-days > .ship-day")].reduce((n, d) => n + Number(d.title.match(said)?.[1] ?? 0), 0)])),
    line: row.querySelector(".ship-person span").textContent,
  })));
  for (const p of people) {
    assert.equal(p.days, 53 * 7, p.name);
    assert.equal(p.line, `${p.shipped} shipped in the last year${p.closed ? `, and ${p.closed} more closed without naming a merge` : ""}${p.sessions ? `; ${p.sessions} agent session${p.sessions === 1 ? "" : "s"} from this Mac` : ""}`, p.name);
  }
  assert.ok(people.some((p) => p.shipped > 0), "someone shipped something");
  console.log(JSON.stringify(people.map(({ name, shipped }) => ({ name, shipped }))));
  await section.scrollIntoViewIfNeeded();
  await section.screenshot({ path: join(output, `shipping-stats-${tasksPath ? "real" : "mock"}-${process.env.SHOT_TAG ?? "after"}.png`) });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
