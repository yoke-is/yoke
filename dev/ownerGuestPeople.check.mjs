// An admitted Owner guest gets People, listed from the host's member list; a Collaborator doesn't.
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
// Every button in the project's group, by name: People shares a line with the Invite people icon.
const rows = (p) => p.locator("nav.side .project-sections").getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label") ?? b.innerText.trim()));
try {
  const owner = await open("?mode=guest&access=owner");
  await owner.screenshot({ path: `${out}/${tag}-1-owner-sidebar.png` });
  const sideRows = await rows(owner);
  console.log("owner rows:", sideRows.join(", "));
  if (!sideRows.includes("People")) throw new Error("an Admin guest has no People row");
  await owner.locator("nav.side .project-sections").getByRole("button", { name: "People", exact: true }).click();
  await owner.locator("main.directory section.dir-person[aria-label=Sam]").waitFor({ timeout: 10000 });
  const people = await owner.locator("main.directory section.dir-person").evaluateAll((s) => s.map((x) => `${x.getAttribute("aria-label")}${x.querySelector("h2").textContent.includes("(you)") ? " (you)" : ""}`));
  console.log("owner People:", people.join(" | "));
  if (!people[0].startsWith("DROdio") || !people.some((x) => x.includes("Sam") && x.includes("(you)"))) throw new Error("People should list the owner first and Sam as you");
  if (people.some((x) => x.includes("Kim"))) throw new Error("a person still waiting shows in People");
  await owner.screenshot({ path: `${out}/${tag}-2-owner-people.png` });
  const crumb = await owner.locator("nav.page-breadcrumb").innerText();
  console.log("crumb:", crumb.replace(/\s+/g, " "));
  await owner.close();

  const collab = await open("?mode=guest");
  const cRows = await rows(collab);
  console.log("collaborator rows:", cRows.join(", "));
  if (!cRows.includes("Library")) throw new Error("the Collaborator's rows weren't read");
  if (cRows.some((r) => /people/i.test(r))) throw new Error("a Collaborator guest has People");
  await collab.screenshot({ path: `${out}/${tag}-3-collaborator-sidebar.png` });
  await collab.close();
} finally {
  await b.close();
}
