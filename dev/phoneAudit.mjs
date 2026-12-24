// Phone-width audit: node dev/phoneAudit.mjs OUT_DIR PAGES.json
// For the dev mock: python3 scripts/check-ui.py -- node dev/phoneAudit.mjs OUT_DIR PAGES.json
// PAGES.json is a list of pages: {"name", "url"} plus, all optional, "engines" (["chromium", "webkit"];
// default chromium), "wait" (a selector to wait for), "settle" (ms, default 2500), "mockReady"
// (wait for the mock), "view" (the mock's setView), "clicks" (selectors clicked in order). "$MOCK" in
// a url is replaced by YOKE_MOCK_URL, e.g. "$MOCK?mode=guest&signedin=1&update=none".
// For each page at 390x844 and 360x800 it saves a full-page and a first-screen screenshot, and writes
// results.json with what breaks on a phone: sideways overflow, text under 12px, tap targets under
// 44px (links inside running text excepted), taps that a neighbour takes, inputs under 16px (iOS
// Safari zooms on those) and controls placed off screen.
// A tap target under 44px is measured by the control's own box (getBoundingClientRect), so a larger hit area from
// ::after or a label around the control stays on the list. What takes it off: padding (a negative margin
// keeps the layout as it was), or min-width and min-height, which do nothing on an inline link.
// A native checkbox ignores padding. min-width and min-height grow its box, but its tick grows to fill
// it in Chromium and sits off centre in WebKit: to keep a small, centred tick, redraw it with
// appearance: none, and check it in forced colors.
// A box of 44px can still lose taps: a neighbour drawn over its edge takes them, which a negative margin
// makes easy. So each control that is 44px to the nearest pixel is hit tested at its centre and 21px out
// on each side, and listed as covered when something else is there. Not tested: the rest of a bigger
// control, a point beside the lines of a link that wraps (so not the link at all when every point is), and
// anything below the first screen. Not listed: what a dialog, or a bar that stays put on scroll, lies over.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const [out, list] = process.argv.slice(2);
if (!out || !list) throw Error('usage: node dev/phoneAudit.mjs OUT_DIR PAGES.json');
await mkdir(out, { recursive: true });
const pages = JSON.parse(await readFile(list, 'utf8'));
const viewports = [{ width: 390, height: 844 }, { width: 360, height: 800 }];
const engines = { chromium, webkit };

