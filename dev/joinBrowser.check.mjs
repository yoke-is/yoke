// Run from the repository root through scripts/check-ui.py; fixtures contain no real invite.
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const server = await createServer({configFile:false,optimizeDeps:{noDiscovery:true},server:{middlewareMode:true,hmr:false},appType:'custom'});
const staging = 'https://relay-staging.yoke.is';
const installer = 'https://github.com/yoke-is/yoke/releases/latest/download/Yoke.dmg';
const noHandler = 'yoke-no-app-regression-9492m://join';
const pages = new Map();
try {
  const {joinResponse} = await server.ssrLoadModule('/relay/src/join.ts');
  for (const ready of [undefined, staging]) {
    const response = await joinResponse(ready);
    pages.set(ready, {status:200,body:await response.text(),headers:Object.fromEntries(response.headers)});
  }
}
finally { await server.close(); }
const dir = process.env.JOIN_SCREENSHOTS || '/tmp/yoke-join-screenshots';
await mkdir(dir,{recursive:true});
const browser = await chromium.launch({channel:'chromium',headless:true});
try {
  // On a Mac, a single-use invite (w=, no k=) keeps Yoke for Mac as the main button.
  for (const [ready,source,relay,width,height,role,available,secret='k=MOCK'] of [
    [staging,staging,'https://custom.example',1280,800,'viewer',false],
    [staging,'https://custom.example',null,1280,800,'viewer',false],
    [undefined,staging,null,390,844,'viewer',false],
    [staging,staging,null,1280,800,'collaborator',true,'w=MOCK'],
    [staging,staging,null,390,844,'collaborator',true,'w=MOCK'],
    [staging,staging,null,1280,800,'collaborator',true],
    [staging,staging,null,390,844,'viewer',true],
  ]) {
    const macMain = !available || secret.startsWith('w=');
    const main = macMain ? 'mac' : 'browser';
    const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
    const page = await browser.newPage({viewport:{width,height},userAgent}), errors = [];
    let noHandlerReported = false;
    page.on('console', m => {
      if (m.text().includes(noHandler) && m.text().includes('scheme does not have a registered handler')) noHandlerReported = true;
      else if (m.type() === 'error') errors.push(m.text());
    });
    await page.route('**/join/**',route=>route.fulfill(pages.get(ready)));
    const room='0123456789abcdef0123456789abcdef', raw=`${secret}&i=MOCK&n=Arcanist&r=${role}${relay ? '&relay='+relay : ''}`;
    const fragment = raw + (relay ? '' : '&relay='+source);
    await page.goto(`${source}/join/${room}#${raw}`);
    await page.locator('#invite').waitFor({state:'visible'});
    assert.equal(new URL(page.url()).hash,'');
    assert.equal(await page.locator('#open').isVisible(),available,'browser action visibility');
    assert.equal(await page.locator('#mac').isVisible(),true);
    assert.equal(await page.locator('#mac').getAttribute('class'),macMain ? 'button' : 'mac');
    assert.equal(await page.locator('#mac').getAttribute('href'),`yoke://join/${room}#${fragment}`);
    const download = page.locator('#download');
    assert.equal(await download.isVisible(),macMain,'installer visibility on a valid invitation');
    if (macMain) {
      assert.equal(await download.getAttribute('href'),installer);
      assert.equal(await download.getAttribute('class'),'mac');
    }
    if(available) {
      assert.equal(await page.locator('#open').getAttribute('href'),`https://app-staging.yoke.is/join/${room}#${fragment}`);
      assert.equal(await page.locator('#open').getAttribute('class'),macMain ? 'mac' : 'button');
      const [first, second] = macMain ? ['#mac','#open'] : ['#open','#mac'];
      const boxes = async () => [await page.locator(first).boundingBox(), await page.locator(second).boundingBox()];
      const middle = (b) => b.y + b.height / 2;
      const [a, b] = await boxes();
      assert.ok(Math.abs(middle(a) - middle(b)) < 2 && b.x > a.x + a.width,`${second} is to the right of ${first}, on its row: ${JSON.stringify([a,b])}`);
      await page.screenshot({path:`${dir}/${main}-main-${width}.png`});
      // Too narrow for both: the second goes whole under the first.
      await page.setViewportSize({width:320,height});
      const [c, d] = await boxes();
      assert.ok(d.y >= c.y + c.height && d.x === c.x && d.x + d.width <= 320,`${second} wraps under ${first}: ${JSON.stringify([c,d])}`);
      await page.screenshot({path:`${dir}/${main}-main-320.png`});
      await page.setViewportSize({width,height});
    } else if (!ready) {
      await page.screenshot({path:`${dir}/mac-join-before-web-launch.png`});
    }
    if (!ready || (available && width === 1280)) {
      // Verify a real no-handler response without giving the installed app an invite.
      await page.locator('#mac').evaluate((link, href) => { link.href = href; }, noHandler);
      await page.locator('#mac').click();
      await page.getByRole('status').filter({hasText:'Yoke for Mac didn’t open'}).waitFor({timeout:5000});
      assert.equal(noHandlerReported, true);
      assert.equal(await page.locator('#mac').getAttribute('class'), 'mac');
      const next = !macMain ? page.locator('#open') : download;
      assert.equal(await next.getAttribute('class'), 'button');
      await page.screenshot({path:`${dir}/no-app-${main}-main${available ? '' : '-only'}.png`});
      console.log(`${width}x${height}: unregistered Mac launch offered ${!macMain ? 'Open in browser' : 'Download Yoke for Mac'}.`);
    }
    assert.deepEqual(errors,[]);
    console.log(`${width}x${height}: ${!available ? 'Mac-only fallback' : macMain ? 'Mac primary, browser beside it' : 'browser primary, Mac beside it'}; fragment cleared; CSP clean; mock fixture.`);
    if (!macMain && width === 390) {
      await page.reload();
      await page.locator('#missing').waitFor({state:'visible'});
      assert.equal(await page.locator('#open').isVisible(),false);
      assert.equal(await page.locator('#mac').isVisible(),false);
      assert.equal(await download.isVisible(),true,'installer visibility on an incomplete invitation');
      assert.equal(await download.getAttribute('href'),installer);
      assert.equal(await download.getAttribute('class'),'mac');
      assert.deepEqual(errors,[]);
      await page.screenshot({path:`${dir}/incomplete-invite-${width}.png`});
      console.log(`${width}x${height}: incomplete invitation with secondary installer link; CSP clean; mock fixture.`);
    }
    await page.close();
  }
} finally { await browser.close(); }
