#!/usr/bin/env node
// merge-words.mjs FILE.md...
// Resolves a conflicted Markdown file word by word. Git merges by line, so two edits to one long line
// conflict even when they are in different sentences, and so does an edit to a line the other side
// has split up. Here a line break is only the space before a word: words merge, and the space
// before each comes from the side that changed it, the other side's where both did. A line that comes out
// over 1,000 characters is broken after its sentences, unless the other side has lines that long.
//
// For each FILE it reads the merge base (stage 1), this branch (stage 2) and the other side (stage 3).
// Changes with fewer than three unchanged words between them, and no sentence end, count as one place.
// Where both sides only added whole sentences or entries at the same place, it keeps theirs, then ours.
// When every place is settled it writes and stages the file. Otherwise it writes the file
// with conflict markers around only the sentences that still clash, and leaves it unstaged. It
// lists each sentence both sides changed, and each place both added to: read those, since words can
// merge into a sentence nobody meant. Tables and code fences are merged the same way: check them too.
// For `git merge` only: a rebase or cherry-pick swaps stages 2 and 3. FILE is relative to where you run it.
// Exit: 0 every file settled; 1 one or more left for you; 2 usage.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GAP = 3;
const LONG = 1000;
const files = process.argv.slice(2);
if (!files.length || files.some((f) => !f.endsWith(".md"))) {
  console.error("usage: merge-words.mjs FILE.md...   (Markdown only: code that merges by words may not mean what either side wrote)");
  process.exit(2);
}
const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 1 << 28 });

/** A text as words, each with the space before it, and the space after the last. */
function read(text) {
  const words = [], space = [];
  for (const [, s, w] of text.matchAll(/(\s*)(\S+)/g)) { space.push(s); words.push(w); }
  return { words, space, tail: text.match(/\s*$/)[0] };
}

/** Whether word `i` starts a list item, heading, table row or paragraph. */
const startsEntry = ({ words, space }, i) =>
  /\n\s*\n/.test(space[i]) || (space[i].includes("\n") && /^([-+*>|]|#+|\d+[.)]|```.*|~~~.*)$/.test(words[i]));
/** Whether a sentence ends just before word `i`. */
const endsBefore = (t, i) => i <= 0 || i >= t.words.length || /[.!?][)"'*_`\]]*$/.test(t.words[i - 1]) || startsEntry(t, i);

/** What `side` changes in `base`: base words `from` to `to` become side words `at` to `end`. */
function changesIn(dir, base, side, name) {
  const [a, b] = [join(dir, "base"), join(dir, name)];
  writeFileSync(a, base.words.map((w) => `${w}\n`).join(""));
  writeFileSync(b, side.words.map((w) => `${w}\n`).join(""));
  const diff = spawnSync("git", ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--text", "--histogram", "-U0", "--inter-hunk-context=0", a, b], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (diff.status !== 0 && diff.status !== 1) throw new Error(diff.stderr || "git diff failed");
  const found = [];
  for (const [, x, n = "1", y, m = "1"] of diff.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const c = { from: +n ? x - 1 : +x, at: +m ? y - 1 : +y, name };
    c.to = c.from + +n;
    c.end = c.at + +m;
    // An added block can sit at any of several equal spots: move it to where a sentence starts.
    if (c.from === c.to) {
      const top = found.at(-1)?.to ?? 0;
      let { from, at, end } = c;
      while (from > top && !endsBefore(base, from) && base.words[from - 1] === side.words[end - 1]) { from--; at--; end--; }
      if (endsBefore(base, from)) Object.assign(c, { from, to: from, at, end });
    }
    // The same for a deleted block, so a deleted sentence ends where the next one starts.
    if (c.at === c.end) {
      const top = found.at(-1)?.to ?? 0;
      let { from, to, at } = c;
      while (from > top && !endsBefore(base, to) && base.words[from - 1] === base.words[to - 1]) { from--; to--; at--; }
      if (endsBefore(base, to)) Object.assign(c, { from, to, at, end: at });
    }
    found.push(c);
  }
  return found;
}

/** One line as its sentences: never cut inside `code`, brackets or a link, or where a line would start a list or heading. */
function sentences(line) {
  const out = [];
  let start = 0, code = 0, depth = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "`") {
      const run = line.slice(i).match(/^`+/)[0].length;
      code = code ? (code === run ? 0 : code) : run;
      i += run - 1;
    } else if (!code && "([".includes(line[i])) depth++;
    else if (!code && ")]".includes(line[i])) depth = Math.max(0, depth - 1);
    else if (!code && !depth && ".!?".includes(line[i]) && !/\b(e\.g|i\.e|vs|etc)$/.test(line.slice(0, i))) {
      const end = line.slice(i).match(/^[.!?][*_"')\]]* (?=[A-Z`"'([]|\*[*\w])/);
      if (!end) continue;
      i += end[0].length - 1;
      out.push(line.slice(start, i));
      start = i + 1;
    }
  }
  return [...out, line.slice(start)];
}

/** `text` with each line longer than `longest` broken after its sentences, indented to stay in its
 *  entry, and `at`, which gives a line's number after that. */
function breakLong(text, longest) {
  let fence = false, added = 0;
  const moved = [];
  const out = text.split("\n").map((line) => {
    moved.push(added);
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence || line.length <= longest || /^\s*\|/.test(line)) return line;
    const indent = " ".repeat(line.match(/^\s*(?:(?:[-+*]|\d+[.)])\s+)?/)[0].length);
    const parts = sentences(line);
    added += parts.length - 1;
    return parts.join(`\n${indent}`);
  }).join("\n");
  return { out, at: (line) => line + moved[line - 1] };
}

