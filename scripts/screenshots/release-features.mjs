// Real app captures for one release's What's new: each feature bullet's <!-- demo:ID --> gets a
// picture of that feature, taken in dev/mock.html with synthetic data (never the desktop app).
// YOKE_MOCK_URL=… node scripts/screenshots/release-features.mjs --version X.Y.Z [--notes FILE] [--out DIR]
// With --all --out DIR instead of --version: every scene, to check that they still work.
// With --scenes ID[,ID] --out DIR: only those scenes, while iterating on them (run --all before review).
// Each run first clears the .png files in its --out folder; the bundled one is replaced only once every scene has passed.
import { chromium } from 'playwright-core';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { featureDemos } from '../changelog/release-copy.mjs';
import { SCENES } from './release-scenes.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bundled = join(root, 'src/assets/whats-new/release');

/** The middle of the part of `box` inside `clip`, in percent of the clip; null when none of it shows. */
export function pointIn(box, clip) {
  const along = (at, size, from, length) => {
    const start = Math.max(at, from), end = Math.min(at + size, from + length);
    return end - start < 2 ? null : Math.round((((start + end) / 2 - from) / length) * 1000) / 10;
  };
  const x = along(box.x, box.width, clip.x, clip.width), y = along(box.y, box.height, clip.y, clip.height);
  return x === null || y === null ? null : { x, y };
}

/**
 * Waits for what a scene framed and for every control its steps point at, before the picture is
 * taken: measured() reads the steps with locator.all(), which doesn't wait. An element frame()
 * marked can be replaced when the page redraws (a panel that loads its task, a dialog that
 * fetches), and the mark goes with it, so that case says to frame by a stable selector instead.
 */
export async function ready(page, selector, steps = []) {
  try {
    await page.locator(selector).first().waitFor();
  } catch (e) {
    if (!selector.includes('[data-release-frame]')) throw e;
    throw Error(`The element frame() marked is gone: the page redrew it after the scene marked it. Return a stable selector (a class) instead of frame(), and wait for what loads. (${e.message})`, { cause: e });
  }
  for (const { text, at } of steps) {
    try {
      await page.locator(at).first().waitFor();
    } catch (e) {
      throw Error(`"${text}" (${at}) never showed: ${e.message}`, { cause: e });
    }
  }
}

/**
 * The mock page's code with the other Mac in its sample data called Sunroom iMac everywhere: a
 * release picture shows made-up names only.
 */
export function madeUpMac(code) {
  const name = code.match(/id:\s*"01SEEDREMOTE",\s*name:\s*"([^"]+)"/)?.[1];
  if (!name) throw Error('The other Mac (01SEEDREMOTE) is not in dev/mock.ts, so its name could show in a picture');
  const words = name.split(' ').map((w) => w.replace(/[^\w]/g, '\\$&')).join('([ -]?)');
  return code.replace(RegExp(words, 'gi'), (found, gap) => {
    const made = `Sunroom${gap}iMac`;
    return found === found.toLowerCase() ? made.toLowerCase() : made;
  });
}

/** The computer names the sample data gives its Macs, such as studio-mini. One plain word (studio) can be anything; imac can't, since the Mac is an iMac. */
export const sampleHosts = (code) => [...new Set([...code.matchAll(/\bhost:\s*"([a-z0-9]+(?:[-.][a-z0-9]+)+|imac)"/gi)].map((m) => m[1]))];

/**
 * What in `text` a release picture can't show: a task or epic id, one of `hosts` or an internal
 * tool's name. The release email and the changelog publish these pictures.
 */
export function internalWords(text, hosts) {
  const found = [
    // srch, launch, dro and blog are the sample projects' own prefixes.
    ...text.matchAll(/\b(?:task|epic|yoke|srch|launch|dro|blog)-(?=[a-z]*\d)[a-z0-9]+(?:\.\d+)*\b/gi),
    ...text.matchAll(/\b(?:knightwatch|plow|kitchens?|roborev|dolt)\b/gi),
    ...(hosts.length ? text.matchAll(RegExp(`(?<![\\w-])(?:${hosts.map((host) => host.replaceAll('.', '\\.')).join('|')})(?![\\w-])`, 'g')) : []),
  ];
  return [...new Set(found.map((m) => m[0]))];
}

/** Takes the id out of every task and epic pill, so a picture of Board cards shows only their mark, priority and size. */
export const hideIds = (page) => page.addStyleTag({ content: '.task-id-pill .pill-id { display: none !important; }' });

