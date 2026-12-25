// An admitted Owner guest gets Memory, read from the host's app; a Collaborator or Viewer doesn't.
import { chromium } from "playwright-core";
const base = process.env.YOKE_MOCK_URL;
const out = process.env.SHOT_DIR ?? "/tmp";
const tag = process.env.SHOT_TAG ?? "after";
const b = await chromium.launch();
const open = async (q) => {
  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  await p.goto(base + q);
  await p.waitForSelector("html[data-mock-ready]");
  await p.locator("nav.side .project-switch").first().waitFor();
  return p;
};
const rows = (p) => p.locator("nav.side .project-sections > button").allInnerTexts();
try {
  const owner = await open("?mode=guest&access=owner");
  const sideRows = await rows(owner);
  console.log("owner rows:", sideRows.join(", "));
  if (!sideRows.some((r) => r.includes("Memory"))) throw new Error("an Admin guest has no Memory row");
  await owner.locator("nav.side .project-sections > button", { hasText: "Memory" }).click();
  await owner.locator("main.memory .mem-timeline .mem-row").first().waitFor({ timeout: 10000 });
  const finds = await owner.locator("main.memory .mem-timeline .mem-row .mem-text").allInnerTexts();
  console.log(`owner Memory finds (${finds.length}):`, finds.slice(0, 3).join(" | "));
  if (!finds.length) throw new Error("an Admin guest sees none of the owner's Memory finds");
  if (await owner.locator("main.memory .mem-dismiss").count()) throw new Error("an Admin guest can dismiss the owner's finds");
  console.log("note:", await owner.locator("main.memory .mem-host-note").innerText());
  const crumb = await owner.locator("nav.page-breadcrumb").innerText();
  console.log("crumb:", crumb.replace(/\s+/g, " "));
  await owner.screenshot({ path: `${out}/${tag}-1-owner-memory.png` });
  await owner.close();

  for (const [q, who] of [["?mode=guest", "collaborator"], ["?mode=guest&access=viewer", "viewer"]]) {
    const p = await open(q);
    const r = await rows(p);
    console.log(`${who} rows:`, r.join(", "));
    if (r.some((x) => x.includes("Memory"))) throw new Error(`a ${who} guest has Memory`);
    await p.screenshot({ path: `${out}/${tag}-2-${who}-sidebar.png` });
    await p.close();
  }
} finally {
  await b.close();
}
