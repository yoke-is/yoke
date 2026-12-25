// An invited Admin sees each agent under whose the host's app says it is, on People and in the agents
// panel, never under someone who only shares a name. Pictures go to SHOT_DIR.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const out = process.env.SHOT_DIR ?? "evidence";
const b = await chromium.launch();
try {
  const p = await b.newPage({ viewport: { width: 1400, height: 1000 } });
  await p.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=owner&whose`);
  await p.waitForSelector("html[data-mock-ready]");
  const heads = p.locator(".owner-head .owner-name");
  await heads.first().waitFor();
  const names = (await heads.allInnerTexts()).map((t) => t.trim());
  console.log("panel:", names.join(" | "));
  assert.equal(names.length, 5, "a header for each person: you, the host, Ana, and two only a name is known of");
  await p.locator("nav.side button.add", { hasText: "People" }).click();
  const cards = p.locator("main.directory section.dir-person");
  await p.locator("main.directory section.dir-person[aria-label=Sam] .dir-roles").waitFor();
  const seen = await cards.evaluateAll((s) => s.map((x) => [x.getAttribute("aria-label"), x.querySelector(".dir-agent-count")?.textContent, x.querySelector(".dir-roles, p.muted")?.textContent, !!x.querySelector(".dir-inbox")]));
  for (const row of seen) console.log(row.join(" | "));
  assert.equal(seen[0][1], "2 agents", "the host's sign-in and Mac account are one person, and no one who only has the host's name");
  const others = seen.slice(1);
  const has = (name, said, inbox) => assert.ok(others.some((r) => r[0] === name && r[1] === "1 agent" && r[2].includes(said) && r[3] === inbox), `${name}: ${said}`);
  has("Sam", "Admin in", true);
  has("Ana", "Collaborator in", true);
  has("Ana", "Signed in to Yoke on the project owner's Mac", false);
  has("DROdio", "Not a member of this project", false);
  has("DROdio", "Signed in to Yoke on the project owner's Mac", false);
  assert.equal(seen.length, 6);
  assert.ok(!(await p.locator("main.directory").innerText()).includes("account on"), "no signed-in owner reads as a Mac account");
  await p.screenshot({ path: `${out}/guest-owners-people.png`, animations: "disabled" });
} finally {
  await b.close();
}
