// Record the native fixtures with page_publish::tests and page_preview::tests, then:
// PUBLICATION_FIXTURE=... PREVIEW_FIXTURE=... SCREENSHOT_DIR=... scripts/slot.sh -- python3 scripts/check-ui.py --timeout 240 -- node dev/guestPreviewDeploy.check.mjs
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const publication = JSON.parse(await readFile(process.env.PUBLICATION_FIXTURE, 'utf8'));
const wrapper = JSON.parse(await readFile(process.env.PREVIEW_FIXTURE, 'utf8'));
const out = process.env.SCREENSHOT_DIR;
assert(out && process.env.YOKE_MOCK_URL); await mkdir(out, { recursive: true });
const csp = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8')).app.security.csp;
const nativePage = JSON.parse(publication.text.split('```preview\n')[1].split('\n```')[0]);
assert.equal(nativePage.url, wrapper.url);
const original = { type: 'posted', id: 'local-page', at: 1, file: 'agent-page.md', text: '```preview\n' + JSON.stringify({ id: nativePage.id, url: nativePage.publishedFrom, title: nativePage.title, revision: nativePage.revision }) + '\n```' };

async function prepare(browser, role) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 850 } });
  const page = await context.newPage(); page.setDefaultTimeout(15000);
  const errors = [], requests = []; let seeding = true;
  page.on('pageerror', error => { if (!(seeding && /beads\.local\.json.*access control/.test(error.message))) errors.push(error.message); });
  page.on('request', request => requests.push(request.url()));
  // Synthetic published content only: no real website, auth, billing or local dev server.
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(process.env.YOKE_MOCK_URL).origin) return route.continue();
    if (url.origin === new URL(nativePage.url).origin) return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Published demo</title><h1>Published demo app</h1><p>This is the uploaded build.</p><button onclick="this.textContent=\'Saved\'">Try the demo</button>' });
    return route.abort();
  });
  await page.route('**/dev/mock.html*', async route => {
    const response = await route.fetch({ maxRetries: 2 });
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
  });
  await page.route('**/dev/beads.local.json*', route => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
  const used = new Map();
  await page.route('**/__published-wrapper/*', route => {
    const url = route.request().url(), n = used.get(url) ?? 0; used.set(url, n + 1);
    const response = wrapper.responses[Math.min(n, wrapper.responses.length - 1)];
    return route.fulfill({ status: response.status, headers: response.headers, body: response.body });
  });
  const url = new URL(process.env.YOKE_MOCK_URL);
  url.search = role === 'host' ? '?signedin=1&silent=1&update=none' : `?signedin=1&silent=1&mode=guest&access=${role}&update=none`;
  await page.goto(url.href); await page.locator('html[data-mock-ready]').waitFor(); seeding = false;
  return { context, page, errors, requests };
}