/** Each text on the page that shows inside `clip`, what a field holds or suggests included. */
export function drawnText(page, clip) {
  return page.evaluate((clip) => {
    /** Whether part of `box`, of `el`'s content, is left inside the picture and every box that cuts `el` off. */
    const shows = (box, el) => {
      let [l, t, r, b] = [Math.max(box.left, clip.x), Math.max(box.top, clip.y), Math.min(box.right, clip.x + clip.width), Math.min(box.bottom, clip.y + clip.height)];
      for (let e = el; e && e !== document.body; e = e.parentElement) {
        const style = getComputedStyle(e);
        if (style.overflow !== 'visible') {
          const by = e.getBoundingClientRect();
          [l, t, r, b] = [Math.max(l, by.left), Math.max(t, by.top), Math.min(r, by.right), Math.min(b, by.bottom)];
        }
        if (style.position === 'fixed') break;
      }
      return r - l > 1 && b - t > 1;
    };
    const seen = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const out = [];
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) {
      const node = texts.currentNode, el = node.parentElement;
      if (!node.data.trim() || !seen(el)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if ([...range.getClientRects()].some((box) => shows(box, el))) out.push(node.data.trim());
    }
    for (const el of document.querySelectorAll('input:not([type=password]), textarea, select')) {
      // A closed list draws its chosen option only, which has no box of its own.
      const text = el.matches('select') ? el.selectedOptions[0]?.text : el.value || el.placeholder;
      if (text && seen(el) && shows(el.getBoundingClientRect(), el)) out.push(text);
    }
    return out;
  }, clip);
}

/**
 * A page on dev/mock.html in a new context of `browser`, so what one scene turns on (the mock keeps
 * its state in localStorage) never shows in the next. `throttle` slows its CPU that many times.
 * `browser` is Chromium: WebKit doesn't know these clipboard permissions.
 */
export async function openMock(browser, url, csp, query = '', throttle = 1) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 2, reducedMotion: 'reduce', timezoneId: 'UTC' });
  const page = await context.newPage();
  try {
    // A copy is refused without these, and its picture says so. Playwright's headless Chromium keeps a
    // clipboard of its own; a full Chrome named in CHROME can use the Mac's.
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url.origin });
    page.setDefaultTimeout(15000);
    if (throttle > 1) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: throttle });
    await page.route('**/dev/mock.html*', async (route) => {
      // Tries again only when the connection is reset.
      const response = await route.fetch({ maxRetries: 2 });
      await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
    });
    await page.route('**/dev/mock.ts*', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: madeUpMac(await response.text()) });
    });
    // A maintainer's own local dumps (real accounts, beads) never show in a picture.
    await page.route('**/dev/*.local.*', (route) => route.abort());
    await page.goto(`${url.href}?hooli=1&signedin=1&silent=1&update=none&${query}`);
    // The first screens, before there is a project, are drawn without the app's window frame.
    await page.locator('html[data-mock-ready] :is(.window, main.first-run)').waitFor();
    return page;
  } catch (e) {
    await context.close();
    throw e;
  }
}

/** The 16:9 frame around what `selector` finds, inside the window: the part of the page a picture keeps. */
export async function sceneClip(page, id, selector, pad) {
  const target = page.locator(selector).first();
  await page.evaluate(async () => { await document.fonts.ready; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); });
  const box = await target.boundingBox();
  if (!box || box.width < 2 || box.height < 2) throw Error(`Nothing to capture for ${id}`);
  const view = page.viewportSize();
  const width = Math.min(view.width, Math.max(box.width + 2 * pad, (box.height + 2 * pad) * 16 / 9));
  const height = Math.round(width * 9 / 16);
  // Centred when the feature fits; otherwise from its top-left, where a feature starts.
  const start = (at, size, frame, limit) => Math.max(0, Math.min(limit - frame, size + 2 * pad > frame ? at - pad : at + size / 2 - frame / 2));
  return { x: start(box.x, box.width, width, view.width), y: start(box.y, box.height, height, view.height), width, height };
}

/** A scene's notes, each with the point in the picture where the control it's about was found. */
export async function measured(page, steps, clip) {
  const out = [];
  for (const { text, at } of steps) {
    let point = null;
    for (const el of await page.locator(at).all()) {
      // What's in the control, not its whole row: a short line of text leaves most of a wide row
      // empty. A control with nothing in it (a divider, a field) has only its own box.
      const box = await el.evaluate((e) => {
        const inside = document.createRange();
        inside.selectNodeContents(e);
        const r = [inside.getBoundingClientRect(), e.getBoundingClientRect()].find((b) => b.width > 2 && b.height > 2);
        return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
      });
      if ((point = box && pointIn(box, clip))) break;
    }
    if (!point) throw Error(`Nothing in the picture for "${text}" (${at})`);
    out.push({ text, ...point });
  }
  return out;
}

/**
 * Where a scene's picture goes and its notes' points in it. The app replaces its whole window when
 * a poll answers, so a control found just before that is gone by the time its place is read. So
 * all of it is measured again, for up to `forMs`, until nothing was taken away meanwhile. What
 * frame() marked never comes back, so that fails at once.
 */
