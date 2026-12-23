// Runs dev/phoneAudit.mjs on a made-up page that draws late: it lists a 44px control whose taps a neighbour
// takes, and no other. A page that never settles fails the audit.
//   scripts/slot.sh -- node dev/phoneAuditTaps.check.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const cover = '<i style="position:absolute;inset:0"></i>';
const cases = `
  <div class="col"><button id="edge" class="grown">See</button><p>next row</p></div>
  <div><button id="tab">Board</button><button id="badge">1</button></div>
  <div><p class="lid"><button id="lidded">x</button></p></div>
  <div><a id="wrapped" href="#">long words<br>x<br>long words</a></div>
  <div><section class="veil"><a id="veiled" href="#">long words<br>x<br>long words</a></section></div>
  <div inert><button id="boxed">x</button></div><div><button id="inert" inert>x</button></div><div><button id="through" style="pointer-events:none">x</button></div>
  <div><button id="child">${cover}</button></div>
  <div><input id="labelled" type="checkbox"><label for="labelled">${cover}</label></div>
  <div><button id="disabled" disabled>x</button>${cover}</div>
  <div style="opacity:0"><button id="hidden">x</button>${cover}</div>
  <div><button id="small" style="width:20px;height:20px">x</button>${cover}</div>
  <div><section style="overflow:auto;height:30px"><button id="scrolled">x</button></section><p style="height:30px">below</p></div>
  <div><button id="outside" style="position:fixed;left:-30px;top:700px">x</button></div>
  <div><button id="behind">x</button><section role="dialog" style="position:absolute;inset:0"></section></div>
  <div><button id="barred">x</button><nav style="position:sticky;top:0;height:44px;margin-top:-44px"></nav></div>`;
const url = (body) => `data:text/html,${encodeURIComponent(`<!doctype html><meta name="viewport" content="width=device-width"><style>
  body { margin: 0; display: flex; flex-wrap: wrap; gap: 8px } div { position: relative; width: 110px; height: 60px }
  button, input { width: 44px; height: 44px; margin: 0; padding: 0; border: 0 } p { margin: 0; background: #ddd }
  .col { display: flex; flex-direction: column } .grown { box-sizing: content-box; height: 19.8px; border: 12px solid transparent; margin: -12px 0 }
  .veil { position: relative } .veil::after { content: ""; position: absolute; inset: 0 }
  .lid { position: relative; height: 44px } .lid::after { content: ""; position: absolute; inset: 40px 0 0 } #badge { position: relative; width: 20px; height: 20px } #badge::after { content: ""; position: absolute; inset: -12px }
</style>${body}`)}`;
const out = mkdtempSync(`${tmpdir()}/phone-audit-`);
writeFileSync(`${out}/pages.json`, JSON.stringify([
  { name: 'cases', url: url(`${cases}<script>document.body.style.display = 'none'; setTimeout(() => { document.body.style.display = ''; }, 600)</script>`), engines: ['chromium', 'webkit'], settle: 0 },
  { name: 'restless', url: url(`<script>setInterval(() => document.body.append(document.createElement('button')), 100)</script>`), settle: 0 },
]));
assert.equal(spawnSync('node', ['dev/phoneAudit.mjs', out, `${out}/pages.json`], { stdio: 'inherit' }).status, 1);
const results = JSON.parse(readFileSync(`${out}/results.json`, 'utf8'));
assert.deepEqual(results.map((r) => r.failed ?? r.coveredTaps), results.map((r) => r.tag.startsWith('restless') ? 'the page was still adding or removing controls after 10 s' : [
  'button#edge.grown "See": bottom taken by p "next row"',
  'button#tab "Board": right taken by button#badge "1"',
  'button#lidded "x": bottom taken by p.lid "x"',
  'a#veiled "long wordsxlong words": top taken by section.veil "long wordsxlong words", bottom taken by section.veil "long wordsxlong words"',
]));
assert.equal(results.length, 6);
console.log('phone audit taps check passed');
