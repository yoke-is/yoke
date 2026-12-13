// Real component captures with synthetic data, through the browser mock only.
import { chromium } from 'playwright-core';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

export async function captureReleaseFeatures(page, out) {
  await mkdir(out, {recursive:true});
  const images = [];
  if (!process.env.YOKE_MOCK_URL) throw Error('Set YOKE_MOCK_URL to the local dev/mock.html URL');
  const base = new URL(process.env.YOKE_MOCK_URL);
  if (!['localhost','127.0.0.1','[::1]'].includes(base.hostname)) throw Error('Use the local dev mock');
  async function fresh(query = '') {
    await page.goto(base.href + '?silent=1&update=none&' + query);
    await page.waitForFunction(async () => (await import('/src/app.ts')).state.projects.length > 0);
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      const {chat, noteBeads, replaceThread} = await import('/src/chat.ts');
      const original = window.__TAURI_INTERNALS__.invoke;
      const projects = await original('list_projects');
      app.state.projects = projects;
      const p = projects[0];
      const raw = await original('beads_list', {id:p.id});
      const beads = raw.map(b => ({description:'Review the feature with `npm test`. See yoke-7k2.4.',priority:2,assignee:null,labels:[],parent:null,dependencies:[],...b}));
      const events = Array.from({length:16}, (_, i) => ({type:'sent',id:'capture-'+i,at:Date.now()-(16-i)*60000,text:i===15?'Please check yoke-7k2.4 in epic yoke-7k2.':`Review ${i+1}: keep the reading position while the team posts updates.`,to:p.id,label:'Concierge',author:{role:'host',name:'You'}}));
      window.__TAURI_INTERNALS__.invoke = (cmd,args,...rest) => {
        if (cmd==='beads_list') return Promise.resolve(beads);
        if (cmd==='bead_show') return Promise.resolve({bead:beads.find(b=>b.id===args.bead),comments:[]});
        if (cmd==='chat_history') return Promise.resolve(events);
        if (cmd==='chat_poll') return Promise.resolve({events,errors:[]});
        return original(cmd,args,...rest);
      };
      window.releaseCapture = {p,beads};
      app.state.selected = p.id; app.state.view='chat'; app.state.mode={kind:'view'};
      chat.sendError.clear();noteBeads(p.id,beads);replaceThread(p.id,events);app.render();
    });
    await page.locator('main.chat .thread').waitFor();
  }
  async function shot(id, selector, offset = {x:0,y:0}) {
    const alt = await page.evaluate(async id => (await import('/src/components/releaseCaptures.ts')).RELEASE_FEATURES.find(feature=>feature.id===id)?.alt, id);
    if (!alt) throw Error('Missing feature metadata: '+id);
    const target = page.locator(selector).first();
    await target.waitFor();
    await page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))});
    const box = await target.boundingBox();
    if (!box || box.width<2 || box.height<2) throw Error('Empty feature: '+id);
    const viewport = page.viewportSize();
    const width = id !== 'task-details' && (selector.startsWith('.drawer') || selector === '.yk-pop') ? Math.min(720, box.width+24) : 720;
    const height = Math.round(width*9/16);
    const x = Math.max(0,Math.min(viewport.width-width, box.x+offset.x));
    const y = Math.max(0,Math.min(viewport.height-height, box.y+offset.y));
    const file = id+'.png';
    await page.screenshot({path:join(out,file),clip:{x,y,width,height}});
    images.push({file,alt,width,height,kind:'feature'});
  }
  async function drawer(id) {
    await page.evaluate(async id=>{const a=await import('/src/app.ts');a.setView('board');await (await import('/src/board.ts')).openBead(id)},id);
    await page.locator('.drawer h2, .drawer .title-edit').first().waitFor();
  }
  await fresh();
  await page.locator('.thread .bead-pill').first().waitFor();
  await shot('task-epic-pills','.thread [data-msg="capture-15"]',{x:-24,y:-24});
  await page.locator('.thread .bead-pill .pill-open').first().click();
  await page.locator('.drawer').waitFor();
  await shot('task-details','.drawer',{x:-300,y:0});
  await fresh();
  await page.locator('.thread').evaluate(el=>el.scrollTop=240);
  await page.waitForTimeout(100);
  const before = await page.locator('.thread').evaluate(el=>el.scrollTop);
  await page.evaluate(async()=> (await import('/src/app.ts')).render());
  await page.waitForTimeout(100);
  const after = await page.locator('.thread').evaluate(el=>el.scrollTop);
  if (Math.abs(before-after)>1 || before<1) throw Error('Reading position was not retained');
  await shot('keep-reading-place','.thread');
  await drawer('yoke-7k2');
  await page.locator('.drawer .epic-board').waitFor();
  await shot('epic-mini-board','.drawer .epic-board',{x:-24,y:-80});
  await drawer('yoke-7k2.6');
  await page.getByRole('button',{name:'Start now',exact:true}).waitFor();
  await shot('start-now','.drawer');
  await drawer('yoke-7k2.4');
  await page.locator('.drawer .size-pill').waitFor();
  await shot('task-detail-fields','.drawer dl',{x:-20,y:-10});
  await fresh('hooli=1&memory=reading');
  await page.evaluate(async()=> (await import('/src/app.ts')).setView('memory'));
  await page.locator('.mem-timeline li').first().waitFor();
  await shot('memory-live-updates','.mem-notice');
  await page.getByRole('button',{name:'People',exact:true}).click();
  await shot('memory-timeline','.mem-history-head',{x:0,y:-30});
  await page.evaluate(async()=> (await import('/src/app.ts')).setMode({kind:'settings'}));
  await page.getByRole('button',{name:'Memory',exact:true}).click();
  await page.getByRole('status',{name:'Sparkle API key status'}).waitFor();
  await shot('sparkle-key-saved','#settings-memory',{x:0,y:-20});
  await page.getByRole('button',{name:'Risk levels',exact:true}).click();
  await shot('settings-navigation','.settings-nav',{x:-8,y:-20});
  await fresh();
  await page.evaluate(async()=>{
    const {contextBlock}=await import('/src/drag/selection.ts');
    const {openPopover}=await import('/src/drag/popover.ts');
    const block=contextBlock([{kind:'region',text:'Example token: ' + ['sk', 'proj', 'synthetic', '123456789'].join('-')}],'Chat');
    if (!block.includes('[REDACTED SECRET]')) throw Error('Synthetic token was not screened');
    window.capturePopover=openPopover(window.releaseCapture.p,{left:350,top:100,right:650,bottom:180},block,()=>{});
  });
  await page.locator('.yk-pop > [role="status"]').waitFor();
  await shot('redacted-sharing','.yk-pop',{x:-12,y:-12});
  await page.evaluate(async()=>{await window.capturePopover.close()});
  // Capture the actual enlarged first feature, avoiding a recursive self-picture.
  await fresh();
  const notes=(await readFile(join(root,'docs/releases/v0.1.11.md'),'utf8')).split("## What's new\n")[1];
  await page.evaluate(async notes=>{
    const original=window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke=(cmd,args,...rest)=>cmd==='whats_new'?Promise.resolve({version:'0.1.11',notes}):original(cmd,args,...rest);
  },notes);
  await page.locator('button.version:not(.help-link)').click();
  await page.locator('.whats-new .demo-open').first().click();
  await page.locator('.demo-zoom').waitFor();
  await page.waitForFunction(()=>[...document.querySelectorAll('.demo-zoom img')].every(i=>i.complete&&i.naturalWidth>0));
  await shot('visual-whats-new','.demo-zoom',{x:-40,y:-20});
  return images;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const out=resolve(process.argv[2] || join(root,'src/assets/whats-new/v0.1.11'));
  const source=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  const dirty=Boolean(execFileSync('git',['status','--porcelain'],{cwd:root,encoding:'utf8'}).trim());
  const bundled=join(root,'src/assets/whats-new');
  if ((out===bundled || out.startsWith(bundled+sep)) && dirty) throw Error('Commit source changes before generating bundled release captures');
  if (!process.env.YOKE_MOCK_URL) throw Error('Set YOKE_MOCK_URL to the local dev/mock.html URL');
  const config=JSON.parse(await readFile(join(root,'src-tauri/tauri.conf.json'),'utf8'));
  const browser=await chromium.launch({headless:true});
  try {
    const page=await browser.newPage({viewport:{width:1200,height:900},reducedMotion:'reduce',deviceScaleFactor:1,timezoneId:'UTC'});
    await page.route('**/dev/mock.html*',async route=>{const response=await route.fetch();await route.fulfill({response,headers:{...response.headers(),'content-security-policy':config.app.security.csp}})});
    const images=await captureReleaseFeatures(page,out);
    await writeFile(join(out,'captures.json'),JSON.stringify({source,dirty,mock:true,images},null,2)+'\n');
    console.log('Captured',images.length,'real release features');
  } finally {await browser.close()}
}
