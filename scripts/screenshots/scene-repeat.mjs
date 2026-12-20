// Runs one release scene many times at once, on a throttled CPU, to make a flake that shows only
// on a loaded CI runner fail here too. Each run gets a fresh context of one browser, and none is
// retried, so every failure counts. A run ends once everything the scene frames and its steps point
// at has shown: it doesn't measure the steps or take the picture, so a flake in those isn't caught.
//   python3 scripts/check-ui.py --timeout 600 -- node scripts/screenshots/scene-repeat.mjs \
//     --scene ID [--repeat 40] [--parallel 4] [--throttle 6]
// Prints how many runs failed, each distinct failure with the runs it came from, and exits 1 when
// any did.
import { chromium } from 'playwright-core';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { SCENES } from './release-scenes.mjs';
import { captureScene, ready } from './release-features.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

/** The run's settings from the command line, refusing what can't run. */
export function repeatArgs(args) {
  const { values } = parseArgs({ args, options: { scene: { type: 'string' }, repeat: { type: 'string', default: '40' }, parallel: { type: 'string', default: '4' }, throttle: { type: 'string', default: '1' } } });
  if (!values.scene) throw Error('Pass --scene ID: one of the scenes in scripts/screenshots/release-scenes.mjs');
  if (!Object.hasOwn(SCENES, values.scene)) throw Error(`No scene called ${values.scene} in scripts/screenshots/release-scenes.mjs`);
  const whole = (name, min) => {
    const n = Number(values[name]);
    if (!Number.isInteger(n) || n < min) throw Error(`--${name} takes a whole number from ${min} up, not ${values[name]}`);
    return n;
  };
  const repeat = whole('repeat', 1), parallel = Math.min(whole('parallel', 1), repeat), throttle = whole('throttle', 1);
  return { scene: values.scene, repeat, parallel, throttle };
}

/** Calls `run(i)` for i in 0..n-1 with at most `parallel` at once; resolves to every result in order. */
export async function pool(n, parallel, run) {
  const results = new Array(n);
  let next = 0;
  const worker = async () => {
    while (next < n) {
      const i = next++;
      results[i] = await run(i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, n) }, worker));
  return results;
}

/** Each run's outcome as lines to print: the failure count, then each distinct error once, with its runs. */
export function summary(results) {
  const failed = results.flatMap((r, i) => (r.error ? [{ run: i + 1, ...r }] : []));
  const lines = [`${failed.length} of ${results.length} runs failed`];
  const byError = new Map();
  for (const f of failed) byError.set(f.error, [...(byError.get(f.error) ?? []), f]);
  for (const [error, runs] of byError) {
    lines.push(`${runs.length}× ${error}`, `   runs ${runs.map((f) => `${f.run} (${(f.ms / 1000).toFixed(1)} s)`).join(', ')}`);
  }
  return lines;
}

async function main() {
  const { scene: id, repeat, parallel, throttle } = repeatArgs(process.argv.slice(2));
  const url = URL.canParse(process.env.YOKE_MOCK_URL ?? '') ? new URL(process.env.YOKE_MOCK_URL) : null;
  if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Set YOKE_MOCK_URL to the local dev/mock.html (run through scripts/check-ui.py)');
  const csp = JSON.parse(await readFile(join(root, 'src-tauri/tauri.conf.json'), 'utf8')).app.security.csp;
  const browser = await chromium.launch({ headless: true });
  try {
    // The same page release-features.mjs opens for a scene, with the CPU slowed as asked.
    const open = async (query = '') => {
      const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 2, reducedMotion: 'reduce', timezoneId: 'UTC' });
      const page = await context.newPage();
      try {
        page.setDefaultTimeout(15000);
        if (throttle > 1) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: throttle });
        await page.route('**/dev/mock.html*', async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
        });
        await page.route('**/dev/*.local.*', (route) => route.abort());
        await page.goto(`${url.href}?hooli=1&signedin=1&silent=1&update=none&${query}`);
        await page.locator('html[data-mock-ready] .window').waitFor();
        return page;
      } catch (e) {
        await context.close();
        throw e;
      }
    };
    // No picture: a run passes once everything the scene frames and points at has shown.
    const shoot = (page, _id, selector, _pad, steps) => ready(page, selector, steps);
    console.log(`Scene ${id}: ${repeat} runs, ${parallel} at once, CPU ${throttle}× slower`);
    const results = await pool(repeat, parallel, async () => {
      const start = Date.now();
      try {
        await captureScene(id, SCENES[id], open, shoot, true);
        return { ms: Date.now() - start };
      } catch (e) {
        return { ms: Date.now() - start, error: e.message.split('\n')[0] };
      }
    });
    const lines = summary(results);
    console.log(lines.join('\n'));
    if (results.some((r) => r.error)) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
