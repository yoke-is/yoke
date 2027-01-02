#!/usr/bin/env node
// The release gate: before a release is built, says which user-visible changes it carries and
// whether the docs, the Features page and the changelog on yoke.is caught up with them.
//
//   node scripts/ci/release-gate.mjs [--since TAG] [--log FILE] [--notes FILE] [--notes-only] [--waive KEY=REASON]...
//
// It reads the commits since the last release tag (TAG, default the newest v* tag). A commit
// is user-visible unless the changelog's own rule calls it a chore (choreReason). With any
// user-visible commit, three things must have happened since that tag, and be live on yoke.is.
// Merging to yoke-website deploys nothing, so the site is read at the yoke-website commit
// yoke.is/deployed-sha.txt names, not at main; the report says when main is ahead of it:
//   docs       a yoke-is/yoke-website commit touching a docs page (public/docs/). A site-wide nav
//              edit touches every page and counts too; the report lists each commit so the
//              person cutting the release can tell
//   features   a yoke-website commit touching the Features page (public/features*), checked only
//              once yoke.is has the page
// yoke.is ships from yoke-website since 2026-12-21; yoke-site only deploys it. yoke-website's first
// commit copied the whole site in, so it is no docs or Features change and never counts. With a
// --since from before the move, docs work done on yoke-site then isn't seen, and shows as a gap.
//   changelog  an entry on yoke.is/changelog for each user-visible commit (key changelog:SHA7)
// and the docs page's "These docs cover the current release, vX.Y.Z" must name the release being
// cut (key docs-release): docs can change all release long and still name an old one. Like the
// others, it is checked only when there is a user-visible commit, so a release of chores never
// depends on the site answering.
// The release notes must picture the new features (key feature-notes): with more changes the changelog
// labels Feature than pictured bullets outside Fixes in FILE (default docs/releases/vX.Y.Z.md), a feature
// may be listed under Fixes, where it needs no picture. The gate can't tell which bullet is which change:
// a pictured improvement can make up for a feature under Fixes, and one bullet can cover two changes. So
// it lists the changes and the pictures, and a person compares. --notes-only checks just this, for the version-bump PR,
// while a picture can still be added.
// The relay live on yoke.is must also have every production route relay/wrangler.toml lists at this
// commit (key relay-routes), or the app ships calling routes that don't exist yet. This too is
// checked only when there is a user-visible commit.
// Each missing one is a gap. A gap blocks the release (exit 1) unless it is waived with
// --waive KEY=REASON, whose reason goes into the report. A commit changelog-sync judged not
// user-facing (a refactor under src/, say) has no entry, but yoke.is/changelog/handled.json lists
// it as handled, so it needs no waiver; the report lists those commits.
// Whatever is user-visible, a release also blocks on key switches when, since the tag, a commit
// changed where the app connects or signs in (the relay compiled in, or which YOKE_CLERK_*
// variables the build reads) or a YOKE_CLERK_* repository variable was updated: the build ships
// main and the repository's variables as they are now, whatever a ticket says the release covers.
// The report lists each one; check them against the release's scope, then waive the gap with
// what was checked.
// Whatever is user-visible, a release also blocks (key needs:REPO#M) while pull request M, of either
// repository, has a line `Release needs this with yoke-is/yoke#N`, N is in the release or an earlier one,
// and M isn't in the release (for yoke-website: live on yoke.is). See releaseNeeds.
// Changelog gaps only warn while changelog-sync's latest finished run on main is not a success,
// since entries can't arrive then; once it is green they block like the others. A check that
// can't run (no network, gh not signed in) blocks: an unknown is not a pass. The report goes to
// stdout and to FILE.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { choreReason } from "../changelog/build-changelog.mjs";
import { featureDemos } from "../changelog/release-copy.mjs";

export const SITE_REPO = "yoke-is/yoke-website";
const APP_REPO = "yoke-is/yoke";
const CHANGELOG_URL = "https://yoke.is/changelog";
const HANDLED_URL = "https://yoke.is/changelog/handled.json";
const DEPLOYED_PATH = "/deployed-sha.txt";
export const DOCS_PATHS = ["public/docs"];
export const DOCS_PAGE = "public/docs.html";
export const FEATURES_PATHS = ["public/features.html", "public/features.css", "public/features.js", "public/features-demo.css"];

