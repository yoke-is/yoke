// Run from the repository root through scripts/check-ui.py; fixtures contain no real invite.
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const server = await createServer({configFile:false,optimizeDeps:{noDiscovery:true},server:{middlewareMode:true,hmr:false},appType:'custom'});
let response;
try { response = await (await server.ssrLoadModule('/relay/src/join.ts')).joinResponse(); }
finally { await server.close(); }
const html = await response.text(), headers = Object.fromEntries(response.headers);
const dir = process.env.JOIN_SCREENSHOTS || '/tmp/yoke-join-screenshots';
await mkdir(dir,{recursive:true});
const browser = await chromium.launch({headless:true});
try {
  for (const [source,relay,width,height,role,available] of [
    ['https://relay-staging.yoke.is','https://custom.example',1280,800,'viewer',false],
    ['https://custom.example',null,1280,800,'viewer',false],
    ['https://relay-staging.yoke.is',null,1280,800,'collaborator',true],
    ['https://relay-staging.yoke.is',null,390,844,'viewer',true],
  ]) {
    const page = await browser.newPage({viewport:{width,height}}), errors = [];
    page.on('console',m=>{if(m.type()==='error') errors.push(m.text());});
    await page.route('**/join/**',route=>route.fulfill({status:200,body:html,headers}));
    const room='0123456789abcdef0123456789abcdef', raw=`k=MOCK&i=MOCK&n=Arcanist&r=${role}${relay ? '&relay='+relay : ''}`;
    const fragment = raw + (relay ? '' : '&relay='+source);
    await page.goto(`${source}/join/${room}#${raw}`);
    await page.locator('#invite').waitFor({state:'visible'});
    assert.equal(new URL(page.url()).hash,'');
    assert.equal(await page.locator('#open').isVisible(),available,'browser action visibility');
    assert.equal(await page.locator('#mac').isVisible(),true);
    assert.equal(await page.locator('#mac').getAttribute('href'),`yoke://join/${room}#${fragment}`);
    if(available) {
      assert.equal(await page.locator('#open').getAttribute('href'),`https://app-staging.yoke.is/join/${room}#${fragment}`);
      await page.screenshot({path:`${dir}/browser-join-${width}.png`});
    }
    assert.equal(await page.getByText('Download Yoke for Mac').count(),0);
    assert.deepEqual(errors,[]);
    console.log(`${width}x${height}: ${available ? 'browser primary' : 'Mac-only fallback'}; fragment cleared; CSP clean; mock fixture.`);
    await page.close();
  }
} finally { await browser.close(); }