async function install(page, events, role) {
  await page.evaluate(async ({ events, publication, original, nativePage, role }) => {
    const app = await import('/src/app.ts');
    const { chat, loadThreads } = await import('/src/chat.ts');
    const p = app.state.projects.find(p => p.id === app.state.selected) ?? app.state.projects[0];
    if (!p) throw Error('Mock project is missing');
    if (app.state.role !== (role === 'host' ? 'host' : 'guest')) throw Error('Wrong mock role');
    app.state.selected = p.id; app.state.view = 'chat';
    let shared = events.length > 1, deployed = shared, serial = 0;
    const calls = [], ipc = window.__TAURI_INTERNALS__;
    const previous = ipc.invoke.bind(ipc);
    ipc.invoke = async (cmd, args = {}) => {
      if (cmd === 'site_deploy_state') return { local: true, site: 'dist', live: deployed ? nativePage.url : null, access: 'permissioned', pack: { state: 'none', paid_until: null, price_credits: 5 } };
      if (cmd === 'site_deploy' || cmd === 'page_preview_share') {
        calls.push([cmd, args]);
        if (role !== 'host') throw Error('A guest must never publish');
        if (cmd === 'site_deploy') { deployed = true; return { project: p.id, ok: true, action: 'deploy', at: 1, url: nativePage.url, skipped: [] }; }
        if (!deployed || args.url !== nativePage.url || args.source.url !== nativePage.publishedFrom) throw Error('Wrong publication reference');
        shared = true; return publication;
      }
      if (['chat_history', 'chat_poll', 'chat_outbox'].includes(cmd) && args.id === p.id) {
        const wire = JSON.parse(JSON.stringify(shared ? [original, publication] : [original]));
        return cmd === 'chat_history' ? wire : { events: wire, errors: [], agent_requests: [], cursor: shared ? 2 : 1, full: true };
      }
      if (cmd === 'page_preview_open') {
        calls.push([cmd, args]);
        if (args.url !== nativePage.url) throw Error('Guest attempted a local server');
        return `${location.origin}/__published-wrapper/${++serial}`;
      }
      if (cmd === 'open_url') { calls.push([cmd, args]); return null; }
      return previous(cmd, args);
    };
    chat.threads.delete(p.id); await loadThreads([p]); app.render();
    window.previewAcceptance = { calls, project: p.id };
  }, { events, publication, original, nativePage, role });
  await page.locator('.page-preview').filter({ visible: true }).first().waitFor();
}

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const host = await prepare(browser, 'host');
    await install(host.page, [original], 'host');
    await host.page.locator('.page-preview').first().getByRole('button', { name: 'Deploy preview', exact: true }).click();
    const dialog = host.page.getByRole('dialog', { name: 'Share a built preview', exact: true });
    await host.page.waitForFunction(() => document.querySelector('.page-deploy-dialog')?.textContent.includes('Costs 5 credits'));
    await host.page.screenshot({ path: join(out, `${name}-host-consent.png`) });
    await host.page.setViewportSize({ width: 390, height: 844 });
    const box = await dialog.boundingBox(); assert(box && box.x >= 0 && box.x + box.width <= 390);
    assert(await dialog.locator('button').evaluateAll(buttons => buttons.every(b => b.scrollWidth <= b.clientWidth + 1)));
    await host.page.screenshot({ path: join(out, `${name}-host-consent-narrow.png`) });
    await host.page.setViewportSize({ width: 1000, height: 850 });
    await dialog.getByRole('button', { name: 'Deploy and share', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await host.page.waitForFunction(() => document.querySelector('.page-preview .page-origin')?.textContent.includes('built.example.test'));
    const wire = await host.page.evaluate(async () => (await import('/src/chat.ts')).chat.threads.get(window.previewAcceptance.project));
    assert.equal(wire.length, 2); assert.deepEqual(wire[1], publication); assert.deepEqual(wire[0], original);
    const commands = await host.page.evaluate(() => window.previewAcceptance.calls);
    assert.equal(commands.filter(c => c[0] === 'site_deploy').length, 1);
    assert.equal(commands.filter(c => c[0] === 'page_preview_share').length, 1);
    await host.page.screenshot({ path: join(out, `${name}-host-published.png`) });
    for (const role of ['viewer', 'collaborator']) {
      const guest = await prepare(browser, role);
      await install(guest.page, [original], role);
      assert(await guest.page.locator('.page-preview .page-load').first().isDisabled());
      await guest.page.evaluate(async wire => {
        const app = await import('/src/app.ts');
        (await import('/src/chat.ts')).replaceThread(app.state.selected, JSON.parse(JSON.stringify(wire))); app.render();
      }, wire);
      await guest.page.waitForFunction(() => !document.querySelector('.page-preview .page-load')?.disabled);
      assert.equal(await guest.page.locator('.page-deploy').count(), 0);
      await guest.page.reload(); await guest.page.locator('html[data-mock-ready]').waitFor();
      await install(guest.page, wire, role);
      // The agent's own post folds under the published one, which stays in view.
      const shown = guest.page.locator('.page-preview').filter({ visible: true });
      assert.equal(await shown.count(), 1);
      assert((await shown.locator('.page-origin').textContent()).includes('built.example.test'));
      assert(!(await shown.locator('.page-load').isDisabled()));
      await shown.locator('.page-load').click();
      const frame = guest.page.frameLocator('.page-live-layer > .page-live-surface > iframe').frameLocator('iframe');
      await frame.getByRole('button', { name: 'Try the demo', exact: true }).click();
      await frame.getByRole('button', { name: 'Saved', exact: true }).waitFor();
      assert.deepEqual(await frame.locator('body').evaluate(() => {
        let blocked = false; try { void parent.document.body; } catch { blocked = true; }
        return { blocked, ipc: typeof window.__TAURI_INTERNALS__ };
      }), { blocked: true, ipc: 'undefined' });
      await shown.locator('header').scrollIntoViewIfNeeded();
      await guest.page.screenshot({ path: join(out, `${name}-${role}-published.png`) });
      await guest.page.locator('.page-live-tools').getByRole('button', { name: 'Open externally', exact: true }).click();
      assert(await guest.page.evaluate(url => window.previewAcceptance.calls.some(c => c[0] === 'open_url' && c[1].url === url), nativePage.url));
      assert.equal(guest.requests.filter(url => new URL(url).port === '3000').length, 0);
      assert.equal((await guest.page.evaluate(() => window.previewAcceptance.calls)).filter(c => ['site_deploy', 'page_preview_share'].includes(c[0])).length, 0);
      await guest.page.evaluate(async () => (await import('/src/stopSignal.ts')).stopped());
      assert.equal(await guest.page.locator('.page-live-layer iframe').count(), 0);
      assert.deepEqual(guest.errors, []);
      await guest.context.close();
    }
    assert.deepEqual(host.errors, []); await host.context.close();
    console.log(`${name}: PASS host consent/publish, native post replay, Viewer/Collaborator update + reload, sandboxed app, no localhost requests, Stop`);
  } finally { await browser.close(); }
}