function merge(baseText, oursText, theirsText) {
  const base = read(baseText), ours = read(oursText), theirs = read(theirsText);
  const dir = mkdtempSync(join(tmpdir(), "merge-words-"));
  let mine, other;
  try { mine = changesIn(dir, base, ours, "ours"); other = changesIn(dir, base, theirs, "theirs"); } finally { rmSync(dir, { recursive: true, force: true }); }

  const sentenceEndIn = (lo, hi) => { for (let i = lo; i <= hi; i++) if (endsBefore(base, i)) return true; return false; };
  // Changes that touch, or sit within a few words in one sentence, are one place.
  let places = [];
  for (const c of [...mine, ...other].sort((a, b) => a.from - b.from || a.to - b.to)) {
    const last = places.at(-1);
    if (last && (c.from <= last.hi || (c.from - last.hi < GAP && !sentenceEndIn(last.hi, c.from)))) {
      last.changes.push(c);
      last.hi = Math.max(last.hi, c.to);
    } else places.push({ lo: c.from, hi: c.to, changes: [c] });
  }
  const sides = { ours, theirs };
  // Whether a place ends with new words that begin the sentence after it.
  const runsOn = (p) => p.changes.some((c) => c.to === p.hi && c.end > c.at && !endsBefore(sides[c.name], c.end));
  const text = (side, [a, b]) => side.words.slice(a, b).join(" ");
  // Each side's words for a place: its changes there, with the unchanged base words between them.
  const wordsOf = (p, name) => {
    const here = p.changes.filter((c) => c.name === name);
    if (here.length) return [here[0].at - (here[0].from - p.lo), here.at(-1).end + (p.hi - here.at(-1).to)];
    const before = (name === "ours" ? mine : other).filter((c) => c.to <= p.lo && !p.changes.includes(c)).at(-1);
    const shift = before ? before.end - before.to : 0;
    return [p.lo + shift, p.hi + shift];
  };
  const decide = (p) => {
    const names = new Set(p.changes.map((c) => c.name));
    p.ours = wordsOf(p, "ours");
    p.theirs = wordsOf(p, "theirs");
    if (p.clash) return;
    if (names.size === 1) p.take = [...names];
    else if (text(ours, p.ours) === text(theirs, p.theirs)) p.take = ["theirs"];
    else if (p.lo === p.hi && endsBefore(base, p.lo) && endsBefore(ours, p.ours[1]) && endsBefore(theirs, p.theirs[1])) {
      // An addition that carries on the entry before goes ahead of one that starts a new entry.
      p.take = startsEntry(theirs, p.theirs[0]) && !startsEntry(ours, p.ours[0]) ? ["ours", "theirs"] : ["theirs", "ours"];
      // Theirs may finish the entry and then start another: yours still belongs to the first. (A line of
      // its own that starts with ">" may only carry on a quote.)
      const next = startsEntry(ours, p.ours[0]) ? -1 : theirs.words.slice(0, p.theirs[1]).findIndex((_, i) => i > p.theirs[0] && startsEntry(theirs, i) && (theirs.words[i] !== ">" || /\n\s*\n/.test(theirs.space[i])));
      if (next > 0 && !startsEntry(theirs, p.theirs[0])) p.split = next;
      p.both = true;
    } else p.clash = true;
  };
  places.forEach(decide);
  // A clash is shown as whole sentences, so it takes in whatever else changed in them.
  for (let grew = true; grew;) {
    grew = false;
    const next = [];
    for (const p of places) {
      if (p.clash) {
        while (!endsBefore(base, p.lo)) p.lo--;
        while (!endsBefore(base, p.hi) || p.hi === p.lo) { if (p.hi >= base.words.length) break; p.hi++; }
      }
      const last = next.at(-1);
      if (last && (last.clash || p.clash) && (p.lo < last.hi || (p.lo === last.hi && (p.changes[0].from < last.hi || runsOn(last))))) {
        last.changes.push(...p.changes);
        last.lo = Math.min(last.lo, p.lo);
        last.hi = Math.max(last.hi, p.hi);
        last.clash = grew = true;
      } else next.push(p);
    }
    places = next;
  }
  places.forEach(decide);

  let out = "", line = 1;
  const notes = [], clashes = [];
  let marked = false;
  // The closing marker stays alone on its line, whatever comes next.
  const add = (s) => {
    if (!s) return;
    if (marked && !/^[ \t]*\n/.test(s)) s = `\n${s.trimStart()}`;
    marked = false;
    out += s;
    line += s.split("\n").length - 1;
  };
  let b = 0, o = 0, t = 0;
  const lineOf = new Map();
  const breaks = (space) => space.split("\n").length;
  // For the kept word right after a change: the space it must have, or the one deleted words left.
  let next, after;
  const keep = (hi) => {
    for (; b < hi; b++, o++, t++) {
      const s = base.space[b];
      const own = theirs.space[t] === s ? ours.space[o] : theirs.space[t];
      // A break left by deleted words gives way to the word's own, when that is as strong or starts an entry.
      const weaker = after !== undefined && breaks(own) < breaks(after) && !(own.includes("\n") && startsEntry(base, b));
      add((next ?? (weaker ? after : own)) + base.words[b]);
      next = after = undefined;
      lineOf.set(b, line);
    }
  };
  for (const p of places) {
    keep(p.lo);
    next = after = undefined;
    if (p.clash) {
      // A list or heading marker just before the clash goes with the text on both sides, when both have any.
      const marker = p.ours[1] > p.ours[0] && p.theirs[1] > p.theirs[0] && out.match(/(?<=^|\n)[ \t]*(?:[-+*]|#+|\d+[.)])$/)?.[0];
      if (marker) out = out.slice(0, -marker.length);
      const lead = marker ? `${marker} ` : [theirs, ours].map((side, i) => side.space[p[i ? "ours" : "theirs"][0]] ?? "").find((s) => s.includes("\n")) ?? (out ? "\n" : "");
      const indent = lead.replace(/^[^]*\n/, "");
      const show = (name) => sides[name].words.slice(...p[name]).map((w, i) => (i ? sides[name].space[p[name][0] + i] : indent) + w).join("");
      add(`${lead.slice(0, lead.length - indent.length)}<<<<<<< yours\n${show("ours")}\n=======\n${show("theirs")}\n>>>>>>> theirs`);
      clashes.push(out.slice(0, out.lastIndexOf("<<<<<<< yours")).split("\n").length);
      marked = true;
    } else {
      const [name] = p.take, [from, to] = p[name], side = sides[name];
      const other = name === "ours" ? theirs : ours, was = base.space[p.lo];
      const others = other.space[p[name === "ours" ? "theirs" : "ours"][0]];
      let first = side.space[from];
      // What follows deleted words keeps the stronger break: theirs before those words, or its own.
      if (p.take.length === 1 && from === to && p.lo < base.words.length) after = [others, side.space[to] ?? ""].sort((x, y) => breaks(y) - breaks(x))[0];
      else if (p.take.length === 1 && others !== was && p.lo < base.words.length) {
        // The other side changed the space here. New words that begin the sentence after them take that
        // space from it, and so does whatever follows words this side deleted.
        if (p.lo === p.hi) { if (!endsBefore(side, to)) { first = others; next = side.space[to]; } }
        else if (first === was) first = others;
      }
      const runs = p.split ? [["theirs", from, p.split], ["ours", ...p.ours], ["theirs", p.split, to]] : p.take.map((n) => [n, ...p[n]]);
      let begins;
      for (const [n, lo, hi] of runs) for (let i = lo; i < hi; i++) {
        add((n === name && i === from ? first : sides[n].space[i]) + sides[n].words[i]);
        begins ??= line;
      }
      if (p.both) notes.push([begins, `both sides added here; kept ${p.take[0] === "ours" ? "yours, then theirs" : "theirs, then yours"}`]);
    }
    b = p.hi; o = p.ours[1]; t = p.theirs[1];
  }
  keep(base.words.length);
  add(theirs.tail);
  // Where theirs keeps such lines whole, splitting one would make every other edit to it conflict.
  const longest = theirsText.split("\n").some((l) => l.length > LONG) ? Infinity : LONG;

  // Sentences of the base that each side changed on its own.
  const starts = base.words.map((_, i) => i).filter((i) => endsBefore(base, i));
  const touched = (changes) => new Set(changes.flatMap((c) => {
    if (c.from === c.to && endsBefore(base, c.from) && endsBefore(sides[c.name], c.end)) return []; // whole sentences
    const got = [];
    for (let i = c.from; i < Math.max(c.to, c.from + 1); i++) got.push(starts.findLastIndex((s) => s <= i));
    return got;
  }));
  const settled = (name) => touched(places.filter((p) => !p.clash && p.take.length === 1).flatMap((p) => p.changes.filter((c) => c.name === name)));
  const theirSentences = settled("theirs");
  for (const s of settled("ours")) {
    if (!theirSentences.has(s)) continue;
    const end = starts[s + 1] ?? base.words.length;
    let at; for (let i = starts[s]; i < end && !at; i++) at = lineOf.get(i);
    notes.push([at, `both sides changed this sentence: ${base.words.slice(starts[s], Math.min(end, starts[s] + 12)).join(" ")}…`]);
  }
  const broken = breakLong(out, longest);
  return { out: broken.out, clashes: clashes.map(broken.at), notes: notes.map(([n, say]) => `line ${n ? broken.at(n) : "?"}: ${say}`) };
}

let left = 0;
for (const file of files) {
  let versions;
  try {
    versions = [1, 2, 3].map((n) => git("show", `:${n}:./${file}`));
  } catch (e) {
    console.log(`${file}: can't read all three versions (${String(e.message).split("\n")[0]}); left as git left it`);
    left++;
    continue;
  }
  const { out, clashes, notes } = merge(...versions);
  writeFileSync(file, out);
  if (clashes.length) {
    left++;
    console.log(`${file}: ${clashes.length === 1 ? "one place still clashes" : `${clashes.length} places still clash`}, marked at line ${clashes.join(", ")}; the rest is settled`);
  } else {
    try {
      git("add", "--", file);
      console.log(`${file}: settled word by word and staged`);
    } catch (e) {
      console.log(`${file}: settled and written, but not staged (${String(e.message).split("\n")[1] ?? "git add failed"})`);
      left++;
    }
  }
  if (notes.length) console.log(`${file}: read ${notes.length === 1 ? "this" : "these"} before you commit:\n${notes.map((n) => `  ${n}`).join("\n")}`);
}
process.exit(left ? 1 : 0);
