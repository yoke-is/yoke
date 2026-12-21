#!/usr/bin/env node
// Lists the relay changes a production deploy would ship, and which of them the newest released
// app may not survive. Offline: it reads git only, never a server.
//
//   node relay/scripts/release-compat.mjs <deployed commit> [--release TAG] [--head REF]
//   (or, in relay/: npm run check:release-compat -- <deployed commit> ...)
//
// <deployed commit> is the `commit` that production's /api/health reports (a trailing -dirty is
// dropped). --release defaults to the newest v* tag, --head to HEAD.
//
// HOLD: the commit changed the relay and the app together, the app half isn't in the release, and
// the relay half adds a 4xx answer: the relay may now refuse what the released app still sends.
// CHECK: one of those two without the other; read it to see whether a request the release still
// sends is now refused or answered differently.
// Exits 1 when anything is HOLD, 2 on bad input, 0 otherwise.
import { execFileSync } from "node:child_process";

const APP = ["src/", "src-tauri/", "src-tauri-ios/"];
// A pathspec from the repo's top, so it means the same from relay/ (npm run) as from the root.
const RELAY = ":(top)relay/src/";
// A 4xx as a call's last argument (error, json, refused and the like) or as a status field.
const REFUSAL = /,\s*4\d\d\s*\)|\bstatus:\s*4\d\d\b/;

function fail(message) {
  console.error(message);
  process.exit(2);
}

const args = process.argv.slice(2);
let deployed, release, head = "HEAD";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--release") release = args[++i];
  else if (args[i] === "--head") head = args[++i];
  else if (!deployed && !args[i].startsWith("-")) deployed = args[i].replace(/-dirty$/, "");
  else fail(`unknown argument: ${args[i]}`);
}
if (!deployed) fail("usage: release-compat.mjs <deployed commit> [--release TAG] [--head REF]");

const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const ok = (...a) => {
  try {
    git(...a);
    return true;
  } catch {
    return false;
  }
};

for (const ref of [deployed, head]) if (!ok("rev-parse", "--verify", "--quiet", `${ref}^{commit}`)) fail(`no such commit here: ${ref} (fetch origin first)`);
release ??= git("tag", "--list", "v*", "--sort=-v:refname").split("\n")[0];
if (!release || !ok("rev-parse", "--verify", "--quiet", `${release}^{commit}`)) fail(`no such release tag: ${release || "(none)"}`);

const commits = git("log", "--reverse", "--format=%H%x09%s", `${deployed}..${head}`, "--", RELAY)
  .split("\n").filter(Boolean).map((l) => l.split("\t"));

console.log(`Relay changes from ${git("rev-parse", "--short=9", deployed)} to ${head}, against release ${release}:`);
if (!commits.length) console.log("  none");
let holds = 0;
for (const [sha, subject] of commits) {
  const files = git("diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--first-parent", sha).split("\n");
  const app = files.some((f) => APP.some((p) => f.startsWith(p)));
  const released = ok("merge-base", "--is-ancestor", sha, release);
  const added = git("show", "--format=", "-m", "--first-parent", sha, "--", RELAY)
    .split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++") && REFUSAL.test(l));
  const unreleased = app && !released;
  const hold = unreleased && added.length > 0;
  if (hold) holds++;
  const mark = hold ? "HOLD " : unreleased || added.length ? "CHECK" : "     ";
  console.log(`  ${mark} ${sha.slice(0, 9)} ${subject}`);
  if (unreleased) console.log(`        changes the app too, and ${release} doesn't have it`);
  for (const line of added.slice(0, 5)) console.log(`        + ${line.slice(1).trim()}`);
  if (added.length > 5) console.log(`        (${added.length - 5} more added 4xx lines)`);
}
if (holds) {
  console.log(`\n${holds} HOLD. Read each: if it refuses a request ${release} still sends, deploy without it until a release`);
  console.log("that sends the new form is out, or make the relay accept both forms.");
  process.exit(1);
}
