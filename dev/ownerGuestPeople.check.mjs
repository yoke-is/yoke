// Everyone invited gets People: an Admin from the host's member list, a Collaborator and a Viewer from the
// names and roles the host's app sends, with nothing to invite, remove or change.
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

  for (const access of ["collaborator", "viewer"]) {
    const guest = await open(`?mode=guest&access=${access}&crowd`);
    const names = await rows(guest);
    console.log(`${access} rows:`, names.join(", "));
    if (!names.includes("People") || names.some((r) => /invite/i.test(r))) throw new Error(`a ${access} should have People and no Invite people`);
    await guest.locator("nav.side .project-sections").getByRole("button", { name: "People", exact: true }).click();
    const page = guest.locator("main.directory");
    await page.locator("section.dir-person[aria-label='Ana Lee']").waitFor({ timeout: 10000 });
    const cards = await page.locator("section.dir-person").evaluateAll((s) => s.map((x) => `${x.getAttribute("aria-label")}: ${x.querySelector(".dir-roles")?.textContent ?? "no role"}`));
    console.log(`${access} People:\n  ${cards.join("\n  ")}`);
    for (const [name, role] of [["DROdio", "Owner"], ["Ana Lee", "Admin"], ["Kim Park", "Team lead"], ["Vera Cruz", "Viewer"], ["Sam", access === "viewer" ? "Viewer" : "Collaborator"]])
      if (!cards.some((c) => c.startsWith(`${name}: ${role} in `))) throw new Error(`${name} should be listed as ${role}`);
    if (!(await page.innerText()).includes("12 more people are in ")) throw new Error("People should say how many more there are");
    if (/@/.test(await page.innerText())) throw new Error("People shows an address");
    if (await guest.getByRole("button", { name: /invite people|remove/i }).count()) throw new Error(`a ${access} has a control they can't use`);
    await guest.screenshot({ path: `${out}/${tag}-3-${access}-people.png` });
    await page.getByRole("button", { name: "Kim Park", exact: true }).click();
    await guest.locator("main.person-page").waitFor();
    await guest.screenshot({ path: `${out}/${tag}-4-${access}-person.png` });
    console.log(`${access} person page:`, (await guest.locator("main.person-page").innerText()).replace(/\s+/g, " "));
    await guest.close();
  }
} finally {
  await b.close();
}
