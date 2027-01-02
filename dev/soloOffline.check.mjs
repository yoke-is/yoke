// Headless check: one person using Yoke alone needs no server, ours or theirs. With no relay
// reachable (the mock's default, as in scripts/check-app-bar-fit.mjs), the solo flows work: the
// local projects list, a message to an agent gets its answer, the Board shows the tasks, an agent is
// added and a new local project opens. It runs them twice, once with every command that reaches a
// server never answering (a host that drops packets) and once with each one failing at once (no
// route; and signed in), so a solo flow that waits on the network, or breaks without it, fails here.
//
// Each command a solo flow calls is listed below as LOCAL (its Rust reads and writes only this Mac,
// or another of the person's Macs over SSH) or SERVER (it can reach a server, for one of the
// features that need one). A solo step that calls a SERVER command fails, and so does one that calls
// a command in neither list: say which it is, after reading its Rust, before adding it. Launch may
// call SERVER commands, for the features that show their own state on the screen, as long as no
// solo flow waits on them. An event the mock itself emits is left out: there it stands in for Rust,
// which tells the window directly. One the app's page emits is a command like any other.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/soloOffline.check.mjs [OUT_DIR]
// SOLO_LIST=1 prints the commands each step called.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { agentRow } from './agentRow.mjs';
import { openProjectMenu } from './projectMenu.mjs';

// What legitimately needs the network, by feature, among the commands the solo flows' screens call
// (and, for each feature, the command that opens it). `anytime` marks a feature's own control or
// timer, which may call it beside any solo step; the rest come only at launch.
const SERVER = {
  // Sign-in: Clerk (auth::person reads /oauth/userinfo once a sign-in is saved; photo.rs loads
  // the photo from img.clerk.com).
  auth_person: { why: 'sign-in' },
  auth_photo: { why: 'sign-in' },
  // Sharing: a link opened from outside resolves against the relay with the person's sign-in.
  take_shared_item_link: { why: 'sharing' },
  // Sharing: a health read of the relay, so Share and Invite people show only when it answers,
  // again on its own timer while it doesn't (watchRelay in src/room.ts).
  relay_up: { why: 'sharing', anytime: true },
  room_invites: { why: 'sharing' },
  // Sharing: answers a guest whose Send to agents a restart cut off (offer_canvas in room.rs). For a
  // project that isn't shared it stops before the relay, but the window asks for every project.
  room_canvas_take: { why: 'sharing', anytime: true },
  // Credits: the balance from the relay (ai::status), which read-aloud's Listen control reads
  // when a reply shows.
  ai_status: { why: 'credits for read-aloud and Memory', anytime: true },
  // Memory: Sparkle, for a project the host turned it on for.
  memory_read: { why: 'Memory' },
  // Deploys: Cloudflare previews through the relay.
  site_deploy_state: { why: 'deploys' },
  // Updates: GitHub releases (latest.json), and this release's notes from GitHub.
  update_check: { why: 'updates' },
  whats_new: { why: 'updates' },
};

// Read in Rust as needing no Yoke server: the project store, bd, kitchen, chat files, settings and
// the Keychain, on this Mac or the person's own Macs over SSH. accounts_list, agent_hire and setup_status
// also ask the agents' own vendor (`claude auth status`, Anthropic's spend cap), as the agents do.
// bd_mirror_now reaches the project server only for a project moved there (bd_mirror::kept_here),
// which isn't solo use; hands_refresh's review tickets the person's own Concierge. repair_asks reads
// what a Fix with Claude session waits for, kept in memory, and project_links the links between this
// Mac's own projects. check_in is left out on purpose: it tells the people in a shared project that the
// person is there, so a project nobody shares never calls it.
const LOCAL = new Set(`
  accounts_list add_project agent_aliases agent_brief agent_hire agent_last_move agent_models
  agent_prompts app_mode app_version auth_available autoscale_kept autoscale_state bd_mirror_now
  bead_activity bead_blocked_comments beads_list build_cleanup_state channels_list chat_history chat_outbox chat_poll
  chat_send claude_pointer_offer dm_conversations ensure_project_swarms front_desks get_settings
  hands_list hands_refresh has_beads host_name item_shares_made_before jobs_list jobs_status
  kitchen_status last_project_action library_list list_projects memories_list message_timing_read node_agents
  plugin:event|listen plugin:event|unlisten presence_state project_accountable project_links
  repair_asks session_members set_badge set_title setup_status stop_state take_join_link team_shared_choice
  update_schedule urgent_look usage_view voice_status voice_talk_key
`.split(/\s+/).filter(Boolean));

