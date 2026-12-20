import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const browser=await chromium.launch({headless:true,...(process.env.CHROME?{executablePath:process.env.CHROME}:{})});
try {
 const page=await browser.newPage({viewport:{width:1440,height:960}});
 await page.goto(process.env.YOKE_MOCK_URL+'?silent=1&update=none');
 await page.locator('[aria-label="Draw on a canvas"]').waitFor();
 const composerPaths=await page.locator('[aria-label="Draw on a canvas"] path').evaluateAll(ps=>ps.map(p=>p.getAttribute('d')));
 await page.screenshot({path:process.argv[2]+'-composer.png'});
 await page.evaluate(async()=> (await import('/src/app.ts')).setView('board'));
 await page.locator('.card .t').first().click();
 await page.locator('.drawer-head button[aria-label="Canvas"]').waitFor();
 await page.screenshot({path:process.argv[2]+'-task.png'});
 const buttonPaths=await page.locator('.drawer-head button[aria-label="Canvas"] path').evaluateAll(ps=>ps.map(p=>p.getAttribute('d')));
 assert.deepEqual(buttonPaths,composerPaths); assert.equal(buttonPaths.length,4);
 console.log('Composer and task button use the same four-path canvas glyph');
}finally{await browser.close();}
