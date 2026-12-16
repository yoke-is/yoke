// Run: python3 scripts/check-ui.py -- node dev/hands.check.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const out = process.env.HANDS_SHOTS ?? mkdtempSync(join(tmpdir(), 'hands-'));
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [760, 1000, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&hands=1&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    const list = page.getByRole('dialog', { name: 'Your Hands list', exact: true });
    await list.waitFor();
    assert.equal(await list.locator('.hands-list > li').count(), 2);
    await page.screenshot({ path: join(out, `hands-${width}.png`) });
    await list.getByRole('button', { name: 'Mark handled', exact: true }).first().click();
    await list.getByRole('button', { name: 'Undo', exact: true }).waitFor();
    await page.reload();
    await page.locator('html[data-mock-ready]').waitFor();
    await page.getByRole('button', { name: 'Hands 1', exact: true }).waitFor();
    assert.equal(await page.getByRole('dialog', { name: 'Your Hands list', exact: true }).count(), 0, 'The daily list must not reopen after a same-day reload');
    await page.getByRole('button', { name: 'Hands 1', exact: true }).click();
    await page.getByRole('dialog', { name: 'Your Hands list', exact: true }).getByRole('button', { name: 'Undo', exact: true }).click();
    await page.getByRole('button', { name: 'Hands 2', exact: true }).waitFor();
    console.log({ width, checklist: 'visible', persisted: true, dailyReopen: false, undo: true });
    await page.close();
  }
} finally { await browser.close(); }