const measure = () => {
  const vw = window.innerWidth;
  const visible = (el) => {
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const name = (el) => {
    let n = el.tagName.toLowerCase();
    if (el.id) n += '#' + el.id;
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    if (cls.length) n += '.' + cls.join('.');
    const label = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return label ? `${n} "${label}"` : n;
  };
  // Inside a box that scrolls or clips sideways, wider content is intended.
  const clipped = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ox = getComputedStyle(p).overflowX;
      if (ox !== 'visible') return p.getBoundingClientRect().right <= vw + 1;
    }
    return false;
  };
  const all = [...document.querySelectorAll('body *')].filter(visible);
  const wide = all.filter((el) => el.getBoundingClientRect().right > vw + 1 && !clipped(el));
  const wideSet = new Set(wide);
  const overflow = wide.filter((el) => !wideSet.has(el.parentElement)).map((el) => {
    const r = el.getBoundingClientRect();
    return `${name(el)} right=${Math.round(r.right)} w=${Math.round(r.width)}`;
  });
  const textEls = all.filter((el) => [...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim()));
  const tiny = textEls.filter((el) => parseFloat(getComputedStyle(el).fontSize) < 12)
    .map((el) => `${name(el)} ${getComputedStyle(el).fontSize}`);
  const inlineLink = (el) => el.tagName === 'A' && getComputedStyle(el).display === 'inline' && el.parentElement && /^(P|LI|SPAN|TD|SMALL|EM|STRONG)$/.test(el.parentElement.tagName);
  const controls = all.filter((el) => el.matches('a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=tab], [role=checkbox], summary'));
  const smallTaps = controls.filter((el) => !inlineLink(el)).filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width < 44 || r.height < 44;
  }).map((el) => {
    const r = el.getBoundingClientRect();
    return `${name(el)} ${Math.round(r.width)}x${Math.round(r.height)}`;
  });
  // Whether a tap at x, y can be judged: not where a box around the control cuts it off.
  const inView = (el, x, y) => {
    for (let c = el; c.parentElement && getComputedStyle(c).position !== 'fixed'; c = c.parentElement) {
      const r = c.parentElement.getBoundingClientRect(), s = getComputedStyle(c.parentElement);
      if (c.parentElement !== document.body && s.overflow !== 'visible' && (x < r.left || x >= r.right || y < r.top || y >= r.bottom)) return false;
    }
    return true;
  };
  const taker = (el, x, y) => {
    // A link that wraps has a box per line: the space beside a short line was never its to tap.
    const own = [...el.getClientRects()].some((r) => x >= r.left && x < r.right && y >= r.top && y < r.bottom);
    const hit = own && inView(el, x, y) ? document.elementFromPoint(x, y) : null;
    if (!hit || el.contains(hit) || [...(el.labels ?? [])].some((l) => l.contains(hit))) return null;
    for (let p = hit; p && !p.contains(el); p = p.parentElement) if (p.matches('dialog, [role=dialog], [aria-modal=true]') || /fixed|sticky/.test(getComputedStyle(p).position)) return null;
    return hit;
  };
  const coveredTaps = controls.filter((el) => !inlineLink(el) && !el.matches(':disabled, [aria-disabled=true], [inert], [inert] *') && el.checkVisibility({ opacityProperty: true }) && getComputedStyle(el).pointerEvents !== 'none').flatMap((el) => {
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (Math.round(r.width) < 44 || Math.round(r.height) < 44) return [];
    const taken = Object.entries({ centre: [0, 0], top: [0, -21], right: [21, 0], bottom: [0, 21], left: [-21, 0] })
      .map(([side, [dx, dy]]) => [side, taker(el, x + dx, y + dy)]).filter(([, hit]) => hit);
    return taken.length ? [`${name(el)}: ${taken.map(([side, hit]) => `${side} taken by ${name(hit)}`).join(', ')}`] : [];
  });
  const zoomInputs = all.filter((el) => el.matches('input:is(:not([type]), [type=text], [type=email], [type=search], [type=url], [type=tel], [type=password], [type=number]), select, textarea, [contenteditable=""], [contenteditable=true]'))
    .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
    .map((el) => `${name(el)} ${getComputedStyle(el).fontSize}`);
  const offscreen = controls.filter((el) => {
    const r = el.getBoundingClientRect();
    // Skip links and 1px visually-hidden controls are off screen on purpose.
    const hiddenOnPurpose = (r.width <= 1 && r.height <= 1) || el.getAttribute('aria-hidden') === 'true' || (el.matches('a[href^="#"]') && /^skip\b/i.test(el.textContent.trim())) || !!el.closest('[aria-hidden=true]');
    return (r.left >= vw || r.right <= 0) && !clipped(el) && !hiddenOnPurpose;
  }).map(name);
  const meta = document.querySelector('meta[name=viewport]')?.content ?? null;
  return {
    viewportMeta: meta,
    scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight,
    innerWidth: vw,
    overflow: overflow.slice(0, 12), overflowCount: overflow.length,
    tinyText: tiny.slice(0, 12), tinyTextCount: tiny.length,
    smallTaps: smallTaps.slice(0, 20), smallTapCount: smallTaps.length, controlCount: controls.length,
    coveredTaps: coveredTaps.slice(0, 20), coveredTapCount: coveredTaps.length,
    zoomInputs: zoomInputs.slice(0, 12), zoomInputCount: zoomInputs.length, offscreen: offscreen.slice(0, 12),
  };
};

const slug = (name) => String(name).replace(/[^\w.-]+/g, '_');
const seen = new Set();
for (const p of pages) {
  for (const e of p.engines ?? ['chromium']) if (!engines[e]) throw Error(`${p.name}: unknown engine ${e} (chromium or webkit)`);
  if (seen.has(slug(p.name))) throw Error(`two pages are named ${p.name}`);
  seen.add(slug(p.name));
  if (p.url.includes('$MOCK') && !process.env.YOKE_MOCK_URL) throw Error(`${p.name} uses $MOCK: run this through scripts/check-ui.py`);
}

