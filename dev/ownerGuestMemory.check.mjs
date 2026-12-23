// Everyone let in gets Memory, read from the host's app; anyone but an Owner is told what is left out.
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
  if (!sideRows.some((r) => r.includes("Memory"))) throw new Error("an Owner guest has no Memory row");
  await owner.locator("nav.side .project-sections > button", { hasText: "Memory" }).click();
  await owner.locator("main.memory .mem-timeline .mem-row").first().waitFor({ timeout: 10000 });
  const finds = await owner.locator("main.memory .mem-timeline .mem-row .mem-text").allInnerTexts();
  console.log(`owner Memory finds (${finds.length}):`, finds.slice(0, 3).join(" | "));
  if (!finds.length) throw new Error("an Owner guest sees none of the host's Memory finds");
  if (await owner.locator("main.memory .mem-dismiss").count()) throw new Error("an Owner guest can dismiss the host's finds");
  console.log("note:", await owner.locator("main.memory .mem-host-note").innerText());
  const crumb = await owner.locator("nav.page-breadcrumb").innerText();
  console.log("crumb:", crumb.replace(/\s+/g, " "));
  await owner.screenshot({ path: `${out}/${tag}-1-owner-memory.png` });
  await owner.close();

  for (const [q, who] of [["?mode=guest", "collaborator"], ["?mode=guest&access=viewer", "viewer"]]) {
    const p = await open(q);
    const r = await rows(p);
    console.log(`${who} rows:`, r.join(", "));
    if (!r.some((x) => x.includes("Memory"))) throw new Error(`a ${who} guest has no Memory row`);
    await p.locator("nav.side .project-sections > button", { hasText: "Memory" }).click();
    await p.locator("main.memory .mem-timeline .mem-row").first().waitFor({ timeout: 10000 });
    const theirs = await p.locator("main.memory .mem-timeline .mem-row .mem-text").allInnerTexts();
    console.log(`${who} Memory finds: ${theirs.length} of the Owner's ${finds.length}`);
    if (theirs.length !== finds.length - 1) throw new Error(`a ${who} guest sees the wrong finds`);
    if (await p.locator("main.memory .mem-dismiss").count()) throw new Error(`a ${who} guest can dismiss the host's finds`);
    const note = await p.locator("main.memory .mem-host-note").innerText();
    if (!note.includes("It leaves out what was said before the project was shared")) throw new Error(`a ${who} guest isn't told what is left out: ${note}`);
    await p.screenshot({ path: `${out}/${tag}-2-${who}-memory.png` });
    await p.close();
  }
} finally {
  await b.close();
}
