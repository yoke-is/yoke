// Runs dev/phoneAudit.mjs on a made-up page: it lists a 44px control whose taps a neighbour takes, and no other.
//   scripts/slot.sh -- node dev/phoneAuditTaps.check.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cover = '<i style="position:absolute;inset:0"></i>';
const cases = `
  <div class="col"><button id="edge" class="grown">See</button><p>next row</p></div>
  <div><button id="tab">Board</button><button id="badge">1</button></div>
  <div class="col"><button id="free" class="grown">See</button></div>
  <div><button id="child">${cover}</button></div>
  <div><input id="labelled" type="checkbox"><label for="labelled">${cover}</label></div>
  <div><button id="disabled" disabled>x</button>${cover}</div>
  <div style="opacity:0"><button id="hidden">x</button>${cover}</div>
  <div><button id="small" style="width:20px;height:20px">x</button>${cover}</div>
  <div><section style="overflow:auto;height:30px"><button id="scrolled">x</button></section><p style="height:30px">below</p></div>
  <div><button id="outside" style="position:fixed;left:-30px;top:700px">x</button></div>
  <div><button id="behind">x</button><section role="dialog" style="position:absolute;inset:0"></section></div>
  <div><button id="barred">x</button><nav style="position:sticky;top:0;height:44px;margin-top:-44px"></nav></div>`;
const url = `data:text/html,${encodeURIComponent(`<!doctype html><meta name="viewport" content="width=device-width"><style>
  body { margin: 0; display: flex; flex-wrap: wrap; gap: 8px } div { position: relative; width: 110px; height: 60px }
  button, input { width: 44px; height: 44px; margin: 0; padding: 0; border: 0 } p { margin: 0; background: #ddd }
  .col { display: flex; flex-direction: column } .grown { box-sizing: content-box; height: 19.8px; border: 12px solid transparent; margin: -12px 0 }
  #badge { position: relative; width: 20px; height: 20px } #badge::after { content: ""; position: absolute; inset: -12px }
</style>${cases}`)}`;
const out = mkdtempSync(join(tmpdir(), 'phone-audit-'));
writeFileSync(join(out, 'pages.json'), JSON.stringify([{ name: 'cases', url, engines: ['chromium', 'webkit'], settle: 0 }]));
execFileSync('node', ['dev/phoneAudit.mjs', out, join(out, 'pages.json')], { stdio: 'inherit' });
const results = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'));
assert.equal(results.length, 4);
for (const r of results) {
  assert.deepEqual(r.coveredTaps, [
    'button#edge.grown "See": bottom taken by p "next row"',
    'button#tab "Board": right taken by button#badge "1"',
  ], r.tag);
}
console.log('phone audit taps check passed');