// An entry is found by an id starting with its commit's short sha. The page as fetched must have
// at least one, so a markup change on yoke.is fails as that, rather than as every commit missing.
const entryId = (short) => `id="${short}`;
const ENTRY_ID = /(?<![\w-])id="([0-9a-f]{7}(?:[0-9a-f]{33})?(?:-[^"]*)?)"/g;
const entryIds = (html) => [...html.matchAll(ENTRY_ID)].map((m) => m[1]);
export function checkChangelogPage(html, where = "yoke.is/changelog") {
  if (!entryIds(html).length) throw new Error(`${where}: no entries in the format this gate reads (an id starting with a commit's short sha)`);
  return html;
}

// The kind of change each entry is (feature, enhancement, bug_fix), by its commit's short sha. A page that
// says none is refused: read as "no features", it would pass every release.
export function readChangeTypes(html) {
  const types = new Map();
  for (const [tag] of html.matchAll(/<[a-z][^>]*>/g)) {
    const type = /\sdata-type="([^"]+)"/.exec(tag)?.[1], id = entryIds(tag)[0];
    if (type && id) types.set(id.slice(0, 7), type);
  }
  if (!types.size) throw new Error(`${CHANGELOG_URL}: no entry says what kind of change it is (data-type)`);
  return types;
}

// The changes labelled Feature, how many pictured bullets the notes have outside Fixes, and the gap when
// those are fewer.
function featureNotes({ release, visible, changeTypes, notes }) {
  const features = visible.filter((c) => changeTypes.get(c.sha.slice(0, 7)) === "feature");
  const { ids } = featureDemos(notes ?? "");
  const lines = [`Labelled Feature on yoke.is/changelog (${features.length}); features the release notes picture: ${ids.length}${ids.length ? ` (${ids.join(", ")})` : ""}`,
    ...features.map((c) => `  ${c.sha.slice(0, 7)} ${c.subject}`), ""];
  const gap = features.length > ids.length ? { key: "feature-notes", strict: true,
    what: notes === null ? `v${release} has no release notes, and has changes labelled Feature (listed above)`
      : `the notes for v${release} picture fewer features than the changelog labels Feature (listed above)`,
    how: "A new feature goes under its own heading with a picture, never under Fixes, also in a same-day release. Fix the notes, or rerun with --waive feature-notes=\"which of these the notes leave out, list as fixes or cover in one bullet, and why\"" } : null;
  return { lines, gap };
}

// yoke.is/changelog shows 50 entries a page, newest first, at /changelog?page=N, and a page past the
// last shows the last one again. An entry on a later page is still an entry, so every page is read,
// or a user-visible commit whose entry moved there reads as judged not user-facing. Reading stops at
// the first page whose entries were all on earlier pages (the repeat past the end, or a redirect back
// to one already read), so it needs no link to the next page. Every page must hold entries, and a page
// that doesn't answer 200 stops the gate: were the site to answer 404 past its end, the gate would
// stop on every release until this is changed, rather than read fewer pages than there are.
export async function readChangelog(get, maxPages = 200) {
  const pages = [], seen = new Set();
  for (let n = 1; n <= maxPages; n++) {
    const path = n === 1 ? "/changelog" : `/changelog?page=${n}`;
    const { status, body } = await get(path);
    if (status !== 200) throw new Error(`https://yoke.is${path}: HTTP ${status}`);
    const ids = entryIds(checkChangelogPage(body, `https://yoke.is${path}`));
    if (ids.every((id) => seen.has(id))) return pages.join("\n");
    for (const id of ids) seen.add(id);
    pages.push(body);
  }
  throw new Error(`${CHANGELOG_URL}: more than ${maxPages} pages`);
}

// Every commit changelog-sync has handled, as an entry or as a skip: { shas: [full sha, ...] }.
// Anything else is refused, so a broken answer never reads as "nothing handled" or as a pass.
export function readHandled(json) {
  const shas = json?.shas;
  if (!Array.isArray(shas) || !shas.every((s) => typeof s === "string" && /^[0-9a-f]{40}$/i.test(s))) {
    throw new Error(`${HANDLED_URL}: not a list of full commit shas`);
  }
  return new Set(shas.map((s) => s.toLowerCase()));
}

// The yoke-website commit yoke.is serves, from GET's answer for deployed-sha.txt. Anything but one
// full sha is refused: the gate can't say what is live without it.
export async function readDeployed(get) {
  const { status, body } = await get(DEPLOYED_PATH);
  if (status !== 200) throw new Error(`https://yoke.is${DEPLOYED_PATH}: HTTP ${status}`);
  const sha = body.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`https://yoke.is${DEPLOYED_PATH}: not a full commit sha`);
  return sha;
}