export async function framed(page, id, selector, pad, steps, forMs = 5000) {
  for (const end = Date.now() + forMs; ;) {
    try {
      const clip = await sceneClip(page, id, selector, pad);
      return { clip, steps: await measured(page, steps, clip) };
    } catch (e) {
      if (Date.now() >= end || !/^Nothing (to capture|in the picture) for |not attached to the DOM/.test(e.message)) throw e;
      if (selector.includes('[data-release-frame]') && !(await page.locator(selector).count())) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** Whether a Playwright wait ran out, also when ready() wrapped it to say which control it was for. */
const timedOut = (e) => !!e && (e.name === 'TimeoutError' || timedOut(e.cause));

/**
 * Runs one scene on a page `open` loads and returns what `shoot` makes of it. A failure a new page
 * can undo gets one more try from one: the page navigated after the mock was ready (a dev-server
 * reload throws away everything the scene did, and a picture taken after one can't be trusted), a
 * redraw dropped what frame() marked or took a control away as it was measured, or a wait timed
 * out, as any can on a loaded Mac. A control that's really missing fails both times. `flaky` gets a line for a scene that needed its second try.
 */
export async function captureScene(id, scene, open, shoot, { flaky = [], retried = false } = {}) {
  let page, navigated = null;
  try {
    page = await open(scene.query);
    // A new document only: a URL change within the page (pushState, a hash) keeps what the scene did.
    page.on('domcontentloaded', () => { navigated ??= page.url(); });
    const { selector, pad = 16 } = await scene.run({ page });
    await ready(page, selector, scene.steps);
    const shot = await shoot(page, id, selector, pad, scene.steps);
    if (navigated) throw Error(`the page navigated to ${navigated} while the scene ran`);
    return shot;
  } catch (e) {
    // A navigation that began before the listener was on shows only in the error it causes.
    if (page && !navigated && /Execution context was destroyed/.test(e.message)) navigated = page.url();
    let again = null;
    if (navigated) {
      again = `the page navigated (to ${navigated}) while the scene ran`;
    } else {
      const marked = await page?.evaluate(() => window.__releaseFramed === true).catch(() => false);
      if (marked && (await page.locator('[data-release-frame]').count().catch(() => 1)) === 0) {
        again = 'the page redrew what frame() marked; give this scene a stable selector instead of frame()';
      } else if (timedOut(e)) {
        again = `timed out (${e.message.split('\n')[0]})`;
      } else if (/^Nothing (to capture|in the picture) for /.test(e.message)) {
        again = `something in it had no size when it was measured (${e.message})`;
      } else if (/not attached to the DOM/.test(e.message)) {
        again = `the page redrew what the scene was using (${e.message.split('\n')[0]})`;
      }
    }
    if (again && !retried) {
      console.error(`Scene ${id}: ${again}; trying once more from a fresh page.`);
      await page?.context().close().catch(() => {});
      page = null;
      const shot = await captureScene(id, scene, open, shoot, { flaky, retried: true });
      flaky.push(`${id}: ${again}`);
      return shot;
    }
    throw Error(`Scene ${id}: ${e.message}${navigated && !e.message.startsWith('the page navigated') ? ` (the page navigated to ${navigated} while the scene ran)` : ''}`, { cause: e });
  } finally {
    await page?.context().close();
  }
}

/** Captures each scene in turn, then names those that needed a second try, even when a later one fails. */
export async function captureScenes(ids, scenes, open, shoot) {
  const images = [], flaky = [];
  try {
    for (const id of ids) images.push(await captureScene(id, scenes[id], open, shoot, { flaky }));
  } finally {
    if (flaky.length) console.error(`Passed only on the second try, so still worth fixing (${flaky.length}):\n${flaky.map((f) => `  ${f}`).join('\n')}`);
    // On the CI run's page too, since the job is green. Escaped as GitHub asks, so the text stays one command.
    if (process.env.GITHUB_ACTIONS) for (const f of flaky) console.log(`::warning title=Release scene passed only on its second try::${f.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
  }
  return images;
}

/** The scenes `--scenes` names, each once and in the order given; throws for an id with no scene. */
export function chosenScenes(list, scenes) {
  const ids = [...new Set(list.split(',').map((id) => id.trim()).filter(Boolean))];
  const unknown = ids.filter((id) => !Object.hasOwn(scenes, id));
  if (!ids.length || unknown.length) throw Error(`No scene in scripts/screenshots/release-scenes.mjs for: ${unknown.join(', ') || '(none named)'}`);
  return ids;
}

/** Makes the folder if needed and removes its .png files. */
async function clearPictures(dir) {
  await mkdir(dir, { recursive: true });
  for (const f of await readdir(dir)) if (f.endsWith('.png')) await rm(join(dir, f));
}

/**
 * Replaces the pictures in `out` with the ones `take(dir)` saves in a temporary folder, once every scene has passed.
 * Vite watches the bundled folder, and reloads the page the next scene is using when a picture changes there.
 */
export async function replacePictures(out, take) {
  const taken = await mkdtemp(join(tmpdir(), 'release-pictures-'));
  try {
    const images = await take(taken);
    await clearPictures(out);
    for (const { file } of images) await copyFile(join(taken, file), join(out, file));
    return images;
  } finally {
    await rm(taken, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { version: { type: 'string' }, notes: { type: 'string' }, out: { type: 'string' }, all: { type: 'boolean' }, scenes: { type: 'string' } } });
  if (values.all && (!values.out || resolve(values.out) === bundled || values.version || values.notes)) {
    throw Error('Pass only --out DIR with --all, and not the bundled release folder: those captures are a check, not a release');
  }
  if (values.scenes !== undefined && (!values.out || resolve(values.out) === bundled || values.version || values.notes || values.all)) {
    throw Error('Pass only --out DIR with --scenes, and not the bundled release folder: those captures are a check, not a release');
  }
  const chosen = values.scenes === undefined ? undefined : chosenScenes(values.scenes, SCENES);
  const check = values.all || chosen;
  const version = check ? 'all' : values.version?.replace(/^v/, '');
  if (!version) throw Error('Pass --version X.Y.Z: the release these captures are for');
  const notesFile = resolve(values.notes ?? join(root, `docs/releases/v${version}.md`));
  const { ids, missing } = chosen ? { ids: chosen, missing: [] } : values.all ? { ids: Object.keys(SCENES), missing: [] } : featureDemos(await readFile(notesFile, 'utf8'));
  if (missing.length) throw Error(`Give each feature bullet a <!-- demo:ID --> first:\n${missing.join('\n')}`);
  const unscripted = ids.filter((id) => !Object.hasOwn(SCENES, id));
  if (unscripted.length) throw Error(`Add a scene to scripts/screenshots/release-scenes.mjs for: ${unscripted.join(', ')}`);
  const unexplained = ids.filter((id) => (SCENES[id].steps?.length ?? 0) < 2);
  if (unexplained.length) throw Error(`Write two or more steps in scripts/screenshots/release-scenes.mjs for: ${unexplained.join(', ')}`);
  const out = resolve(values.out ?? bundled);
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
  if (out === bundled && git('status', '--porcelain')) throw Error('Commit source changes before taking bundled release captures');
  const url = new URL(process.env.YOKE_MOCK_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Set YOKE_MOCK_URL to the local dev/mock.html');
  const csp = JSON.parse(await readFile(join(root, 'src-tauri/tauri.conf.json'), 'utf8')).app.security.csp;

  const hosts = sampleHosts(await readFile(join(root, 'dev/mock.ts'), 'utf8')), internalShown = [];
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
  let images;
  try {
    // Each scene starts from a new context, so what one scene turns on (the mock keeps its state in
    // localStorage) never shows in the next.
    const fresh = (query = '') => openMock(browser, url, csp, query);
    const shootInto = (dir) => async (page, id, selector, pad, steps) => {
      await hideIds(page);
      // Measured first, right after the waits, so there's less time for a redraw to drop a mark.
      const { clip, steps: measuredSteps } = await framed(page, id, selector, pad, steps);
      const internal = internalWords((await drawnText(page, clip)).join('\n'), hosts);
      if (internal.length) {
        const why = `the picture shows ${internal.join(', ')}: a release picture has no task ids, computer names or internal tool names. Give the scene other sample data, or frame less of the window`;
        if (!check) throw Error(why);
        internalShown.push(`${id}: ${internal.join(', ')}`);
      }
      const file = `${id}.png`;
      await page.screenshot({ path: join(dir, file), clip });
      return { id, file, alt: SCENES[id].alt, steps: measuredSteps };
    };
    const take = (dir) => captureScenes(ids, SCENES, fresh, shootInto(dir));
    // Only this release's images stay bundled. Any other folder is written as the scenes run, so a failed run leaves the ones that passed.
    if (out === bundled) images = await replacePictures(out, take);
    else {
      await clearPictures(out);
      images = await take(out);
    }
  } finally {
    await browser.close();
  }
  await writeFile(join(out, 'captures.json'), JSON.stringify({ version, source: git('rev-parse', 'HEAD'), images }, null, 2) + '\n');
  if (internalShown.length) console.log(`A release can't take these pictures as they are (${internalShown.length}):\n${internalShown.map((l) => `  ${l}`).join('\n')}`);
  console.log(`Captured ${images.length} ${check ? 'scenes' : `features for v${version}`} in ${out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
