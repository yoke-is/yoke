#!/usr/bin/env node
// Writes yoke.is/changelog: one plain-language entry per user-facing commit on main, the way Founder
// Festival's scripts/build-changelog.ts does. Commits yoke.is already has (as an entry or a skip) are left
// out before any model call, so a push with nothing new is a fast no-op. Chores, CI, docs, version bumps
// and commits that touch no product files are recorded as skips without a model call; the rest go to
// Claude Haiku in batches, which writes an entry or judges the commit not user-facing.
//
//   node scripts/changelog/build-changelog.mjs [--limit 40] [--backfill] [--check] [--only "SHA SHA ..."]
//
// The model runs through headless Claude Code (`claude -p`) on a Claude subscription, not an API key:
// in CI from CLAUDE_CODE_OAUTH_TOKEN (minted with `claude setup-token`), locally from the CLI's own login.
// Env: CHANGELOG_TOKEN (yoke.is's /api/changelog), CHANGELOG_URL (default https://yoke.is), CLAUDE_BIN
// (default `claude`), GH_TOKEN (reads pull requests' descriptions; without it GitHub allows few reads an hour).
// Entries for commits more than 3 days old are stored as already emailed, so history never reaches
// subscribers as news; --backfill stores every entry that way.
// --check makes no model call: it fails if a commit older than 2 hours is neither an entry nor a skip.
// --only curates just the named commits (full shas), however far back, instead of the newest 600: for
// rewriting entries deleted from yoke.is. Commits yoke.is still has are left alone, as on any run.

import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { upgradeNotice } from "./release-copy.mjs";

export const MODEL = "claude-haiku-5-5";
const BATCH = 8;
const POST_MAX = 100;
// Longer than any description so far: a note that nothing uses the code yet can come last.
const TEXT_MAX = 10_000;
const SCAN = 600;
const CHECK_GRACE_MS = 2 * 60 * 60 * 1000;
// A commit older than this when first written up is history, not news: stored as already emailed.
const NEWS_MS = 3 * 24 * 60 * 60 * 1000;
// At most this many entries are emailed from one run (newest first); the rest are stored as history.
const NEWS_PER_RUN = 10;

// The areas yoke.is knows (src/changelog-taxonomy.js there); it drops any other slug.
export const CATEGORIES = ["chat", "voice", "board", "agents", "help", "accounts", "setup", "updates", "teams", "design", "performance", "security"];

export const SYSTEM = `You write the PUBLIC changelog for "Yoke", a Mac app where a team of people and a team of AI coding agents work together on the same projects: chat and voice with a Concierge agent, a Board of tasks, agents running on this Mac or others, Help and support. Turn raw git commits into short, human, benefit-oriented entries a non-engineer can read.

Output ONLY a JSON array, one object per commit, SAME order as given:
{ "commit": "<sha>", "title": string, "summary": string, "bullets": string[], "changeType": "feature"|"enhancement"|"bug_fix", "categories": string[] }

OR, if a commit is NOT user-facing (an internal refactor, test, lint, tooling, or process change with no effect anyone using Yoke would notice), output ONLY:
{ "commit": "<sha>", "skip": true }
Skip only when there is genuinely nothing a user would notice.

- title: a short, plain-English headline about the user benefit (NOT the raw commit subject).
- summary: 1-2 sentences on WHAT shipped and WHY it matters.
- bullets: 0-4 short specifics (may be empty).
- changeType: "feature" (new capability), "enhancement" (improves existing), or "bug_fix".
- categories: a subset of EXACTLY these slugs: ${JSON.stringify(CATEGORIES)}. Pick 1-3.

HARD RULES (never violate):
1. NO PII. Never include a specific person's name, email, company, or handle, not even ones in the commit. Say "a user", "someone".
2. NO secrets, credentials, keys, environment variable names, file paths, or infrastructure detail.
3. NO ticket or bead IDs, PR numbers, or code symbols. Be honest and specific about the capability, but legible to a non-engineer.
4. NO operational rollout or coordinated upgrade instructions. Describe a product benefit, never tell everyone in a room to update or upgrade together. If coordination is the only change, skip the commit.
5. Call the agents' runtime the swarm: say "swarm", never "kitchen", even when the commit says kitchen.
6. ONLY what people have now. When the body or the description says nothing changes for people yet (nothing in the app calls or uses the code, or it is only groundwork), skip the commit, however useful the feature will be. If only part of it is unused, write about the rest and leave that part out. A finished feature that says it needs another pull request or a server update first still gets its entry: that has usually landed since.`;

