import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/allocationHosts.check.mjs
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.SPLIT_SHOTS ?? mkdtempSync(join(tmpdir(), 'allocation-hosts-'));
console.log({ screenshots: out });
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [760, 1000, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => {
      localStorage.setItem('yoke.allocation', JSON.stringify({ shares: {}, agents: 92, macs: 3, hosts: { local: 72, 'studio.local': 12, 'offline.local': 8 } }));
      (await import('/src/components/allocation.ts')).openAllocation();
    });
    await page.waitForFunction(() => document.querySelector('.alloc-capacity')?.textContent === 'Your Macs can run ~56 agents at once');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('yoke.allocation')));
    assert.equal(saved.hosts.local, 36);
    assert.equal(saved.hosts['offline.local'], 8);
    await page.screenshot({ path: `${out}/split-${width}.png` });
    console.log({ width, agents: saved.agents, hosts: saved.hosts });
    await page.close();
  }
} finally { await browser.close(); }
