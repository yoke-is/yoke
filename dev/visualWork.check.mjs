// Headless check of visual work (live preview, Stop, sketches, task media) in Chromium and WebKit.
// Run it through dev/previewChecks.sh, which records the Rust preview fixture it needs (docs/visual-work.md).
import {chromium,webkit} from 'playwright-core';
import {readFile,mkdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
assert.ok(process.env.PREVIEW_ORIGIN,'PREVIEW_ORIGIN must name the owned local mock server: run this through dev/previewChecks.sh (docs/visual-work.md)');
assert.ok(process.env.PREVIEW_FIXTURE,'PREVIEW_FIXTURE must name the Rust protocol-response fixture: run this through dev/previewChecks.sh (docs/visual-work.md)');
const wrapper=JSON.parse(await readFile(process.env.PREVIEW_FIXTURE,'utf8'));
const out=process.env.SCREENSHOT_DIR||'/private/tmp/visual-work';await mkdir(out,{recursive:true});
for (const engine of ['chromium','webkit']) {
const browser=await (engine==='chromium'?chromium.launch({headless:true,executablePath:process.env.CHROME_PATH,// The app's WKWebView has no Local Network Access checks; Chrome's would block the local fixture inside a route-served wrapper.
 args:['--disable-features=LocalNetworkAccessChecks']}):webkit.launch({headless:true}));
try{
 const page=await browser.newPage({viewport:{width:1440,height:1100}});page.setDefaultTimeout(15000);const errors=[];
 // The first visit seeds the thread and reloads. WebKit reports a mock poll (with or without ?t=) that a
 // reload cancels as a page error, though the mock catches it. An answer that CORS really refuses gives
 // the same message with an empty stack, so it still counts.
 const cancelledPoll=/^Fetch API cannot load \S+\/dev\/beads\.local\.json(\?t=\d+)? due to access control checks\.\n/;
 page.on('pageerror',error=>{if(!(engine==='webkit'&&cancelledPoll.test(error.stack)))errors.push(error.message);});
 const csp=JSON.parse(await readFile('src-tauri/tauri.conf.json','utf8')).app.security.csp;
 await page.route('**/dev/mock.html*',async route=>{const response=await route.fetch({ maxRetries: 2 });await route.fulfill({response,headers:{...response.headers(),'content-security-policy':csp}});});
 // The fixture uses the built-in board, independently of any developer's optional local dump.
 await page.route('**/dev/beads.local.json*',route=>route.fulfill({status:404,contentType:'application/json',headers:{'access-control-allow-origin':'*'},body:'{}'}));
 // Each wrapper address replays, in order, the responses Rust's protocol gave one token (dev/previewWrapper.check.mjs).
 const requests=new Map();const frameLoads=new Map();
 await page.route('**/dev/visual-preview-wrapper/*',route=>{
  const url=route.request().url();const n=requests.get(url)??0;requests.set(url,n+1);
  if(route.request().resourceType()==='document')frameLoads.set(url,(frameLoads.get(url)??0)+1);
  const recorded=wrapper.responses[Math.min(n,wrapper.responses.length-1)];
  return route.fulfill({status:recorded.status,headers:recorded.headers,body:recorded.body});
 });
 await page.goto(process.env.PREVIEW_ORIGIN+'/dev/mock.html?visual-work=1&update=none');
 // goto returns before the mock answers commands.
 await page.locator('html[data-mock-ready]').waitFor({state:'attached'});
 const card=page.locator('.page-preview').first();
 try{await card.waitFor({timeout:30000});}catch(error){console.log('PAGE ERRORS',errors);console.log((await page.locator('body').innerText()).slice(0,7000));await page.screenshot({path:out+'/debug.png'});throw error;}
 assert.equal(await page.locator('.image-choices .message-image').count(),3);
 assert.equal(await card.locator('iframe').count(),0);
 await page.screenshot({path:out+'/'+engine+'-conversation.png'});
 await card.getByRole('button',{name:'Load live page',exact:true}).click();
 const preview=page.frameLocator('.page-live-layer iframe').frameLocator('iframe');
 await preview.locator('body').waitFor();
 await preview.locator('button').evaluate(el=>new Promise(resolve=>{if(el.onclick)resolve();else window.addEventListener('load',resolve,{once:true});}));
 await preview.getByRole('button',{name:'Try the demo',exact:true}).click();
 const expected='You’re on the demo list';await preview.getByRole('button',{name:expected,exact:true}).waitFor({timeout:4000});
 const wrapperUrl=await page.locator('.page-live-layer iframe').getAttribute('src');
 const wrapperKey=new URL(wrapperUrl,page.url()).href;
 assert.equal(requests.get(wrapperKey),1,'the frame requested its one-use wrapper exactly once; seen: '+JSON.stringify([...requests]));
 assert.equal(await page.evaluate(async url=>(await fetch(url)).status,wrapperUrl),404,'consumed wrappers cannot be requested again');
 const isolated=await preview.locator('body').evaluate(()=>{let blocked=false;try{void parent.document.body;}catch{blocked=true;}return{blocked,ipc:typeof window.__TAURI_INTERNALS__};});
 assert.deepEqual(isolated,{blocked:true,ipc:'undefined'});
 await page.locator('.page-live-layer').getByRole('button',{name:'Expand',exact:true}).click();
 assert.equal(await page.locator('.page-live-layer').getAttribute('aria-modal'),'true');
 await preview.getByRole('button',{name:expected,exact:true}).waitFor({timeout:4000});
 await page.waitForTimeout(5500);
 await preview.getByRole('button',{name:expected,exact:true}).waitFor();
 await page.screenshot({path:out+'/'+engine+'-expanded.png'});
 await page.locator('.page-live-layer').getByRole('button',{name:'Close preview',exact:true}).click();
 await preview.getByRole('button',{name:expected,exact:true}).waitFor();
 assert.equal(frameLoads.get(wrapperKey),1,'expanding and closing moves the live frame without requesting its wrapper again');
 // Positional: the explicit fetch above is this script's only other request for the address.
 assert.equal(requests.get(wrapperKey),2,'only the explicit repeat fetch followed the first load');
 await page.locator('.page-live-layer').getByRole('button',{name:'Reload',exact:true}).click();
 await preview.getByRole('button',{name:'Try the demo',exact:true}).waitFor();
 await page.evaluate(async()=>{const stop=await import('/src/stop.ts');await stop.stopAll('key');});
 assert.equal(await page.locator('.page-live-layer iframe').count(),0);
 await page.getByRole('button',{name:'Resume',exact:true}).click();
 assert.equal(await page.locator('.page-live-layer iframe').count(),0);
 console.log(engine+': preview and Stop passed; drawing');
 await page.getByRole('button',{name:'Draw on a canvas',exact:true}).click();
 const sketch=page.locator('.inline-sketch');await sketch.locator('.excalidraw').waitFor();
 await sketch.getByLabel('Sketch note',{exact:true}).fill('Give the title more room');
 await sketch.locator('label:has([data-testid="toolbar-freedraw"])').click();
 const canvas=sketch.locator('canvas').last();const box=await canvas.boundingBox();assert.ok(box);
 await page.mouse.move(box.x+300,box.y+130);await page.mouse.down();await page.mouse.move(box.x+420,box.y+170,{steps:12});await page.mouse.up();
 await sketch.getByRole('button',{name:'Send to chat',exact:true}).waitFor();
 await page.waitForFunction(()=>Object.keys(localStorage).some(k=>k.startsWith('yoke-mock-sketch-')&&JSON.parse(JSON.parse(localStorage.getItem(k)).scene).elements.some(e=>!e.isDeleted)));
 // Saving a draft asks for its name first, in the title.
 await sketch.getByRole('button',{name:'Save as draft',exact:true}).click();
 assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('aria-label')),'Sketch name');
 await sketch.getByText('Name this sketch to save it as a draft.',{exact:true}).waitFor();
 await sketch.getByLabel('Sketch name',{exact:true}).fill('Roomier title');
 await sketch.getByLabel('Sketch name',{exact:true}).press('Enter');
 await page.waitForFunction(()=>!document.querySelector('.inline-sketch'));
 await page.reload();await page.locator('html[data-mock-ready]').waitFor({state:'attached'});await page.getByRole('button',{name:'Draw on a canvas',exact:true}).click();
 await sketch.getByLabel('Sketch note',{exact:true}).waitFor();
 await page.waitForFunction(()=>document.querySelector('.inline-sketch input[aria-label="Sketch note"]')?.value==='Give the title more room');
 await page.waitForFunction(()=>document.querySelector('.inline-sketch input[aria-label="Sketch name"]')?.value==='Roomier title');
 await sketch.getByLabel('Sketch name',{exact:true}).hover();
 await page.screenshot({path:out+'/'+engine+'-sketch-name-hover.png'});
 await page.waitForTimeout(300);
 await page.screenshot({path:out+'/'+engine+'-sketch.png'});
 // Beside a message being written, the sketch waits for its Send.
 await page.locator('.composer-wrap .vc-text').evaluate(el=>{el.value='re: yoke-7k2.6 Please use this sketch.';el.dispatchEvent(new Event('input'));});
 await sketch.getByRole('button',{name:'Send to chat',exact:true}).click();
 await page.waitForFunction(()=>!document.querySelector('.inline-sketch'));
 assert.ok((await page.locator('.composer-wrap').innerText()).includes('.excalidraw'));
 await page.locator('.composer-wrap .attach-strip').getByRole('button',{name:'Remove Roomier title',exact:true}).waitFor();
 await page.locator('.composer-wrap .vc-send').click();
 const sent=page.locator('.msg.me').filter({hasText:'Please use this sketch.'});
 await sent.waitFor();assert.ok((await sent.innerText()).includes('.excalidraw'));
 // A sent picture shows as a tile in the message's attachment strip.
 await sent.locator('.attach-image img.attach-thumb').waitFor();
 console.log(engine+': draft, matching attachments and normal Send passed; task media');
 await page.locator('.view-toggle button[aria-label^="Build"]').click();
 await page.locator('[data-bead="yoke-7k2.6"] button.t').click();
 const media=page.locator('.task-media');await media.waitFor();
 assert.equal(await media.locator('.message-image').count(),4,'three seeded alternatives plus the sent sketch');assert.equal(await media.locator('.page-preview').count(),1);
 await page.screenshot({path:out+'/'+engine+'-task-media.png'});
 await media.getByRole('button',{name:/^msg-\w{7}\. Show Yoke message /}).first().click();await card.waitFor();
 await page.setViewportSize({width:800,height:900});await page.screenshot({path:out+'/'+engine+'-compact.png'});
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 assert.deepEqual(errors,[]);
 console.log(engine+': PASS media, opaque frame, redraw/expand/reload, Stop/Resume, disk draft, editable attachment, task media/source and compact layout');
}finally{await browser.close();}
}
