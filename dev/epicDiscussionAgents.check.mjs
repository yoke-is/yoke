// python3 scripts/check-ui.py -- node dev/epicDiscussionAgents.check.mjs OUT_DIR
// An agent's line to another agent that names an epic shows in that epic's discussion, among the
// chat's messages about it, and its pill opens the agent-to-agent chat log.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
const HERE = "01SEEDLOCAL";
const [ad, otter] = ["AD", "otter"].map((name) => ({ name, project: HERE }));
const now = Date.now();
const thread = [
  { type: "sent", id: "01EPICASK", at: now - 30 * 60_000, to: HERE, label: "AD", text: "re: epic-7k2 what should the voice composer do first?" },
  { type: "reply", id: "01EPICASK", at: now - 29 * 60_000, file: "a.md", seq: null, is_final: true, text: "Detect when speech starts and stops, then send on a pause." },
  { type: "agent_chat", id: "01AGENTLINE1", at: now - 20 * 60_000, from: ad, to: otter, activity: "ticket", text: "epic-7k2 needs a test plan for the pause detector before the next task." },
  { type: "agent_chat", id: "01AGENTLINE2", at: now - 10 * 60_000, from: otter, to: ad, text: "Unrelated: the relay check passed." },
];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [HERE, thread]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.locator('.epic-card[data-epic="yoke-7k2"]').click();
  const drawer = page.locator(".drawer");
  const section = drawer.locator(".epic-discussion");
  await section.waitFor();
  const agentLine = section.locator('.discussion-line[data-msg="agent_chat|01AGENTLINE1"]');
  await agentLine.waitFor();
  // The epic's own comments sit among them too; this check is about the chat's lines.
  const lines = await section.locator(".discussion-line:not(.card-comment)").evaluateAll((ls) => ls.map((l) => l.dataset.msg));
  console.log(await section.locator("h3").textContent(), lines);
  // In time order among the chat's messages about the epic; the unrelated agent line stays out.
  assert.deepEqual(lines, ["01EPICASK", "01EPICASK#0", "agent_chat|01AGENTLINE1"]);
  assert.equal(await agentLine.locator(".who b").textContent(), "AD");
  assert.match(await agentLine.locator(".text").textContent(), /needs a test plan/);
  await section.scrollIntoViewIfNeeded();
  await drawer.screenshot({ path: `${out}/epic-discussion-agent-line.png` });
  const pill = agentLine.locator(".msg-pill");
  assert.equal(await pill.getAttribute("title"), "Show in the agent-to-agent chat log");
  await pill.click();
  await page.getByRole("complementary", { name: "Agent-to-agent chat log" }).waitFor();
  assert.deepEqual(errors, []);
  console.log(`Screenshot: ${out}/epic-discussion-agent-line.png`);
} finally {
  await browser.close();
}