// The commit yoke-website's main is at, asked through `gh`. Refused unless it is LIVE or ahead of it:
// what yoke.is serves from outside main's history says nothing about the changes on main.
export function readSiteMain(gh, live) {
  const main = gh(["api", `repos/${SITE_REPO}/commits/main`, "--jq", ".sha"]).trim();
  if (main === live) return main;
  const both = `yoke.is serves ${SITE_REPO} at ${live}, and its main is at ${main}`;
  let status;
  try { status = gh(["api", `repos/${SITE_REPO}/compare/${live}...${main}`, "--jq", ".status"]).trim(); } catch (err) {
    throw new Error(`${both}: could not compare them: ${String(err.stderr || err.message).trim()}`);
  }
  if (status !== "ahead") throw new Error(`${both}: main must be ahead of what is deployed, but GitHub says it is "${status}"`);
  return main;
}

// The release the docs page says it covers, or null when it no longer says.
export function docsRelease(html) {
  return /current\s+release,\s+v(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)/.exec(html)?.[1] ?? null;
}

// The version release-local.sh builds and tags.
export function readRelease() {
  return JSON.parse(readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8")).version;
}

// The release's notes: FILE, or the ones in docs/releases/, or null when there are none there yet.
export function readNotes(file, release) {
  if (file) return readFileSync(file, "utf8");
  try { return readFileSync(new URL(`../../docs/releases/v${release}.md`, import.meta.url), "utf8"); } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

// Commits in RANGE (oldest last), with the files each touched.
export function readRange(git, range) {
  const raw = git(["log", "--no-merges", "--name-only", "--format=%x1e%H%x1f%s%x1f", range]);
  return raw.split("\x1e").filter((r) => r.trim()).map((r) => {
    const [sha, subject, files = ""] = r.split("\x1f");
    return { sha: sha.trim(), subject: subject.trim(), files: files.split("\n").map((f) => f.trim()).filter(Boolean) };
  });
}

// Commits in RANGE that change a production switch: the relay constants, or the YOKE_CLERK_*
// lines of the release build and the compiled-in Clerk settings. Oldest first, like the rest.
export const SWITCHES = [
  { pattern: "^pub const (DEFAULT|PRODUCTION|STAGING)_RELAY", paths: ["src-tauri/src/relay.rs"] },
  { pattern: "YOKE_CLERK_", paths: [".github/workflows/release.yml", "scripts/release-local.sh"] },
  { pattern: "option_env!", paths: ["src-tauri/src/auth.rs"] },
];
export function readSwitchCommits(git, range) {
  const found = new Map();
  for (const { pattern, paths } of SWITCHES) {
    const out = git(["log", "--no-merges", "--reverse", "--format=%H%x1f%cI%x1f%s", "-G", pattern, range, "--", ...paths]);
    for (const line of out.split("\n").filter(Boolean)) {
      const [sha, date, subject] = line.split("\x1f");
      found.set(sha, { sha, date, subject });
    }
  }
  return [...found.values()].sort((a, b) => a.date.localeCompare(b.date)).map(({ sha, subject }) => ({ sha, subject }));
}

// The relay a build of this source connects to by default, from relay.rs.
export function compiledRelay(source) {
  const value = (name) => source.match(new RegExp(`pub const ${name}: &str = ([^;]+);`))?.[1].trim();
  const relay = value("DEFAULT_RELAY");
  if (!relay) return null;
  return JSON.parse(relay.startsWith('"') ? relay : value(relay) ?? "null");
}

// The paths yoke.is sends to the production relay, from relay/wrangler.toml.
export function relayRoutes(toml) {
  const routes = [...toml.matchAll(/^[^#\n]*\bpattern = "yoke\.is(\/[^"]*)"/gm)].map((m) => m[1]);
  if (!routes.length) throw new Error("relay/wrangler.toml: no yoke.is routes in the format this gate reads");
  return routes;
}

// The path to ask for a route: its own, with a made-up id for the `*`. A message link gets two ids of
// the shape Yoke makes: with any other the relay answers a bare 404, just as the site does.
const PROBE_ULID = "0".repeat(26);
const probe = (route) => route === "/m/*" ? `/m/${PROBE_ULID}/${PROBE_ULID}` : route.replace("*", "release-gate");

// The ROUTES production doesn't send to the relay. yoke.is's site answers any path the relay has no
// route for, so a route is missing when it gets the same answer as a path no route covers. The
// status alone can't tell: the relay answers 404 too, for an id it doesn't know. GET answers
// { status, body } for a path, signed out.
export async function missingRelayRoutes(routes, get) {
  const ask = async (path) => {
    const { status, body } = await get(path);
    if (status === 429 || status >= 500) throw new Error(`https://yoke.is${path}: HTTP ${status}`);
    return `${status} ${body}`;
  };
  // Two such paths must get one answer: if it varied, no route would ever match it and all would pass.
  const control = async (path) => {
    const [answer, again] = await Promise.all([ask(path), ask(`${path}-2`)]);
    if (!answer.startsWith("404 ")) throw new Error(`https://yoke.is${path}: expected the site's 404, got HTTP ${answer.slice(0, 3)}`);
    if (answer !== again) throw new Error(`https://yoke.is${path}: the site's 404 differs from path to path, so a missing route can't be told`);
    return answer;
  };
  const [api, page] = await Promise.all([control("/api/release-gate"), control("/release-gate")]);
  const answers = await Promise.all(routes.map((r) => ask(probe(r))));
  return routes.filter((r, i) => answers[i] === (r.startsWith("/api/") ? api : page));
}

// What a pull request's text says it must ship with: for each line of its own starting `Release needs
// this with`, the number of the yoke-is/yoke pull request it names, or null for anything else. It may be
// a list item, a checkbox or a heading, in bold or italics. A line in a quote, a code block or an HTML
// comment doesn't count.
export function neededWith(text) {
  const found = [];
  let fence = "", comment = "";
  for (const line of text.split(/\r?\n/)) {
    const [, marks, info] = /^\s*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (fence) {
      if (line.trim().startsWith(fence) && !line.trim().replaceAll(fence[0], "")) fence = "";
    } else if (comment) {
      // One that began inside a paragraph ends with it: unclosed, GitHub shows it as plain text.
      if (line.includes("-->") || (comment === "inline" && !line.trim())) comment = "";
    } else if (marks && !(marks[0] === "`" && info.includes("`"))) fence = marks;
    else if (/<!--(?!.*-->)/.test(line.replace(/`[^`]*`/g, ""))) comment = /^\s*<!--/.test(line) ? "block" : "inline";
    else {
      const rest = /^ {0,3}(?:(?:[-*+]|\d+[.)]|#{1,6}|\[[ x]\]) {1,4})*[*_]*Release\s+needs\s+this\s+with(?![a-z0-9])(.*)$/i.exec(line)?.[1];
      if (rest !== undefined) found.push(Number(/^[\s*_]*yoke-is\/yoke#(\d{1,9})[\s*_]*$/i.exec(rest)?.[1] ?? 0) || null);
    }
  }
  return found;
}

// Every pull request of REPO, open or not: with only the open ones, one that closed while the pages were
// read would move another off the page about to be read. `gh` fails when any page does, and one cut off
// at its time limit fails too, so a partial list is never used. 3,752 took 17 s on 2026-12-29.
const PULLS_MS = 300_000;
export function readPulls(gh, repo) {
  let out;
  try { out = gh(["api", "--paginate", `repos/${repo}/pulls?state=all&per_page=100`,
    "--jq", ".[] | {number, open: (.state == \"open\"), mergedAt: .merged_at, sha: .merge_commit_sha, author: .user.login, text: (.body // \"\")}"], PULLS_MS); } catch (err) {
    if (err.code !== "ETIMEDOUT") throw err;
    throw new Error(`reading the pull requests of ${repo} took over ${PULLS_MS / 60_000} minutes. No --waive skips this: run the gate again on a faster connection, or raise PULLS_MS in scripts/ci/release-gate.mjs`);
  }
  const pulls = out.split("\n").filter(Boolean).map((l) => ({ repo, ...JSON.parse(l) }));
  if (!pulls.length) throw new Error(`${repo}: GitHub listed no pull requests`);
  return pulls;
}

// Whether LOGIN can write to REPO. GitHub answers 404 for an account that is gone.
export function canWrite(gh, repo, login) {
  if (!login) return false;
  try { return ["admin", "write"].includes(gh(["api", `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, "--jq", ".permission"]).trim()); } catch (err) {
    if (/HTTP 404/.test(String(err.stderr))) return false;
    throw new Error(`could not check who can write to ${repo}: ${String(err.stderr || err.message).trim()}`);
  }
}

// The gaps left by pull requests that must ship with one already in the release. PULLS are both
// repositories', `head` is when the released commit was made, `released` tells whether a sha is in it, and
// `live` whether a yoke-website sha is on yoke.is. Anyone can open a pull request, so the line counts only
// from an author who can write to its repository, and nothing else of its text reaches the report.
export async function releaseNeeds({ pulls, head, released, live, writes }) {
  const app = new Map(pulls.filter((p) => p.repo === APP_REPO).map((p) => [p.number, p]));
  // By its date too: the commits up to #1417 were rewritten, so main no longer has the ones GitHub names.
  const shipped = (p) => p.mergedAt && (released(p.sha) || Date.parse(p.mergedAt) <= Date.parse(head));
  const gaps = [];
  for (const p of pulls) {
    const id = `${p.repo}#${p.number}`, inApp = p.repo === APP_REPO, named = [...new Set(neededWith(p.text))];
    const known = named.filter((n) => app.has(n) && !(inApp && n === p.number)), held = known.filter((n) => shipped(app.get(n)));
    const why = held.map((n) => `${APP_REPO}#${n} is in the release and must ship with ${id}`);
    if (known.length < named.length) why.push(`${id} has a "Release needs this with" line that names no other pull request of ${APP_REPO}`);
    if (!why.length || (p.mergedAt && await (inApp ? released : live)(p.sha))) continue;
    const trusted = writes(p.repo, p.author), closed = !p.open && !p.mergedAt;
    if (!trusted && !p.open) continue;
    const now = !trusted ? "that doesn't count, as its author can't write to the repository" : closed ? "it was closed without merging, so check that nothing is missing"
      : p.open ? "it is still open" : `it is merged, but not ${inApp ? "in the commit being released" : "live on yoke.is"}`;
    gaps.push({ key: `needs:${id}`, strict: trusted && !closed, what: `${why.join("; ")}; ${now}`,
      how: `Ship ${id} first or correct its line, or rerun with --waive needs:${id}="why this release can go without it"` });
  }
  return gaps;
}

// Parses --waive KEY=REASON values; a waiver needs a reason.
export function parseWaivers(values) {
  const waivers = new Map();
  for (const v of values) {
    const i = v.indexOf("=");
    const key = i > 0 ? v.slice(0, i).trim() : "", reason = i > 0 ? v.slice(i + 1).trim() : "";
    if (!key || !reason) throw new Error(`--waive needs KEY=REASON, got "${v}"`);
    waivers.set(key, reason);
  }
  return waivers;
}

// The decision, from facts already gathered. Returns the gaps (each covered by a waiver, a
// warning, or blocking), the report text, and whether the release is blocked.
export function evaluate({ since, release, siteLive, siteMain, docsRelease: covers, commits, docsCommits, featuresExists, featuresCommits, changelogHtml, changelogStrict, changelogHandled = new Set(), relay = null, switchCommits = [], switchVars = [], missingRoutes = [], changeTypes = new Map(), notes = null, needs = [], waivers = new Map() }) {
  const visible = commits.filter((c) => !choreReason(c));
  const switched = switchCommits.length + switchVars.length;
  const switches = [`Production switches changed since ${since} (${switched}):`,
    `  Relay compiled in: ${relay ?? "UNKNOWN: DEFAULT_RELAY not found in src-tauri/src/relay.rs"}`,
    ...switchCommits.map((c) => `  ${c.sha.slice(0, 7)} ${c.subject}`),
    ...switchVars.map((v) => `  repository variable ${v.name} updated ${v.updatedAt}`), ""];
  const gaps = [...needs];
  if (switched) gaps.push({ key: "switches", strict: true, what: "this release changes where the app connects or signs in (listed above)",
    how: "Check each against the release's scope, then rerun with --waive switches=\"in scope: what you checked\"" });
  if (!visible.length) {
    for (const g of gaps) g.state = waivers.has(g.key) ? "waived" : g.strict ? "blocking" : "warning";
    const blocked = gaps.some((g) => g.state === "blocking");
    const report = [`Release gate: changes since ${since}`, "", "User-visible commits (0):", "  none", "",
      "Nothing for the docs, the Features page or the changelog to catch up with.", "", ...switches,
      ...gapLines(gaps, waivers), "", blocked ? "RELEASE BLOCKED by the gaps above." : "Release gate passed."].join("\n");
    return { gaps, blocked, report };
  }
  // A change that is merged but not deployed closes no gap, so each of the site's gaps says so.
  const undeployed = siteLive !== siteMain;
  const siteGap = (key, what) => gaps.push({ key, what, strict: true, ...(undeployed && {
    how: `If the fix is already merged to ${SITE_REPO}, deploy it to yoke.is. Otherwise fix it, or rerun with --waive ${key}="why this release needs none"` }) });
  if (!docsCommits.length) siteGap("docs", `no docs change live on yoke.is since ${since}`);
  if (covers !== release) siteGap("docs-release", covers
    ? `yoke.is/docs says it covers v${covers}, but this release is v${release}`
    : "yoke.is/docs no longer says which release it covers (\"These docs cover the current release, vX.Y.Z\")");
  if (featuresExists && !featuresCommits.length) siteGap("features", `no Features page change live on yoke.is since ${since}`);
  if (missingRoutes.length) gaps.push({ key: "relay-routes", strict: true, what: `the relay live on yoke.is lacks ${missingRoutes.join(", ")}`,
    how: "Deploy the relay to production first, or rerun with --waive relay-routes=\"why this release doesn't need them\"" });
  const skipped = [];
  for (const c of visible) {
    const short = c.sha.slice(0, 7);
    if (changelogHtml.includes(entryId(short))) continue;
    if (changelogHandled.has(c.sha.toLowerCase())) skipped.push(c);
    else gaps.push({ key: `changelog:${short}`, what: `no entry on yoke.is/changelog for "${c.subject}"`, strict: changelogStrict });
  }
  const noted = featureNotes({ release, visible, changeTypes, notes });
  if (noted.gap) gaps.push(noted.gap);
  for (const g of gaps) g.state = waivers.has(g.key) ? "waived" : g.strict ? "blocking" : "warning";

  const lines = [`Release gate: changes since ${since}`, ""];
  lines.push(`User-visible commits (${visible.length}):`, ...(visible.length ? visible.map((c) => `  ${c.sha.slice(0, 7)} ${c.subject}`) : ["  none"]), "");
  lines.push(`yoke.is serves ${SITE_REPO} at ${siteLive.slice(0, 7)}${undeployed ? `. Its main is at ${siteMain.slice(0, 7)}, which isn't deployed: what is only there doesn't count below` : ", its main"}`, "");
  lines.push(`Docs changes live on yoke.is (${docsCommits.length}):`, ...(docsCommits.length ? docsCommits.map((c) => `  ${c}`) : ["  none"]), "");
  lines.push(`Docs page: says it covers ${covers ? `v${covers}` : "no release"}; this release is v${release}`, "");
  if (featuresExists) lines.push(`Features page changes live on yoke.is (${featuresCommits.length}):`, ...(featuresCommits.length ? featuresCommits.map((c) => `  ${c}`) : ["  none"]), "");
  else lines.push(`Features page: NOT CHECKED: yoke.is doesn't have public/features.html yet`, "");
  lines.push(`Changelog: ${changelogStrict ? "checked strictly (changelog-sync's last run on main succeeded)" : "WARNING ONLY: changelog-sync's last run on main did not succeed, so missing entries can't be expected"}`, "");
  if (skipped.length) lines.push(`Judged not user-facing by changelog-sync (${skipped.length}):`, ...skipped.map((c) => `  ${c.sha.slice(0, 7)} ${c.subject}`), "");
  lines.push(...noted.lines);
  lines.push(`Relay routes live on yoke.is: ${missingRoutes.length ? `MISSING ${missingRoutes.join(", ")}` : "all of relay/wrangler.toml's"}`, "");
  lines.push(...switches, ...gapLines(gaps, waivers));
  const blocked = gaps.some((g) => g.state === "blocking");
  lines.push("", blocked ? "RELEASE BLOCKED by the gaps above." : "Release gate passed.");
  return { gaps, blocked, report: lines.join("\n") };
}

// The feature-notes check alone. A user-visible commit with no entry yet has no label, so the report counts those.
export function evaluateNotes({ since, release, commits, changeTypes, notes, waivers = new Map() }) {
  const visible = commits.filter((c) => !choreReason(c));
  const { lines, gap } = featureNotes({ release, visible, changeTypes, notes });
  const gaps = gap ? [{ ...gap, state: waivers.has(gap.key) ? "waived" : "blocking" }] : [];
  const blocked = gaps.some((g) => g.state === "blocking");
  const unlabelled = visible.filter((c) => !changeTypes.has(c.sha.slice(0, 7))).length;
  const report = [`Release notes check: changes since ${since}`, "", ...lines,
    `User-visible commits with no changelog entry, so no label: ${unlabelled}`, "", ...gapLines(gaps, waivers), "",
    blocked ? "RELEASE NOTES BLOCKED by the gap above." : "Release notes check passed."].join("\n");
  return { gaps, blocked, report };
}

function gapLines(gaps, waivers) {
  const lines = [gaps.length ? "Gaps:" : "Gaps: none"];
  for (const g of gaps) {
    if (g.state === "waived") lines.push(`  WAIVED   ${g.key}: ${g.what}. Reason: ${waivers.get(g.key)}`);
    else if (g.state === "warning") lines.push(`  WARNING  ${g.key}: ${g.what}`);
    else lines.push(`  BLOCKING ${g.key}: ${g.what}. ${g.how ?? `Fix it, or rerun with --waive ${g.key}="why this release needs none"`}`);
  }
  for (const k of waivers.keys()) if (!gaps.some((g) => g.key === k)) lines.push(`  (unused waiver ${k}: no such gap)`);
  return lines;
}

// ---- Gathering the facts ----------------------------------------------------------------------------------

export const run = (cmd, args, timeout = 60_000) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout });
const gh = (args, timeout) => run("gh", args, timeout);

// The site's commits in SHA's history since DATE touching any of PATHS, as "sha7 subject", newest first,
// asked through `gh` (gh's arguments in, its output out). A commit with no parent, the copy that
// started the repository, isn't counted.
export function readSiteCommits(gh, sha, since, paths) {
  const seen = new Map();
  for (const p of paths) {
    const out = gh(["api", "--paginate", `repos/${SITE_REPO}/commits?sha=${sha}&since=${encodeURIComponent(since)}&path=${encodeURIComponent(p)}&per_page=100`,
      "--jq", '.[] | "\\(.sha[0:7]) \\(.parents | length) \\(.commit.committer.date) \\(.commit.message | split("\\n")[0])"']);
    for (const line of out.split("\n").filter(Boolean)) {
      const [sha, parents, date, ...subject] = line.split(" ");
      if (parents === "0") continue;
      seen.set(sha, { date, text: `${sha} ${subject.join(" ")}` });
    }
  }
  return [...seen.values()].sort((a, b) => b.date.localeCompare(a.date)).map((c) => c.text);
}

// Whether the site's commit SHA is part of LIVE, the one yoke.is serves.
export const inSite = (gh, sha, live) => ["ahead", "identical"].includes(gh(["api", `repos/${SITE_REPO}/compare/${sha}...${live}`, "--jq", ".status"]).trim());

// A file of the site at SHA, or null when it isn't there.
function siteFile(sha, path) {
  try { return gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${SITE_REPO}/contents/${path}?ref=${sha}`]); } catch (err) {
    if (/HTTP 404/.test(String(err.stderr))) return null;
    throw new Error(`could not read ${path} on ${SITE_REPO}: ${String(err.stderr || err.message).trim()}`);
  }
}

function featuresOnSite(sha) {
  try { gh(["api", `repos/${SITE_REPO}/contents/public/features.html?ref=${sha}`, "--jq", ".path"]); return true; } catch (err) {
    if (/HTTP 404/.test(String(err.stderr))) return false;
    throw new Error(`could not check for the Features page: ${String(err.stderr || err.message).trim()}`);
  }
}

function changelogSyncGreen() {
  const out = gh(["run", "list", "-R", APP_REPO, "-w", "changelog-sync.yml", "-b", "main", "-s", "completed", "-L", "1", "--json", "conclusion", "--jq", ".[0].conclusion // \"\""]);
  return out.trim() === "success";
}

async function fetchJson(url) {
  let res;
  try {
    res = await fetch(url, { headers: { "user-agent": "yoke-release-gate" }, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new Error(`${url}: ${err.name === "TimeoutError" ? "no response within 30 s" : err.cause?.code ?? err.cause?.message ?? err.message}`);
  }
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  try { return await res.json(); } catch { throw new Error(`${url}: not JSON`); }
}

async function getYoke(path, redirect = "manual") {
  const url = `https://yoke.is${path}`;
  try {
    const res = await fetch(url, { headers: { "user-agent": "yoke-release-gate" }, redirect, signal: AbortSignal.timeout(30_000) });
    return { status: res.status, body: await res.text() };
  } catch (err) {
    throw new Error(`${url}: ${err.name === "TimeoutError" ? "no response within 30 s" : err.cause?.code ?? err.cause?.message ?? err.message}`);
  }
}

function readNeeds(git) {
  const inHead = new Set(git(["rev-list", "HEAD"]).split("\n"));
  return releaseNeeds({ pulls: [APP_REPO, SITE_REPO].flatMap((repo) => readPulls(gh, repo)), head: git(["log", "-1", "--format=%cI", "HEAD"]).trim(),
    released: (sha) => inHead.has(sha), live: async (sha) => inSite(gh, sha, await readDeployed(getYoke)), writes: (repo, login) => canWrite(gh, repo, login) });
}

async function main(argv) {
  let since = "", log = "", notesFile = "", notesOnly = false;
  const waiveArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === "--since" && v) { since = v; i++; } else if (a === "--log" && v) { log = v; i++; } else if (a === "--notes" && v) { notesFile = v; i++; } else if (a === "--notes-only") notesOnly = true; else if (a === "--waive" && v) { waiveArgs.push(v); i++; } else throw new Error(`usage: release-gate.mjs [--since TAG] [--log FILE] [--notes FILE] [--notes-only] [--waive KEY=REASON]...`);
  }
  const waivers = parseWaivers(waiveArgs);
  const git = (args) => run("git", args);
  since ||= git(["describe", "--tags", "--abbrev=0", "--match", "v*"]).trim();
  const sinceDate = git(["log", "-1", "--format=%cI", since]).trim();
  const commits = readRange(git, `${since}..HEAD`);
  const release = readRelease();
  const notes = readNotes(notesFile, release);
  const finish = (result) => {
    console.log(result.report);
    if (log) writeFileSync(log, result.report + "\n");
    return result.blocked ? 1 : 0;
  };
  // The changelog follows redirects, as a browser would; the relay-routes check reads them as answers.
  const readPages = () => readChangelog((path) => getYoke(path, "follow"));
  if (notesOnly) return finish(evaluateNotes({ since, release, commits, notes, waivers, changeTypes: readChangeTypes(await readPages()) }));
  const switchFacts = {
    relay: compiledRelay(readFileSync(new URL("../../src-tauri/src/relay.rs", import.meta.url), "utf8")),
    switchCommits: readSwitchCommits(git, `${since}..HEAD`),
    switchVars: JSON.parse(gh(["variable", "list", "--repo", APP_REPO, "--json", "name,updatedAt"]))
      .filter((v) => v.name.startsWith("YOKE_CLERK_") && Date.parse(v.updatedAt) > Date.parse(sinceDate))
      .sort((a, b) => a.name.localeCompare(b.name)),
    needs: await readNeeds(git),
  };
  // With nothing user-visible there is nothing to look up on the site, so a release of chores
  // doesn't depend on yoke.is or the site repo answering.
  if (!commits.some((c) => !choreReason(c))) {
    return finish(evaluate({ since, commits, waivers, ...switchFacts }));
  }
  const changelogHtml = await readPages();
  const changelogHandled = readHandled(await fetchJson(HANDLED_URL));
  const siteLive = await readDeployed(getYoke);
  const siteMain = readSiteMain(gh, siteLive);
  const featuresExists = featuresOnSite(siteLive);
  return finish(evaluate({
    since, commits, waivers, siteLive, siteMain, featuresExists, ...switchFacts,
    release, notes,
    // A docs page that moved names no release: a gap, not a crash.
    docsRelease: docsRelease(siteFile(siteLive, DOCS_PAGE) ?? ""),
    docsCommits: readSiteCommits(gh, siteLive, sinceDate, DOCS_PATHS),
    featuresCommits: featuresExists ? readSiteCommits(gh, siteLive, sinceDate, FEATURES_PATHS) : [],
    changelogHtml,
    changeTypes: readChangeTypes(changelogHtml),
    changelogHandled,
    changelogStrict: changelogSyncGreen(),
    missingRoutes: await missingRelayRoutes(relayRoutes(readFileSync(new URL("../../relay/wrangler.toml", import.meta.url), "utf8")), getYoke),
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error(`release gate: could not run, so the release is blocked: ${err.message}`);
    process.exit(1);
  });
}
