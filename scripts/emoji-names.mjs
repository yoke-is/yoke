// Writes src/emojiNames.json: the emoji the message box offers, each with its Unicode name, by group.
// Which characters are emoji comes from Node's Unicode tables, their names from python3's. Leaves out
// skin tones, hair, flags and joined sequences (a family), which are several characters each.
//   node scripts/emoji-names.mjs
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

/** Each group's code points, in the order the picker shows them. */
const GROUPS = {
  'Smileys': [[0x1f600, 0x1f644], [0x1f910, 0x1f917], [0x1f920, 0x1f92f], [0x1f970, 0x1f97a], [0x1f9d0, 0x1f9d0], [0x1fae0, 0x1faef], [0x2639, 0x263a], [0x1f479, 0x1f480], [0x1f648, 0x1f64a], [0x1f4a9, 0x1f4a9], [0x1f916, 0x1f916], [0x1f493, 0x1f49f], [0x2763, 0x2764], [0x1f9e1, 0x1f9e1], [0x1f90d, 0x1f90e], [0x1f5a4, 0x1f5a4], [0x1fa75, 0x1fa77]],
  'People': [[0x1fac0, 0x1fac5], [0x1f440, 0x1f478], [0x1f481, 0x1f487], [0x1f48b, 0x1f48f], [0x1f90c, 0x1f91f], [0x1f926, 0x1f93e], [0x1f9b4, 0x1f9bb], [0x1f9cd, 0x1f9df], [0x1f645, 0x1f64f], [0x1faf0, 0x1faff], [0x261d, 0x261d], [0x270a, 0x270d], [0x1f590, 0x1f596], [0x1f4aa, 0x1f4aa], [0x1f9e0, 0x1f9e0], [0x1f574, 0x1f575], [0x1f57a, 0x1f57a]],
  'Animals and nature': [[0x1f400, 0x1f43f], [0x1f980, 0x1f9ae], [0x1fab0, 0x1fabf], [0x1f330, 0x1f344], [0x1f300, 0x1f32c], [0x1face, 0x1facf], [0x2600, 0x2604], [0x26c4, 0x26c8], [0x26a1, 0x26a1], [0x2728, 0x2728], [0x2744, 0x2744], [0x1f490, 0x1f490], [0x1f525, 0x1f525], [0x1f4a7, 0x1f4a7], [0x2b50, 0x2b50]],
  'Food': [[0x1f32d, 0x1f32f], [0x1f345, 0x1f37f], [0x1f950, 0x1f96f], [0x1f9c0, 0x1f9cb], [0x1fad0, 0x1fadf], [0x2615, 0x2615], [0x1f382, 0x1f382]],
  'Activities': [[0x1f380, 0x1f3d3], [0x1f3f8, 0x1f3fa], [0x26bd, 0x26be], [0x1f93f, 0x1f94f], [0x1f9e9, 0x1f9ff], [0x1fa80, 0x1fa88]],
  'Travel': [[0x1f680, 0x1f6ff], [0x1f3d4, 0x1f3f0], [0x1f5fa, 0x1f5ff], [0x2708, 0x2708], [0x231a, 0x231b], [0x23f0, 0x23f3]],
  'Objects': [[0x1f4a1, 0x1f5f3], [0x1f484, 0x1f48a], [0x1f971, 0x1f9ff], [0x1fa70, 0x1faaf], [0x2702, 0x2712], [0x2600, 0x26ff]],
  'Symbols': [[0x2000, 0x3299], [0x1f000, 0x1f2ff], [0x1f500, 0x1f7ff], [0x1f000, 0x1faff]],
};

const seen = new Set();
const groups = Object.entries(GROUPS).map(([group, ranges]) => [group, ranges.flatMap(([from, to]) => {
  const found = [];
  for (let c = from; c <= to; c++) {
    const char = String.fromCodePoint(c);
    if (seen.has(c) || !/^\p{Emoji}$/u.test(char) || /^[\p{Emoji_Component}\p{Regional_Indicator}]$/u.test(char)) continue;
    seen.add(c);
    // One drawn as text by default needs the selector that asks for its picture.
    found.push([c, /^\p{Emoji_Presentation}$/u.test(char) ? char : `${char}\ufe0f`]);
  }
  return found;
})]);
const names = JSON.parse(execFileSync('python3', ['-I', '-c', 'import json, sys, unicodedata\nprint(json.dumps([unicodedata.name(chr(c), "").lower() for c in json.load(sys.stdin)]))'], { input: JSON.stringify(groups.flatMap(([, list]) => list.map(([c]) => c))), encoding: 'utf8' }));
let n = 0;
const out = Object.fromEntries(groups.map(([group, list]) => [group, list.map(([, char]) => [char, names[n++]]).filter(([, name]) => name).map((x) => x.join(' '))]));
writeFileSync(new URL('../src/emojiNames.json', import.meta.url), `${JSON.stringify(out, null, 1)}\n`);
console.log(Object.entries(out).map(([g, l]) => `${g} ${l.length}`).join(', '));
