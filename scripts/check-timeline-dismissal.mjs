import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
if (!process.env.YOKE_MOCK_URL || !process.argv[2]) throw Error('Set YOKE_MOCK_URL and pass a screenshot prefix');
for (const [name, engine] of [['chromium',chromium],['webkit',webkit]]) {
  const browser = await engine.launch({headless:true,...(name==='chromium' && process.env.CHROME ? {executablePath:process.env.CHROME} : {})});
  try {
    const page = await browser.newPage({viewport:{width:1440,height:960}});
    await page.goto(process.env.YOKE_MOCK_URL+'?hooli=1&silent=1&update=none');
    await page.locator('.rail-line i').first().waitFor();
    const rail = page.locator('.rail');
    const box = await rail.boundingBox();
    const card = page.locator('.rail-card');
    for (const event of ['scroll','blur','Escape','click-away','pointerleave']) {
      await page.mouse.move(box.x+box.width/2,box.y+30);
      await page.mouse.move(box.x+box.width/2,box.y+60);
      await card.waitFor({state:'visible'});
      if (event==='scroll') {
        await page.screenshot({path:process.argv[2]+'-'+name+'-before.png'});
        await page.locator('.thread').evaluate(e=>e.dispatchEvent(new Event('scroll')));
      }
      if(event==='blur') await page.evaluate(()=>window.dispatchEvent(new Event('blur')));
      if(event==='Escape') await page.keyboard.press('Escape');
      if(event==='click-away') await page.locator('.thread').click({position:{x:10,y:10}});
      if(event==='pointerleave') await page.mouse.move(300,400);
      assert(await card.isHidden(), `${name}: ${event} must dismiss preview`);
    }
    await page.screenshot({path:process.argv[2]+'-'+name+'-after.png'});
    console.log(name+': scroll, blur, Escape, click-away and pointer leave passed');
  } finally { await browser.close(); }
}