// FF writes entries only for conventional "feat/fix/…" subjects. Yoke's subjects are plain English, so the
// same cut is made on what a commit is: a chore by its subject, or a change to no product file.
// Markdown counts as non-product only at the top level: src-tauri/preamble/*.md ships in the app.
const CHORE_SUBJECT = /^(chore|ci|docs?|tests?)(\(.*\))?!?:|^release v?\d+\.\d+\.\d+|^bump /i;
const NON_PRODUCT = [/^\.github\//, /^docs\//, /^PRD\//, /^evidence\//, /^\.beads\//, /^\.claude\//, /^scripts\/(ci|tests|changelog)\//, /^[^/]+\.md$/i, /(^|\/)[^/]*\.test\.[cm]?[jt]sx?$/, /^src-tauri\/tests\//, /^LICENSE/];
export function choreReason(c) {
  if (CHORE_SUBJECT.test(c.subject)) return /^release /i.test(c.subject) ? "version bump" : "chore";
  if (c.files.length && c.files.every((f) => NON_PRODUCT.some((re) => re.test(f)))) return "no product files";
  return null;
}

export function readCommits(git, limit = SCAN, only = []) {
  const which = only.length ? ["--no-walk=unsorted", ...only] : [`-n${limit}`];
  const raw = git(["log", "--no-merges", ...which, "--name-only", "--format=%x1e%H%x1f%cI%x1f%s%x1f%b%x1f"]);
  return raw.split("\x1e").filter((r) => r.trim()).map((r) => {
    const [sha, date, subject, body, files = ""] = r.split("\x1f");
    return {
      sha: sha.trim(), date: date.trim(), subject: subject.trim(), body: body.trim(),
      pr: Number((subject.match(/\(#(\d+)\)\s*$/) || [])[1]) || null,
      files: files.split("\n").map((f) => f.trim()).filter(Boolean),
    };
  });
}

// The shas after --only, as full 40-hex shas; none when --only isn't given.
export function onlyShas(argv) {
  const i = argv.indexOf("--only");
  if (i < 0) return [];
  const shas = (argv[i + 1] ?? "").split(/[\s,]+/).filter(Boolean);
  if (!shas.length || shas.some((x) => !/^[0-9a-f]{40}$/.test(x))) throw new Error("--only needs full 40-character commit shas, separated by spaces or commas");
  return shas;
}

const oneLine = (text) => text.slice(0, TEXT_MAX).replace(/\s+/g, " ");
export function prompt(batch) {
  return "Write one entry per commit:\n\n" + batch.map((c, i) =>
    `${i + 1}. commit ${c.sha.slice(0, 10)}\nsubject: ${c.subject}\nbody: ${oneLine(c.body)}\nfiles: ${c.files.slice(0, 25).join(", ")}${c.description ? `\ndescription: ${oneLine(c.description)}` : ""}`).join("\n\n");
}

// The commits with their pull requests' descriptions, which often say what a squash merge's body doesn't: that
// nothing uses the code yet. One that can't be read leaves its commit as it was, with a warning.
export async function withDescriptions(batch, { token = process.env.GH_TOKEN, fetcher = fetch, warn = (m) => console.log(`::warning::${m}`) } = {}) {
  return Promise.all(batch.map(async (c) => {
    if (!c.pr) return c;
    try {
      const res = await fetcher(`https://api.github.com/repos/yoke-is/yoke/pulls/${c.pr}`, {
        headers: { accept: "application/vnd.github+json", "user-agent": "yoke-changelog-sync", ...(token && { authorization: `Bearer ${token}` }) },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { ...c, description: String((await res.json()).body ?? "").trim() };
    } catch (err) {
      warn(`${c.sha.slice(0, 10)}: its pull request's description wasn't read (${err.message}); written from the commit alone.`);
      return c;
    }
  }));
}

// What the model wrote is published and emailed, so anything that looks like personal or internal
// detail keeps an entry out, whatever the prompt said. The commit is tried again on the next run.
const LEAKS = [
  [/[\w.+-]+@[\w-]+\.[\w.]+/, "an email address"],
  [/\b(sk|pk|rk|ghp|gho|ghs|xox[abp])[-_][\w-]{8,}/i, "a key"],
  [/\b[0-9a-f]{16,}\b/i, "a long hex string"],
  // A token mixes upper case, lower case and digits; hyphenated or slash-joined words don't.
  [/(?=[A-Za-z0-9+/_]*\d)(?=[A-Za-z0-9+/_]*[a-z])(?=[A-Za-z0-9+/_]*[A-Z])[A-Za-z0-9+/_]{32,}/, "a long token"],
  [/(^|[\s(`'"])(\.{0,2}\/)?[\w.-]+\/[\w.-]+\.(ts|tsx|js|mjs|rs|sh|json|toml|yml|md|css|html)\b/, "a file path"],
  [/(^|\s)#\d+\b|\bPR ?\d+\b/i, "a PR number"],
  // Readers know the agents' runtime as the swarm; "kitchen" is only the CLI's name. A commit the model
  // can only describe as a kitchen change stays held, and its warning shows on every run.
  [/kitchen/i, "the word kitchen"],
  [/\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{40,}\b/, "a long token"],
];
// Bead ids can look like words (yoke-dqq, yoke-app). One with a digit or a child number is held wherever
// it came from; one of letters only is held when a commit in the batch cites it the way Yoke's commits do,
// in parentheses: "(yoke-dqq)", "(yoke-xlr.9, .11)". Ids anywhere else (prose, file names) are left to the
// prompt, so words like "yoke-desktop" or "yoke-server.ts" never hold an entry.
const BEAD_ID = /\b(?:yoke|bd)-[a-z0-9]{2,8}(?:\.\d+)*\b/gi;
const SURE_BEAD_ID = /\b(?:yoke|bd)-(?:[a-z0-9]{2,8}\.\d+|(?=[a-z]*\d)(?=[0-9]*[a-z])[a-z0-9]{3,8})\b/i;
export const beadIds = (batch) => new Set(batch
  .flatMap((c) => `${c.subject}\n${c.body}`.match(/\([^()]*\)/g) ?? [])
  .flatMap((cite) => cite.match(BEAD_ID) ?? [])
  .map((id) => id.toLowerCase()));
export function leak(entry, ids = new Set()) {
  const text = [entry.title, entry.summary, ...entry.bullets].join("\n");
  const found = LEAKS.find(([re]) => re.test(text))?.[1];
  if (found) return found;
  if (SURE_BEAD_ID.test(text) || (text.match(BEAD_ID) ?? []).some((id) => ids.has(id.toLowerCase()))) return "a bead id";
  return null;
}

// The model's reply as entries for yoke.is and commits it judged not user-facing. A reply item that
// matches no commit in the batch is dropped, so that commit is tried again on the next run.
export function partition(text, batch) {
  const arr = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1));
  const entries = [], skipped = [], held = [], ids = beadIds(batch);
  for (const e of Array.isArray(arr) ? arr : []) {
    if (!e || typeof e.commit !== "string" || !e.commit) continue;
    const id = e.commit.trim().toLowerCase();
    const c = id.length >= 7 && batch.find((b) => b.sha.startsWith(id) || id.startsWith(b.sha.slice(0, 10)));
    if (!c || entries.some((x) => x.sha === c.sha) || skipped.some((x) => x.sha === c.sha)) continue;
    if (e.skip || typeof e.title !== "string" || !e.title.trim()) { skipped.push({ sha: c.sha, reason: "not user-facing" }); continue; }
    const entry = {
      sha: c.sha, pr: c.pr, shippedAt: c.date, title: e.title.trim(), summary: String(e.summary ?? "").trim(),
      bullets: (Array.isArray(e.bullets) ? e.bullets : []).filter((b) => typeof b === "string").slice(0, 4),
      changeType: ["feature", "enhancement", "bug_fix"].includes(e.changeType) ? e.changeType : "enhancement",
      categories: (Array.isArray(e.categories) ? e.categories : []).filter((s) => CATEGORIES.includes(s)).slice(0, 3),
    };
    const why = leak(entry, ids) || ([entry.title, entry.summary, ...entry.bullets].some(upgradeNotice) ? "an operational upgrade notice" : null);
    if (why) { held.push({ sha: c.sha, why }); continue; }
    entries.push(entry);
  }
  return { entries, skipped, held };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs a command in an empty folder of its own, which goes when the command ends or this process exits.
// `error` is only for a command that didn't run to its end; one that did has its exit status.
export function runInEmptyFolder(bin, args, { input, env, timeout = 300_000 }) {
  const cwd = mkdtempSync(join(tmpdir(), "changelog-curator-"));
  return new Promise((resolve) => {
    let child, late = false;
    const clear = () => {
      child?.kill();
      // A folder that can't be removed is no reason to lose the entries.
      try { rmSync(cwd, { recursive: true, force: true }); } catch (err) { console.warn(`Left ${cwd} behind: ${err.message}`); }
    };
    process.once("exit", clear);
    child = execFile(bin, args, { cwd, env, encoding: "utf8", maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      clearTimeout(timer);
      process.off("exit", clear);
      clear();
      const ran = !late && (!err || typeof err.code === "number");
      const error = ran ? null : late ? new Error(`no answer after ${timeout / 1000} s`) : typeof err.code === "string" ? err : new Error(`ended by ${err.signal}`);
      resolve({ status: ran ? err?.code ?? 0 : null, error, stdout, stderr });
    });
    // Its own timer: told to stop, a command can still exit with a status, even 0, which hides that it was late.
    // Its output is closed too, or a process it started could hold that open and keep this waiting.
    const timer = setTimeout(() => { late = true; child.stdout.destroy(); child.stderr.destroy(); child.kill(); }, timeout);
    // A command that ends before it has read its input breaks the pipe; its own exit says why.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// Headless Claude Code with no tools, settings or MCP, in an empty folder so no CLAUDE.md shapes the copy.
// API-key variables are removed so the subscription (CLAUDE_CODE_OAUTH_TOKEN, or the CLI's own login) is
// what's billed, and yoke.is's and GitHub's tokens never reach the model's process.
async function runCli(batch) {
  const env = { ...process.env };
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_API", "ANTHROPIC_AUTH_TOKEN", "CHANGELOG_TOKEN", "GH_TOKEN"]) delete env[k];
  const res = await runInEmptyFolder(process.env.CLAUDE_BIN || "claude", ["-p", "--model", MODEL, "--output-format", "json", "--system-prompt", SYSTEM,
    "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--mcp-config", '{"mcpServers":{}}', "--strict-mcp-config", "--tools", ""],
  { input: prompt(batch), env });
  // With --output-format json the CLI reports most failures (an expired token, a usage limit) as the JSON's
  // result, so that is quoted when there is one, else whatever it printed.
  let out = null;
  try { out = JSON.parse(res.stdout); } catch {}
  const said = `${out?.result ?? res.stdout ?? ""} ${res.stderr ?? ""}`.trim().slice(0, 300);
  if (res.error || res.status !== 0) throw new Error(`claude: ${res.error?.message ?? `exit ${res.status}`}${said ? `: ${said}` : ""}`);
  if (!out) throw new Error(`claude: output isn't JSON: ${said}`);
  if (out.is_error) throw new Error(`claude: ${said}`);
  return String(out.result);
}

// Failures a retry minutes later can't fix: a bad or expired token, or a usage limit that resets in hours.
const LASTING = /\b401\b|authenticat|oauth|usage limit|hit your ((weekly|daily|session|opus) )?limit/i;

// A subscription has rate limits and brief outages, so a failed call is tried up to 3 times, unless it
// failed for a lasting reason.
export async function callCli(batch, { wait = sleep } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runCli(batch);
    } catch (err) {
      if (attempt >= 3 || LASTING.test(err.message)) throw err;
      await wait(15_000 * attempt);
    }
  }
}

// The model's reply for one batch: what main() gives sync().
export const curate = async (batch, options) => callCli(await withDescriptions(batch, options));

const site = () => (process.env.CHANGELOG_URL || "https://yoke.is").replace(/\/$/, "");
const auth = () => ({ authorization: `Bearer ${process.env.CHANGELOG_TOKEN}`, "user-agent": "yoke-changelog-sync" });

async function knownShas() {
  const res = await fetch(`${site()}/api/changelog/known`, { headers: auth() });
  if (!res.ok) throw new Error(`yoke.is known: HTTP ${res.status}`);
  const { shas } = await res.json();
  if (!Array.isArray(shas)) throw new Error("yoke.is known: no shas in the reply");
  return new Set(shas);
}

// Posts in chunks yoke.is accepts. Refused items are reported and fail the run.
export function chunks(entries, skipped, size = POST_MAX) {
  const items = [...entries.map((e) => ["entries", e]), ...skipped.map((s) => ["skipped", s])];
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    const part = { entries: [], skipped: [] };
    for (const [kind, v] of items.slice(i, i + size)) part[kind].push(v);
    out.push(part);
  }
  return out;
}

async function post(part) {
  const res = await fetch(`${site()}/api/changelog/entries`, {
    method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(part),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`yoke.is entries: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body.inserted ?? 0;
}

// Commits older than the health check's grace that are in neither list.
export const lateCommits = (fresh, now = Date.now()) => fresh.filter((c) => now - Date.parse(c.date) > CHECK_GRACE_MS);

// One sync run over the commits yoke.is doesn't have. Chores are skipped without a model call; the rest
// go to `llm` in batches. An entry for a commit older than NEWS_MS (or any, on a backfill) is stored as
// already emailed. Returns what was stored, and whether every model batch failed.
export async function sync({ fresh, llm, post, limit, backfill = false, now = Date.now(), log = console.log, warn = (m) => console.log(`::warning::${m}`) }) {
  const chores = fresh.map((c) => [c, choreReason(c)]).filter(([, r]) => r);
  const todo = fresh.filter((c) => !choreReason(c)).slice(0, limit);
  log(`${fresh.length} new commits: ${chores.length} chores, ${todo.length} to curate (limit ${limit}).`);
  const entries = [], skipped = chores.map(([c, reason]) => ({ sha: c.sha, reason }));
  let failed = 0, batches = 0;
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    batches++;
    try {
      const r = partition(await llm(batch), batch);
      for (const h of r.held) warn(`${h.sha.slice(0, 10)} held back: its entry contained ${h.why}; written again next run.`);
      entries.push(...r.entries);
      skipped.push(...r.skipped);
      const unnamed = batch.length - r.entries.length - r.skipped.length - r.held.length;
      log(`  batch ${batches}: ${r.entries.length} entries, ${r.skipped.length} not user-facing` +
        (r.held.length ? `, ${r.held.length} held back (${r.held.map((h) => `${h.sha.slice(0, 10)}: ${h.why}`).join("; ")})` : "") +
        (unnamed ? `, ${unnamed} not in the reply` : ""));
    } catch (err) {
      failed++;
      log(`  batch ${batches} failed, tried again next run: ${err.message}`);
    }
  }
  // An entry with no readable date is history: the safe side is not to email it.
  const recent = (e) => now - Date.parse(e.shippedAt) <= NEWS_MS;
  const news = backfill ? [] : entries.filter(recent).sort((x, y) => Date.parse(y.shippedAt) - Date.parse(x.shippedAt)).slice(0, NEWS_PER_RUN);
  const old = entries.filter((e) => !news.includes(e));
  const capped = backfill ? 0 : entries.filter(recent).length - news.length;
  if (capped > 0) warn(`${capped} recent entries over this run's limit of ${NEWS_PER_RUN} emails are stored without an email.`);
  let inserted = 0;
  for (const part of chunks(old, skipped)) inserted += await post({ ...part, backfill: true });
  for (const part of chunks(news, [])) inserted += await post({ ...part, backfill: false });
  log(`Done. Stored ${inserted} entries (${news.length} new, emailed) and ${skipped.length} skips.`);
  return { inserted, news: news.length, skipped: skipped.length, allFailed: batches > 0 && failed === batches };
}

async function main() {
  // Without a listener a signal ends node with no "exit" event, and the folder of the call under way stays.
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.once(signal, () => process.exit(code));
  const i = process.argv.indexOf("--limit");
  const raw = i > 0 ? process.argv[i + 1] : "40";
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit needs a whole number above 0, not ${raw === undefined ? "nothing" : JSON.stringify(raw)}`);
  const check = process.argv.includes("--check");
  if (!process.env.CHANGELOG_TOKEN) throw new Error("CHANGELOG_TOKEN is not set");
  const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20 });
  const known = await knownShas();
  const all = readCommits(git, SCAN, onlyShas(process.argv));
  const fresh = all.filter((c) => !known.has(c.sha));

  if (check) {
    const late = lateCommits(fresh);
    if (late.length) {
      console.error(`::error::${late.length} commit(s) on main are older than 2 hours and not in the changelog:`);
      for (const c of late) console.error(`  ${c.sha.slice(0, 10)} ${c.subject}`);
      process.exit(1);
    }
    console.log(`Changelog is current: ${all.length - fresh.length} of the last ${all.length} commits handled, ${fresh.length} newer than 2 hours.`);
    return;
  }
  if (!fresh.length) { console.log("Changelog up to date: nothing new to curate."); return; }
  const r = await sync({ fresh, llm: (batch) => curate(batch), post, limit, backfill: process.argv.includes("--backfill") });
  if (r.allFailed) { console.error("::error::every batch failed"); process.exit(1); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((err) => { console.error(`::error::${err.message}`); process.exit(1); });
