import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
if (!process.env.YOKE_MOCK_URL || !process.argv[2]) throw Error('Set YOKE_MOCK_URL and pass a screenshot prefix');
const browser = await chromium.launch({headless:true,...(process.env.CHROME ? {executablePath:process.env.CHROME} : {})});
const results = [];
try {
  const page = await browser.newPage({viewport:{width:1440,height:960}});
  await page.goto(process.env.YOKE_MOCK_URL + '?epics=1&signedin=1&silent=1&update=none');
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.card .t').first().click();
  await page.locator('.drawer dl').waitFor();
  results.push(['task',await page.locator('.drawer').evaluate(e=>e.getBoundingClientRect().width)]);
  await page.screenshot({path:process.argv[2]+'-task.png'});
  await page.locator('.drawer .close').click();
  await page.locator('.epic').first().click();
  await page.locator('.drawer dl').waitFor();
  results.push(['epic',await page.locator('.drawer').evaluate(e=>e.getBoundingClientRect().width)]);
  await page.screenshot({path:process.argv[2]+'-epic.png'});
  await page.evaluate(async () => (await import('/src/app.ts')).setView('memory'));
  await page.locator('.mem-plex-leaf').first().waitFor();
  await page.locator('.mem-plex-leaf').first().click();
  await page.locator('.mem-detail-text').waitFor();
  results.push(['memory',await page.locator('.mem-map-detail').evaluate(e=>e.getBoundingClientRect().width)]);
  await page.screenshot({path:process.argv[2]+'-memory.png'});
  console.log(JSON.stringify(results));
  assert(results.every(([,width])=>Math.abs(width-720)<2), 'Desktop details should occupy half the window');
  await page.setViewportSize({width:700,height:900});
  assert(await page.locator('.mem-map-detail').evaluate(e=>e.getBoundingClientRect().right<=innerWidth), 'Stacked mobile detail must fit');
} finally { await browser.close(); }
