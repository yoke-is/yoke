// People says who used Yoke with the project open lately, for the host and an Admin, and says it
// isn't known when the host's app can't tell; nobody's line claims they are here or away.
import { chromium } from "playwright-core";
const base = process.env.YOKE_MOCK_URL;
const out = process.env.SHOT_DIR ?? "/tmp";
const tag = process.env.SHOT_TAG ?? "after";
const b = await chromium.launch();
const people = async (q, shot) => {
  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  await p.goto(base + q);
  await p.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await p.locator("nav.side .project-sections").getByRole("button", { name: "People", exact: true }).first().click();
  await p.locator("main.directory section.dir-person").nth(1).waitFor();
  await p.waitForTimeout(1000);
  await p.screenshot({ path: `${out}/${tag}-${shot}.png` });
  const said = await p.locator("main.directory section.dir-person").evaluateAll((s) => s.map((x) => [x.getAttribute("aria-label"), x.querySelector(".dir-checked-in")?.textContent ?? null]));
  await p.close();
  return said;
};
const same = (got, want, what) => {
  console.log(what, JSON.stringify(got));
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: expected ${JSON.stringify(want)}`);
};
try {
  const none = "No recent check-in known";
  const host = await people("?people", "1-host");
  same(host.filter(([, s]) => s), [["Priya Nair", "Checked in 2 min ago"], ["Sam Ortiz", none]], "host");
  const admin = await people("?mode=guest&access=owner", "2-admin");
  same(admin.filter(([, s]) => s), [["Marlow", "Checked in just now"], ["Ana", "Checked in 25 min ago"]], "admin");
  const old = await people("?mode=guest&access=owner&checkins=none", "3-older-host");
  same(old.filter(([, s]) => s), [["Marlow", none], ["Ana", none]], "older host");
} finally {
  await b.close();
}
