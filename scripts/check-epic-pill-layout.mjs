import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
if (!process.env.YOKE_MOCK_URL || !process.argv[2]) throw Error('Set YOKE_MOCK_URL and pass a screenshot path');
const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {})});
try {
  const page = await browser.newPage({viewport:{width:1200,height:900}});
  await page.goto(process.env.YOKE_MOCK_URL + '?epics=1&silent=1&update=none');
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.epic').first().click();
  await page.locator('.drawer .epic-board .bead-pill').first().waitFor();
  // Exercise every badge and a long identifier in the real detail-panel renderer.
  await page.evaluate(async () => {
    const { beadPill } = await import('/src/components/beadPill.ts');
    const column = document.querySelector('.drawer .epic-board .status-col');
    const pill = beadPill('yoke-long-identifier.123', () => {}, {priority:1,size:{code:'XL',meaning:'Extra large'},taskTitle:'Long identifier',mark:{epic:false,color:'#15140f',words:'Backlog'}});
    column.append(pill);
  });
  await page.waitForFunction(() => document.querySelector('.status-col[data-overflow]'));
  await page.screenshot({path:process.argv[2]});
  const metrics = await page.locator('.drawer .epic-board .bead-pill').evaluateAll(pills => pills.map(p => ({wrap:getComputedStyle(p).flexWrap,height:p.getBoundingClientRect().height, tops:[...p.children].map(c => c.getBoundingClientRect().top), column:p.closest('.status-col').getBoundingClientRect().width, width:p.getBoundingClientRect().width,mask:getComputedStyle(p.closest('.status-col')).maskImage})));
  const badgesVisible = await page.locator('.drawer .epic-board .bead-pill').evaluateAll(pills => pills.every(p => [...p.children].every(b => b.getBoundingClientRect().right <= p.closest('.status-col').getBoundingClientRect().right - 12)));
  assert(badgesVisible, 'Leading status, priority and size badges must remain visible');
  console.log(JSON.stringify(metrics));
  assert(metrics.every(p => p.wrap === 'nowrap'), 'Pills must never wrap');
  assert(metrics.every(p => Math.max(...p.tops)-Math.min(...p.tops)<10), 'Badge elements must share one row');
  assert(metrics.some(p => p.width > p.column && p.mask.includes('linear-gradient')), 'Columns must fade overflowing content');
} finally { await browser.close(); }
