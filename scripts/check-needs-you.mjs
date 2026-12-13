import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const browser=await chromium.launch({headless:true,...(process.env.CHROME?{executablePath:process.env.CHROME}:{})});
try {
 const page=await browser.newPage({viewport:{width:1440,height:960}});
 await page.goto(process.env.YOKE_MOCK_URL+'?silent=1&update=none');
 await page.evaluate(async()=> (await import('/src/app.ts')).setView('board'));
 const task=page.locator('[data-bead="yoke-7k2.7"]');
 await task.locator('.t').click();
 await page.locator('.drawer dl').waitFor();
 await page.screenshot({path:process.argv[2]});
 assert.equal(await task.getAttribute('data-status'),'blocked');
 assert.equal(await page.locator('.unblock h3').textContent(),'Needs you');
 console.log('needs-you task is Blocked; detail heading is Needs you');
}finally{await browser.close();}