const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const problems = [];
try {
  for (const server of ['hang', 'fail']) {
    const page = await browser.newPage({ viewport: { width: 1300, height: 820 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // Wrap the mock's IPC before it is installed: record each command under the step that called
    // it, and stand in for a server that never answers, or that can't be reached.
    await page.addInitScript(({ server, names }) => {
      const reach = new Set(names);
      window.__solo = { step: 'launch', calls: [] };
      let inner;
      // Who called emit: the first frame past this script's own and Tauri's API (Vite's bundled deps).
      const fromMock = () => {
        const frames = new Error().stack.split('\n').filter((l) => /https?:/.test(l) && !l.includes('/.vite/deps/'));
        return !!frames[0]?.includes('/dev/mock.ts');
      };
      const internals = {};
      Object.defineProperty(internals, 'invoke', {
        configurable: true,
        set: (f) => { inner = f; },
        get: () => inner && ((cmd, args, options) => {
          if (cmd !== 'plugin:event|emit' || !fromMock()) window.__solo.calls.push([window.__solo.step, cmd]);
          if (!reach.has(cmd)) return inner(cmd, args, options);
          return server === 'hang' ? new Promise(() => {}) : Promise.reject({ kind: 'failed', message: "Couldn't reach the server." });
        }),
      });
      window.__TAURI_INTERNALS__ = internals;
      // Open on the Board, as a person who left it there does, with no task list read yet: what
      // it shows, it read itself.
      localStorage.setItem('yoke.view', 'board');
      localStorage.setItem('yoke.build', 'board');
    }, { server, names: Object.keys(SERVER) });
    const step = (name) => page.evaluate((name) => { window.__solo.step = name; }, name);
    const shot = (name) => out && page.screenshot({ path: `${out}/solo-${server}-${name}${process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : ''}.png` });
    const flow = async (name, run) => {
      await step(name);
      try { await run(); } catch (e) { problems.push(`${server}: ${name}: ${e.message.split('\n')[0]}`); }
      await shot(name);
    };
    // Waits for what a step should show, and says which it was when it never does.
    const see = (locator, what, timeout = 10_000) => locator.waitFor({ timeout }).catch(() => { throw new Error(`${what} never showed`); });

    // Signed out for one run and signed in for the other: a sign-in alone doesn't make solo use
    // need a server.
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none${server === 'fail' ? '&signedin=1' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const side = page.getByRole('navigation', { name: 'Projects' });

    await flow('launch', async () => {
      await see(page.locator('.app-bar h1'), 'the open project');
      await see(page.locator('.lane .card').first(), "the Board's tasks");
      await shot('launch-board');
      await openProjectMenu(page);
      const names = await side.locator('.projects .name').allTextContents();
      assert.ok(names.length >= 2, `the local projects list (${JSON.stringify(names)})`);
      await page.keyboard.press('Escape');
      await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
    });
    await flow('chat', async () => {
      const box = page.locator('.vc-text');
      await box.click({ timeout: 10_000 });
      await page.keyboard.type('@AD what is left on the build?');
      await page.keyboard.press('Escape');
      await page.keyboard.press('Enter');
      await see(page.locator('.msg.me .bubble', { hasText: 'what is left on the build' }), 'the sent message');
      // The mock's agent answers a moment later, through the same chat files.
      await see(page.locator('.thread .thread-bar', { hasText: '1 reply' }).first(), "the agent's answer", 15_000);
    });
    await flow('board', async () => {
      await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
      await see(page.locator('.lane .card').first(), "the Board's tasks");
      await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
    });
    await flow('add agent', async () => {
      await page.locator('aside.panel .panel-add-agent').click({ timeout: 10_000 });
      const dialog = page.locator('.dialog[aria-label="Connect your Claude Code or Codex subscription"]');
      await dialog.getByRole('button', { name: /^On this Mac/ }).click();
      await dialog.locator('button.type-tile', { hasText: 'Claude' }).first().click();
      await dialog.locator('input[name="cook"]').fill('solo');
      await dialog.locator('button[type="submit"]').click();
      await see(dialog.locator('.hire-status .notice'), "the added agent's notice");
      await page.keyboard.press('Escape');
      await see(agentRow(page, 'solo'), "the added agent's row");
    });
    await flow('add project', async () => {
      await openProjectMenu(page);
      await side.getByRole('button', { name: 'Add project' }).click();
      await page.locator('main input[name=name]').fill('Offline Garden');
      await page.locator('main').getByRole('button', { name: 'Add project', exact: true }).click();
      await see(page.locator('.app-bar h1', { hasText: 'Offline Garden' }), 'the new project');
      await see(page.locator('.vc-text'), "the new project's composer");
    });
    // Polls that run while the person reads count as solo use too.
    await flow('idle', () => page.waitForTimeout(4000));

    const calls = await page.evaluate(() => window.__solo.calls);
    if (process.env.SOLO_LIST) {
      const by = {};
      for (const [s, c] of calls) (by[s] ??= new Set()).add(c);
      for (const s in by) console.log(server, s, [...by[s]].sort().join(' '));
    }
    for (const [s, cmd] of new Map(calls.map(([s, c]) => [`${s}|${c}`, [s, c]])).values()) {
      if (cmd in SERVER) {
        if (s !== 'launch' && !SERVER[cmd].anytime) problems.push(`${server}: ${s} called ${cmd}, which needs a server (${SERVER[cmd].why})`);
      } else if (!LOCAL.has(cmd)) {
        problems.push(`${server}: ${s} called ${cmd}, which isn't listed: add it to LOCAL or SERVER after reading its Rust`);
      }
    }
    for (const e of errors) problems.push(`${server}: page error: ${e}`);
    await page.close();
  }
} finally {
  await browser.close();
}
if (problems.length) {
  console.error(`Solo use needed a server:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log('solo use with no server: ok');