const resolved = (p) => p.url.replace('$MOCK', () => process.env.YOKE_MOCK_URL ?? '');
const results = [];
const audit = async (browser, engineName, p, viewport) => {
  const errors = [];
  const result = { tag: `${slug(p.name)}-${engineName}-${viewport.width}`, url: resolved(p), status: null };
  results.push(result);
  const tag = result.tag;
  let ctx;
  try {
    // isMobile makes the page honour <meta name=viewport>, as a phone does; without one it lays out at 980px.
    ctx = await browser.newContext({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message.slice(0, 200)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
    page.on('requestfailed', (r) => errors.push('requestfailed: ' + r.url().slice(0, 120) + ' ' + (r.failure()?.errorText ?? '')));
    const url = result.url;
    const resp = await page.goto(url, { waitUntil: 'load', timeout: 30000 });
    result.status = resp?.status() ?? null;
    if (p.wait) await page.locator(p.wait).first().waitFor({ state: 'visible', timeout: 15000 }).catch((e) => errors.push('wait: ' + e.message.split('\n')[0]));
    await page.waitForTimeout(p.settle ?? 2500);
    if (p.mockReady) await page.locator('html[data-mock-ready]').waitFor({ state: 'attached', timeout: 20000 });
    if (p.view) await page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), p.view).catch((e) => errors.push('setView: ' + e.message.split('\n')[0]));
    for (const c of p.clicks ?? []) {
      await page.locator(c).first().click({ timeout: 10000 }).catch((e) => errors.push('click ' + c + ': ' + e.message.split('\n')[0]));
      await page.waitForTimeout(800);
    }
    // A view draws after the switch to it: measure until the count of controls has held for a second.
    let held = 0;
    for (let n = 0; n < 40 && held < 4; n++) {
      if (n) await page.waitForTimeout(250);
      const before = result.controlCount;
      Object.assign(result, await page.evaluate(measure));
      held = result.controlCount === before ? held + 1 : 0;
    }
    if (held < 4) result.failed = 'the page was still adding or removing controls after 10 s';
    // A page too tall for one capture (Chromium's limit) gets its first 8000px.
    await page.screenshot({ path: `${out}/${tag}.png`, fullPage: true })
      .catch(() => page.screenshot({ path: `${out}/${tag}.png`, clip: { x: 0, y: 0, width: viewport.width, height: Math.min(result.scrollHeight, 8000) } }))
      .catch((e) => errors.push('screenshot: ' + e.message.split('\n')[0]));
    await page.screenshot({ path: `${out}/${tag}-fold.png` }).catch((e) => errors.push('screenshot: ' + e.message.split('\n')[0]));
  } catch (e) {
    result.failed = e.message.split('\n')[0];
  } finally {
    result.errors = errors.slice(0, 10);
    await ctx?.close().catch(() => {});
  }
};

try {
  for (const engineName of Object.keys(engines)) {
    const todo = pages.filter((p) => (p.engines ?? ['chromium']).includes(engineName));
    if (!todo.length) continue;
    let browser;
    try {
      browser = await engines[engineName].launch({ headless: true });
    } catch (e) {
      for (const p of todo) for (const viewport of viewports) results.push({ tag: `${slug(p.name)}-${engineName}-${viewport.width}`, url: resolved(p), failed: `${engineName} did not start: ${e.message.split('\n')[0]}` });
      continue;
    }
    try {
      for (const p of todo) for (const viewport of viewports) {
        // A browser that crashed fails every page after it; start it again for the next one.
        if (!browser.isConnected()) {
          try {
            browser = await engines[engineName].launch({ headless: true });
          } catch (e) {
            results.push({ tag: `${slug(p.name)}-${engineName}-${viewport.width}`, url: resolved(p), failed: `${engineName} did not restart: ${e.message.split('\n')[0]}` });
            continue;
          }
        }
        await audit(browser, engineName, p, viewport);
      }
    } finally {
      await browser.close().catch(() => {});
    }
  }
} finally {
  await writeFile(`${out}/results.json`, JSON.stringify(results, null, 2));
}
for (const r of results) {
  if (r.failed) { console.log(`${r.tag}: FAILED ${r.failed}`); continue; }
  console.log(`${r.tag}: status=${r.status} scroll=${r.scrollWidth}/${r.innerWidth} overflow=${r.overflowCount} tiny=${r.tinyTextCount} taps<44=${r.smallTapCount}/${r.controlCount} covered=${r.coveredTapCount} zoomInputs=${r.zoomInputCount} errors=${r.errors?.length}`);
}
// A page that didn't load is a failed audit, not a clean one.
if (results.some((r) => r.failed || (typeof r.status === 'number' && !(r.status >= 200 && r.status < 400)))) process.exitCode = 1;
