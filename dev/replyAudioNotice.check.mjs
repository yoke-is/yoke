// VOICE_SHOTS=/private/tmp/voice-shots python3 scripts/check-ui.py -- node dev/replyAudioNotice.check.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
const out=process.env.VOICE_SHOTS;
assert(out); mkdirSync(out,{recursive:true});
const browser=await chromium.launch({headless:true});
try {
 for(const width of [760,1000,1440]) for(const [name,key,value,words] of [['no-credits','yoke-mock-credit-units','0','no credits left'],['ai-off','yoke-mock-ai','off','AI Enabled is off']]) {
  const page=await browser.newPage({viewport:{width,height:800}});
  await page.goto(process.env.YOKE_MOCK_URL+'?hooli=1&signedin=1&silent=1&update=none&voice');
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('[data-mode="speak"]').click();
  await page.locator('.vc-mute').waitFor();
  await page.evaluate(async ({key,value})=>{
   localStorage.setItem(key,value);
   const {AI_STATUS_EVENT}=await import('/src/aiSettings.ts');
   document.dispatchEvent(new CustomEvent(AI_STATUS_EVENT));
  },{key,value});
  const notice=page.locator('.speak-refusal').filter({hasText:words});
  await notice.waitFor(); assert(await notice.isVisible());
  assert.equal(await page.locator('.read-aloud-toggle').count(),0);
  await page.evaluate(async()=> (await import('/src/components/toast.ts')).toast('Copied'));
  const a=await notice.boundingBox(), b=await page.locator('.toast').boundingBox();
  assert(a && b && (a.y>=b.y+b.height || b.y>=a.y+a.height),'Refusal actions stay outside the shared toast slot');
  for(const selector of ['.vc-text','.vc-send','[data-mode="speak"]','.vc-mute']) {
   const c=await page.locator(selector).boundingBox();
   assert(a && c && (a.y>=c.y+c.height || c.y>=a.y+a.height || a.x>=c.x+c.width || c.x>=a.x+a.width),`Refusal must not cover ${selector}`);
  }
  await page.screenshot({path:`${out}/refusal-${name}-${width}.png`});
  await notice.getByRole('button',{name:'Dismiss',exact:true}).click();
  assert.equal(await notice.count(),0);
  console.log('PASS actual Speak visible refusal, no toast overlap, Dismiss:',name,width);
  await page.close();
 }
} finally {await browser.close();}
