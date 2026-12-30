#!/usr/bin/env node
// merge-appends.mjs FILE... [--base REF]
// Resolves a conflicted file where both sides only added lines at the same place, as when two
// branches each add tests after a file's last test. Git's diff pairs the lines the two additions
// share (a closing brace, a blank line, #[test]) and leaves a conflict that interleaves them; the
// right result is the base with main's added lines, then this branch's, at that place.
//
// For each FILE it reads the merge base (stage 1, or REF:FILE with --base, e.g. the base PR's last
// head as scripts/stack-merge.sh uses), this branch (stage 2) and the other side (stage 3), and
// judges each place where both sides changed the base on its own. Where each side's change there is
// one block of added lines at the same spot, it takes theirs, then ours. A change only one side
// made, or both made alike, is kept, as git keeps it. When every such place is resolved it writes
// the file, from those three versions, and stages it; otherwise it leaves the file as git left it
// and says which place needs you. It warns of each line that both blocks hold, since the
// result has it twice, except lines any two blocks share: one with no letter or digit (a brace) or
// one the base already had (#[test]). FILE is relative to where you run it. For `git merge` only: a rebase or
// cherry-pick swaps stages 2 and 3. Exit: 0 every file resolved; 1 one or more left for you; 2 usage.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const at = args.indexOf("--base");
const ref = at >= 0 ? args.splice(at, 2)[1] : undefined;
if (args.length === 0 || (at >= 0 && !ref)) {
  console.error("usage: merge-appends.mjs FILE... [--base REF]");
  process.exit(2);
}

const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 1 << 28 });
const lines = (text) => (text ? text.split(/(?<=\n)/) : []);

/** Where `side` adds one block of lines to `base` and changes nothing else, else undefined. */
function insertion(base, side) {
  let p = 0;
  while (p < base.length && p < side.length && base[p] === side[p]) p++;
  let s = 0;
  while (s < base.length - p && s < side.length - p && base[base.length - 1 - s] === side[side.length - 1 - s]) s++;
  return p + s === base.length && side.length > base.length ? { at: p, added: side.slice(p, side.length - s) } : undefined;
}

/** `side`'s text for base lines `lo` to `hi`, given the changes it makes between them. */
function sideText(base, changes, lo, hi) {
  const out = [];
  for (const c of changes) { out.push(...base.slice(lo, c.from), ...c.lines); lo = c.to; }
  return [...out, ...base.slice(lo, hi)];
}

/** What the version at `spec` changes in `base` (at `baseSpec`): base lines `from` to `to` become
 *  `lines`. A diff can put an added block at any of several equal spots, so each block is moved as
 *  far down as it goes; `low` is as far up as it goes. */
function changesIn(base, baseSpec, spec) {
  const side = lines(git("show", spec));
  const diff = git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--text", "--minimal", "-U0", "--inter-hunk-context=0", baseSpec, spec);
  const found = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(([, a, b = "1", c, d = "1"]) => {
    const from = +b ? a - 1 : +a;
    const at = +d ? c - 1 : +c;
    return { from, to: from + +b, lines: side.slice(at, at + +d) };
  });
  return found.map((c, i) => {
    if (c.from !== c.to) return { ...c, low: c.from };
    const top = found[i - 1]?.to ?? 0, end = found[i + 1]?.from ?? base.length;
    let { from, lines: block } = c;
    for (; from < end && base[from] === block[0]; from++) block = [...block.slice(1), block[0]];
    let low = from;
    for (let b = block; low > top && base[low - 1] === b.at(-1); low--) b = [b.at(-1), ...b.slice(0, -1)];
    return { from, to: from, lines: block, low };
  });
}

let left = 0;
for (const file of args) {
  try {
    // `./` reads each version at FILE as given from here; a bare path is read from the top of the repo.
    const baseSpec = ref ? `${ref}:./${file}` : `:1:./${file}`;
    const base = lines(git("show", baseSpec));
    const had = new Set(base.map((l) => l.trim()));
    const changes = [[":2", "mine"], [":3", "theirs"]].flatMap(([stage, side]) => changesIn(base, baseSpec, `${stage}:./${file}`).map((c) => ({ ...c, side })));
    // Changes that touch are one place; every other line of the base stays.
    const places = [];
    for (const c of changes.sort((a, b) => a.low - b.low || a.to - b.to)) {
      const last = places.at(-1);
      if (last && c.low <= last.hi) { last.changes.push(c); last.hi = Math.max(last.hi, c.to); } else places.push({ lo: c.low, hi: c.to, changes: [c] });
    }
    const out = [], why = [], twice = [];
    let done = 0, both = 0;
    for (const { lo, hi, changes: here } of places) {
      out.push(...base.slice(done, lo));
      done = hi;
      const [mine, theirs] = ["mine", "theirs"].map((side) => sideText(base, here.filter((c) => c.side === side), lo, hi));
      const only = here.every((c) => c.side === here[0].side) && here[0].side;
      if (only || mine.join("") === theirs.join("")) { out.push(...(only === "theirs" ? theirs : mine)); continue; }
      const [m, t] = [mine, theirs].map((side) => insertion(base.slice(lo, hi), side));
      const no = !m ? "mine is not one block of added lines" : !t ? "the other side is not one block of added lines"
        : m.at !== t.at ? "the two sides added lines in different places"
          : !t.added.at(-1).endsWith("\n") ? "the other side's added lines end without a newline" : "";
      if (no) { why.push(`${no} near line ${lo + 1} of the merge base`); continue; }
      both++;
      out.push(...base.slice(lo, lo + m.at));
      const shared = new Set(m.added.map((l) => l.trimEnd()).filter((l) => /[\p{L}\p{N}]/u.test(l) && !had.has(l.trim())));
      t.added.forEach((l, n) => { if (shared.delete(l.trimEnd())) twice.push(`${l.trimEnd()} (first at line ${out.length + n + 1})`); });
      out.push(...t.added, ...m.added, ...base.slice(lo + m.at, hi));
    }
    if (!why.length && !both) why.push("there is no place where both sides added lines");
    if (why.length) { console.log(`${file}: ${why.join("; ")}; left as git left it`); left++; continue; }
    writeFileSync(file, [...out, ...base.slice(done)].join(""));
    git("add", "--", file);
    console.log(`${file}: both sides only added lines at ${both === 1 ? "the place" : `the ${both} places`} they both changed; kept the other side's, then yours`);
    if (twice.length) console.log(`${file}: warning: both sides added ${twice.length === 1 ? "this line, so it is" : "these lines, so each is"} there twice:\n${twice.map((l) => `  ${l}\n`).join("")}`.trimEnd());
  } catch (e) {
    console.log(`${file}: can't read all three versions (${String(e.message).split("\n")[0]}); left as git left it`);
    left++;
  }
}
process.exit(left ? 1 : 0);
