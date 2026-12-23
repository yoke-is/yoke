// python3 scripts/check-ui.py --base origin/main -- node dev/pillIcons.check.mjs [OUT_DIR]
// Every reference pill in a chat message (task, epic, message, memory, pull request, agent, person,
// group) and in Memory: the icon's ink sits centred on the label's lowercase letters, and the gap
// between them is the same across kinds. Prints each pill's numbers and asserts on every run, the
// before run of --base included, so main's own result is read, not skipped.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });

// In the page: for each pill, the icon's drawn ink and the label's x-height band, in CSS pixels.
function measure([root, selector]) {
  const inkOfIcon = (el) => {
    const r = el.getBoundingClientRect();
    if (el.tagName.toLowerCase() !== 'svg') return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    const box = el.getBBox();
    const vb = el.viewBox.baseVal;
    const scale = r.width / (vb && vb.width ? vb.width : r.width);
    const stroke = getComputedStyle(el).stroke !== 'none' && el.getAttribute('fill') === 'none' ? Number(el.getAttribute('stroke-width') ?? 2) / 2 : 0;
    const x0 = vb && vb.width ? vb.x : 0, y0 = vb && vb.width ? vb.y : 0;
    return {
      top: r.top + (box.y - stroke - y0) * scale, bottom: r.top + (box.y + box.height + stroke - y0) * scale,
      left: r.left + (box.x - stroke - x0) * scale, right: r.left + (box.x + box.width + stroke - x0) * scale,
    };
  };
  const ctx = document.createElement('canvas').getContext('2d');
  return [...(root ?? document).querySelectorAll(selector)].map((pill) => {
    const icon = pill.querySelector('svg, i.dot, img, .avatar, .initials');
    const walker = document.createTreeWalker(pill, NodeFilter.SHOW_TEXT);
    let node;
    // The label is the first text after the icon that is drawn: an agent pill keeps its @ at no size.
    while ((node = walker.nextNode()) && (!node.data.trim() || parseFloat(getComputedStyle(node.parentElement).fontSize) === 0 || (icon && icon.contains(node)) || (icon && icon.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING)));
    if (!icon || !node) return null;
    const style = getComputedStyle(node.parentElement);
    ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getClientRects()[0];
    const m = ctx.measureText(node.data.trim());
    const x = ctx.measureText('x');
    const baseline = rect.top + m.fontBoundingBoxAscent;
    const lead = node.data.length - node.data.trimStart().length;
    const textLeft = rect.left + (lead ? ctx.measureText(node.data.slice(0, lead)).width : 0) - m.actualBoundingBoxLeft;
    const ink = inkOfIcon(icon);
    return {
      kind: pill.className.replace(/\s+/g, '.'),
      label: node.data.trim(),
      // Positive: the icon sits higher than the middle of the lowercase letters.
      offset: +((baseline - x.actualBoundingBoxAscent / 2) - (ink.top + ink.bottom) / 2).toFixed(2),
      gap: +(textLeft - ink.right).toFixed(2),
      // Positive: the icon sits higher than the middle of the pill's own box.
      box: +(((pill.getBoundingClientRect().top + pill.getBoundingClientRect().bottom) / 2) - (ink.top + ink.bottom) / 2).toFixed(2),
      inkTop: +(ink.top - pill.getBoundingClientRect().top).toFixed(2),
      inkBottom: +(pill.getBoundingClientRect().bottom - ink.bottom).toFixed(2),
      icon: +(ink.bottom - ink.top).toFixed(2),
      xHeight: +x.actualBoundingBoxAscent.toFixed(2),
    };
  }).filter(Boolean);
}

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&calm&silent&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const text = page.locator('.vc-box .vc-text');
  await text.waitFor();
  await page.waitForTimeout(1500);
  await text.click();
  await text.fill('See epic-7k2 and task-7k2.6, msg-01M9MAJBPEPKKS6V7RJBGMYF47, mem:deploy-notes and yoke-is/yoke#12 with @AD, @Mark and @all.');
  await page.keyboard.press('Enter');
  const bubble = page.locator('.msg .bubble').last();
  await bubble.locator('.mem-pill').waitFor();
  await page.waitForTimeout(1500);
  await bubble.scrollIntoViewIfNeeded();
  await bubble.screenshot({ path: `${out}/pills-chat-${tag}.png` });
  for (const kind of ['msg-pill', 'mem-pill']) await bubble.locator(`.${kind}`).screenshot({ path: `${out}/pill-${kind}-${tag}.png` });
  const chat = await page.evaluate(measure, [await bubble.elementHandle(), '.chip, .mention, .person-mention, .chat-agent-pill']);
  console.log(JSON.stringify({ tag, surface: 'chat', pills: chat }, null, 1));
  const kinds = chat.map((p) => p.kind).join(' ');
  for (const k of ['msg-pill', 'mem-pill', 'pr-pill', 'task-id-pill']) assert.ok(kinds.includes(k), `chat shows a ${k}`);
  await page.evaluate(async () => (await import('/src/app.ts')).setView('memory'));
  const memory = page.locator('main.memory');
  await memory.waitFor();
  await page.waitForTimeout(2000);
  await memory.screenshot({ path: `${out}/pills-memory-${tag}.png` });
  const kept = await page.evaluate(measure, [null, 'main.memory :is(.mem-pill, .msg-pill, .bead-pill)']);
  console.log(JSON.stringify({ tag, surface: 'memory', pills: kept }, null, 1));
  assert.ok(kept.some((p) => p.kind.includes('mem-pill')), 'Memory shows memory pills');
  for (const p of [...chat, ...kept]) {
    // Centred in the pill's box, and on the label's lowercase letters within a pixel and a half
    // (a sans label's taller x-height leaves the PR icon about that far up).
    assert.ok(Math.abs(p.box) <= 0.75, `${p.label}: icon off the pill's middle by ${p.box}px`);
    assert.ok(Math.abs(p.offset) <= 1.5, `${p.label}: icon off the letters' middle by ${p.offset}px`);
  }
  const all = [...chat, ...kept];
  const gaps = all.map((p) => p.gap);
  const list = all.map((p) => `${p.label} ${p.gap}`).join(', ');
  assert.ok(Math.min(...gaps) >= 4.5 && Math.max(...gaps) - Math.min(...gaps) <= 1.5, `icon-to-label gaps uneven: ${list}`);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
