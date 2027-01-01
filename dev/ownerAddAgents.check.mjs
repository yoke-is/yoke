// An admitted Owner guest adds an agent from Add agents, through the host's app; a Collaborator
// has no Add agents.
//   python3 scripts/check-ui.py -- node dev/ownerAddAgents.check.mjs   (SHOT_DIR for the shots)
import { chromium } from "playwright-core";
const base = process.env.YOKE_MOCK_URL;
const out = process.env.SHOT_DIR ?? "/tmp";
const tag = process.env.SHOT_TAG ?? "after";
const b = await chromium.launch();
const open = async (q) => {
  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  await p.goto(base + q);
  await p.waitForSelector("html[data-mock-ready]");
  // A project is open once the sidebar's switch names it (its subtitle shows only then) and the app bar
  // is drawn: the Collaborator's count of Add agents below means nothing before that.
  await p.locator("nav.side .project-switch .sub").waitFor();
  await p.locator("header.app-bar").waitFor();
  return p;
};
try {
  const owner = await open("?mode=guest&access=owner&silent=1&update=none");
  const add = owner.locator('aside.panel .panel-add-agent');
  await add.waitFor();
  if (await add.isDisabled()) throw new Error("an Admin guest's Add agents is disabled");
  await add.click();
  const dialog = owner.locator('.dialog[aria-label="Connect your Claude Code or Codex subscription"]');
  await dialog.waitFor();
  await owner.screenshot({ path: `${out}/${tag}-1-owner-add-agents.png` });
  // The host's Mac is the second choice, after the Owner's own.
  await dialog.locator(".where-tile", { hasText: "Ask for one on" }).click();
  await dialog.locator('[aria-label="Kinds of agent"] button.type-tile', { hasText: "Codex" }).click();
  await dialog.locator('input[name="cook"]').fill("helper");
  await dialog.locator('form[aria-label="Request an agent"] button[type="submit"]').click();
  const said = dialog.locator('form[aria-label="Request an agent"] .hire-status .notice');
  await said.waitFor({ timeout: 10000 });
  const text = await said.innerText();
  console.log("owner add:", text);
  if (!text.startsWith("Added helper on Marlow's Mac")) throw new Error(`not added: ${text}`);
  await owner.screenshot({ path: `${out}/${tag}-2-owner-added.png` });
  await owner.close();

  const collaborator = await open("?mode=guest&access=collaborator&silent=1&update=none");
  await collaborator.locator("aside.panel > .panel-head").waitFor();
  const theirs = await collaborator.locator('aside.panel .panel-add-agent').count();
  console.log("collaborator Add agents buttons:", theirs);
  if (theirs !== 0) throw new Error("a Collaborator has Add agents");
  await collaborator.close();
  console.log("ok");
} finally {
  await b.close();
}
