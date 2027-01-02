// VOICE_SHOTS=/private/tmp/voice-shots python3 scripts/check-ui.py -- node dev/replyAudioNotice.check.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
const out=process.env.VOICE_SHOTS;
assert(out); mkdirSync(out,{recursive:true});
const controls=['.vc-text','.vc-send','[data-mode="speak"]'];
const browser=await chromium.launch({headless:true});
try {
 for(const width of [760,1000,1440]) for(const [name,key,value,words] of [['no-credits','yoke-mock-credit-units','0','no credits left'],['ai-off','yoke-mock-ai','off','AI Enabled is off']]) {
  const page=await browser.newPage({viewport:{width,height:800}});
  await page.goto(process.env.YOKE_MOCK_URL+'?hooli=1&signedin=1&silent=1&update=none&voice');
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('[data-mode="speak"]').click();
  await page.locator('[data-mode="speak"][aria-pressed="true"]').waitFor();
  await page.evaluate(async ({key,value})=>{
   localStorage.setItem(key,value);
   const {AI_STATUS_EVENT}=await import('/src/aiSettings.ts');
   document.dispatchEvent(new CustomEvent(AI_STATUS_EVENT));
  },{key,value});
  const notice=page.locator('.speak-refusal').filter({hasText:words});
  await notice.waitFor(); assert(await notice.isVisible());
  assert.equal(await page.locator('.read-aloud-toggle').count(),0);
  // The toast removes itself on a timer, so show it and measure everything in one task:
  // however late this step runs, no timer can fire between the two.
  const boxes=await page.evaluate(async selectors=>{
   const {toast}=await import('/src/components/toast.ts');
   toast('Copied');
   return Object.fromEntries(selectors.map(selector=>{
    const el=document.querySelector(selector);
    if(!el) return [selector,{state:'missing'}];
    const r=el.getBoundingClientRect(), style=getComputedStyle(el);
    if(!r.width || !r.height || style.visibility==='hidden' || style.display==='none') return [selector,{state:'hidden'}];
    return [selector,{state:'shown',x:r.x,y:r.y,width:r.width,height:r.height}];
   }));
  },['.speak-refusal','.toast',...controls]);
  for(const [selector,box] of Object.entries(boxes)) assert.equal(box.state,'shown',`${selector} is ${box.state}, so its overlap can't be checked`);
  const a=boxes['.speak-refusal'], b=boxes['.toast'];
  assert(a.y>=b.y+b.height || b.y>=a.y+a.height,'Refusal actions stay outside the shared toast slot');
  for(const selector of controls) {
   const c=boxes[selector];
   assert(a.y>=c.y+c.height || c.y>=a.y+a.height || a.x>=c.x+c.width || c.x>=a.x+a.width,`Refusal must not cover ${selector}`);
  }
  await page.screenshot({path:`${out}/refusal-${name}-${width}.png`});
  await notice.getByRole('button',{name:'Dismiss',exact:true}).click();
  assert.equal(await notice.count(),0);
  console.log('PASS actual Speak visible refusal, no toast overlap, Dismiss:',name,width);
  await page.close();
 }
} finally {await browser.close();}
