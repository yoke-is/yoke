// Capture the app itself and its own demo components; never launch the desktop binary.
import { chromium } from 'playwright-core';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';

const url = new URL(process.env.YOKE_MOCK_URL);
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use the local dev mock');
const out = resolve(process.argv[2] || 'artifacts/screenshots');
const source = execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim();
const dirty = Boolean(execFileSync('git', ['status', '--porcelain'], {encoding:'utf8'}).trim());
const config = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));
if (typeof config.app.security.csp !== 'string') throw Error('Capture requires a string app CSP');
const {version} = JSON.parse(await readFile('package.json', 'utf8'));
await mkdir(out, {recursive:true});
const browser = await chromium.launch({headless:true, ...(process.env.CHROME ? {executablePath:process.env.CHROME} : {})});
const images = [];
try {
  const page = await browser.newPage({viewport:{width:1440,height:960}, deviceScaleFactor:1, reducedMotion:'reduce', timezoneId:'UTC'});
  page.setDefaultTimeout(15000);
  await page.route('**/dev/mock.html*', async route => {
    const response = await route.fetch({ maxRetries: 2 });
    await route.fulfill({response, headers:{...response.headers(), 'content-security-policy':config.app.security.csp}});
  });
  await page.goto(url.href + '?hooli=1&signedin=1&silent=1&update=none');
  await page.locator('.window').waitFor();
  // Loaded: the mock answers commands and the sidebar names the signed-in person.
  await page.locator('html[data-mock-ready]').waitFor({state:'attached'});
  await page.locator('.account-row .name').waitFor();
  const views = {
    chat: ['main.chat .thread', 'Put fresher ranking behind a flag', 'Chat with your team and agents'],
    board: ['main.board', 'Rank fresher pages first', 'Tasks, owners and progress on the Board'],
    memory: ['main.memory', 'Infra caps the news crawl', 'Saved decisions and moments in Memory'],
  };
  for (const [view, [selector, words, alt]] of Object.entries(views)) {
    await page.evaluate(async view => (await import('/src/app.ts')).setView(view), view);
    await page.locator(selector).waitFor();
    await page.waitForFunction(words => document.querySelector('main').textContent.includes(words), words);
    await settled();
    if (view === 'chat') await page.locator('.thread').evaluate(el => el.scrollTop = 0);
    const file = `${view}.png`;
    await page.screenshot({path:join(out,file)});
    images.push({file, alt, width:1440, height:960, kind:'app'});
  }
  await page.evaluate(async () => {
    window.snapshotDemos = await import('/src/components/whatsNewDemos.ts');
    const host = document.createElement('div');
    host.id = 'snapshot-demo';
    host.style.cssText = 'position:fixed;inset:0 auto auto 0;width:640px;background:white;z-index:2147483647';
    document.body.append(host);
  });
  const ids = await page.evaluate(() => window.snapshotDemos.DEMO_IDS);
  if (!ids.length) throw Error('No app demos found');
  for (const id of ids) {
    if (!/^[a-z0-9-]+$/.test(id)) throw Error('Unsafe demo name');
    const alt = await page.evaluate(id => {
      const scene = window.snapshotDemos.demo(id);
      if (!scene) throw Error('Missing demo: '+id);
      document.getElementById('snapshot-demo').replaceChildren(scene);
      return scene.getAttribute('aria-label');
    },id);
    await settled();
    const scene = page.locator('#snapshot-demo > *');
    const box = await scene.boundingBox();
    if (!box || box.width < 10 || box.height < 10) throw Error('Empty demo: '+id);
    const file = `demo-${id}.png`;
    await scene.screenshot({path:join(out,file)});
    images.push({file,alt,width:Math.round(box.width),height:Math.round(box.height),kind:'demo'});
  }
  await writeFile(join(out,'manifest.json'), JSON.stringify({source,dirty,version,images},null,2)+'\n');
  console.log(`Captured ${images.length} images from ${source} (v${version}) in ${out}`);
  async function settled() {
    await page.evaluate(async () => {await document.fonts.ready; await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));});
  }
} finally {await browser.close();}
