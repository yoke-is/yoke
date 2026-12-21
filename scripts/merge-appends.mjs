#!/usr/bin/env node
// merge-appends.mjs FILE... [--base REF]
// Resolves a conflicted file where both sides only added lines at the same place, as when two
// branches each add tests after a file's last test. Git's diff pairs the lines the two additions
// share (a closing brace, a blank line, #[test]) and leaves a conflict that interleaves them; the
// right result is the base with main's added lines, then this branch's, at that place.
//
// For each FILE it reads the merge base (stage 1, or REF:FILE with --base, e.g. the base PR's last
// head as scripts/stack-merge.sh uses), this branch (stage 2) and the other side (stage 3). When
// each side's change from the base is one block of added lines and both blocks sit at the same
// place, it writes base + theirs + ours there and stages the file. Any other file is left as git
// left it. FILE is relative to where you run it. For `git merge` only: a rebase or cherry-pick swaps
// stages 2 and 3. Exit: 0 every file resolved; 1 one or more left for you; 2 usage.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const at = args.indexOf("--base");
const ref = at >= 0 ? args.splice(at, 2)[1] : undefined;
if (args.length === 0 || (at >= 0 && !ref)) {
  console.error("usage: merge-appends.mjs FILE... [--base REF]");
  process.exit(2);
}

const show = (spec) => execFileSync("git", ["show", spec], { encoding: "utf8", maxBuffer: 1 << 28 });
const lines = (text) => text.split(/(?<=\n)/);

/** Where `side` adds one block of lines to `base` and changes nothing else, else undefined. */
function insertion(base, side) {
  let p = 0;
  while (p < base.length && p < side.length && base[p] === side[p]) p++;
  let s = 0;
  while (s < base.length - p && s < side.length - p && base[base.length - 1 - s] === side[side.length - 1 - s]) s++;
  return p + s === base.length && side.length > base.length ? { at: p, added: side.slice(p, side.length - s) } : undefined;
}

let left = 0;
for (const file of args) {
  try {
    // `./` reads each version at FILE as given from here; a bare path is read from the top of the repo.
    const base = lines(show(ref ? `${ref}:./${file}` : `:1:./${file}`));
    const mine = insertion(base, lines(show(`:2:./${file}`)));
    const theirs = insertion(base, lines(show(`:3:./${file}`)));
    const why = !mine ? "mine is not one block of added lines" : !theirs ? "the other side is not one block of added lines"
      : mine.at !== theirs.at ? "the two sides added lines in different places" : "";
    if (why) { console.log(`${file}: ${why}; left as git left it`); left++; continue; }
    writeFileSync(file, [...base.slice(0, mine.at), ...theirs.added, ...mine.added, ...base.slice(mine.at)].join(""));
    execFileSync("git", ["add", "--", file]);
    console.log(`${file}: both sides only added lines here; kept the other side's, then yours`);
  } catch (e) {
    console.log(`${file}: can't read all three versions (${String(e.message).split("\n")[0]}); left as git left it`);
    left++;
  }
}
process.exit(left ? 1 : 0);
