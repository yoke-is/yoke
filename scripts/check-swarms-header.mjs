import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const browser=await chromium.launch({headless:true,...(process.env.CHROME?{executablePath:process.env.CHROME}:{})});
try{
 const page=await browser.newPage({viewport:{width:1440,height:960}});
 await page.goto(process.env.YOKE_MOCK_URL+'?silent=1&update=none');
 await page.evaluate(async()=>{const app=await import('/src/app.ts');app.setView('board');app.setMode({kind:'kitchens'});});
 await page.locator('.swarms').waitFor();
 await page.screenshot({path:process.argv[2]});
 const crumb=page.getByRole('navigation',{name:'Breadcrumb'});
 assert.equal(await crumb.textContent(),'Yoke › Swarms');
 assert.equal(await page.getByRole('button',{name:'Done',exact:true}).count(),0);
 await crumb.getByRole('button',{name:'Yoke',exact:true}).click();
 await page.locator('main.board').waitFor();
 console.log('Yoke › Swarms breadcrumb returns to Board; no Done button');
}finally{await browser.close();}
