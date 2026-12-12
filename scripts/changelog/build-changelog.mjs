#!/usr/bin/env node
// Writes yoke.is/changelog: one plain-language entry per user-facing commit on main, the way Founder
// Festival's scripts/build-changelog.ts does. Commits yoke.is already has (as an entry or a skip) are left
// out before any model call, so a push with nothing new is a fast no-op. Chores, CI, docs, version bumps
// and commits that touch no product files are recorded as skips without a model call; the rest go to
// Claude Haiku in batches, which writes an entry or judges the commit not user-facing.
//
//   node scripts/changelog/build-changelog.mjs [--limit 40] [--backfill] [--check]
//
// Env: ANTHROPIC_API_KEY (the model), CHANGELOG_TOKEN (yoke.is's /api/changelog), CHANGELOG_URL (default
// https://yoke.is). CHANGELOG_LLM=claude-cli uses the logged-in `claude` CLI instead of the API key, for a
// local backfill. --backfill stores entries as already emailed, so history never reaches subscribers.
// --check makes no model call: it fails if a commit older than 2 hours is neither an entry nor a skip.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const MODEL = "claude-haiku-5-5";
const BATCH = 8;
const POST_MAX = 100;
const SCAN = 600;
const CHECK_GRACE_MS = 2 * 60 * 60 * 1000;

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
3. NO ticket or bead IDs, PR numbers, or code symbols. Be honest and specific about the capability, but legible to a non-engineer.`;

// FF writes entries only for conventional "feat/fix/…" subjects. Yoke's subjects are plain English, so the
// same cut is made on what a commit is: a chore by its subject, or a change to no product file.
const CHORE_SUBJECT = /^(chore|ci|docs?|test|tests|build|style|deps?)(\(.*\))?!?:|^release \d+\.\d+\.\d+|^bump /i;
const NON_PRODUCT = [/^\.github\//, /^docs\//, /^PRD\//, /^evidence\//, /^\.beads\//, /^\.claude\//, /^scripts\/(ci|tests)\//, /\.md$/i, /(^|\/)[^/]*\.test\.[cm]?[jt]sx?$/, /^src-tauri\/tests\//, /^LICENSE/];
export function choreReason(c) {
  if (CHORE_SUBJECT.test(c.subject)) return /^release /i.test(c.subject) ? "version bump" : "chore";
  if (c.files.length && c.files.every((f) => NON_PRODUCT.some((re) => re.test(f)))) return "no product files";
  return null;
}

export function readCommits(git, limit = SCAN) {
  const raw = git(["log", "--no-merges", `-n${limit}`, "--name-only", "--format=%x1e%H%x1f%cI%x1f%s%x1f%b%x1f"]);
  return raw.split("\x1e").filter((r) => r.trim()).map((r) => {
    const [sha, date, subject, body, files = ""] = r.split("\x1f");
    return {
      sha: sha.trim(), date: date.trim(), subject: subject.trim(), body: body.trim(),
      pr: Number((subject.match(/\(#(\d+)\)\s*$/) || [])[1]) || null,
      files: files.split("\n").map((f) => f.trim()).filter(Boolean),
    };
  });
}

export function prompt(batch) {
  return "Write one entry per commit:\n\n" + batch.map((c, i) =>
    `${i + 1}. commit ${c.sha.slice(0, 10)}\nsubject: ${c.subject}\nbody: ${c.body.slice(0, 1500).replace(/\n+/g, " ")}\nfiles: ${c.files.slice(0, 25).join(", ")}`).join("\n\n");
}

// The model's reply as entries for yoke.is and commits it judged not user-facing. A reply item that
// matches no commit in the batch is dropped, so that commit is tried again on the next run.
export function partition(text, batch) {
  const arr = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1));
  const entries = [], skipped = [];
  for (const e of Array.isArray(arr) ? arr : []) {
    if (!e || typeof e.commit !== "string" || !e.commit) continue;
    const c = batch.find((b) => b.sha.startsWith(e.commit) || e.commit.startsWith(b.sha.slice(0, 10)));
    if (!c || entries.some((x) => x.sha === c.sha) || skipped.some((x) => x.sha === c.sha)) continue;
    if (e.skip || typeof e.title !== "string" || !e.title.trim()) { skipped.push({ sha: c.sha, reason: "not user-facing" }); continue; }
    entries.push({
      sha: c.sha, pr: c.pr, shippedAt: c.date, title: e.title.trim(), summary: String(e.summary ?? "").trim(),
      bullets: (Array.isArray(e.bullets) ? e.bullets : []).filter((b) => typeof b === "string").slice(0, 4),
      changeType: ["feature", "enhancement", "bug_fix"].includes(e.changeType) ? e.changeType : "enhancement",
      categories: (Array.isArray(e.categories) ? e.categories : []).filter((s) => CATEGORIES.includes(s)).slice(0, 3),
    });
  }
  return { entries, skipped };
}

async function callApi(batch) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 4096, temperature: 0.4, system: SYSTEM, messages: [{ role: "user", content: prompt(batch) }] }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`Anthropic API: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  return body.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

// A local backfill on the logged-in Claude Code CLI: no tools, settings or MCP, in an empty folder so no
// CLAUDE.md shapes the copy, and with API-key variables removed so the CLI's own login is what's used.
let cliDir;
function callCli(batch) {
  cliDir ??= mkdtempSync(join(tmpdir(), "changelog-curator-"));
  const env = { ...process.env };
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_API", "ANTHROPIC_AUTH_TOKEN"]) delete env[k];
  const res = spawnSync(process.env.CLAUDE_BIN || "claude", ["-p", "--model", MODEL, "--output-format", "json", "--system-prompt", SYSTEM,
    "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--mcp-config", '{"mcpServers":{}}', "--strict-mcp-config", "--tools", ""],
  { input: prompt(batch), cwd: cliDir, env, encoding: "utf8", timeout: 300_000, maxBuffer: 16 << 20 });
  if (res.error || res.status !== 0) throw new Error(`claude: ${res.error?.message ?? `exit ${res.status}`}`);
  const out = JSON.parse(res.stdout);
  if (out.is_error) throw new Error(`claude: ${String(out.result).slice(0, 200)}`);
  return String(out.result);
}

const site = () => (process.env.CHANGELOG_URL || "https://yoke.is").replace(/\/$/, "");
const auth = () => ({ authorization: `Bearer ${process.env.CHANGELOG_TOKEN}`, "user-agent": "yoke-changelog-sync" });

async function knownShas() {
  const res = await fetch(`${site()}/api/changelog/known`, { headers: auth() });
  if (!res.ok) throw new Error(`yoke.is known: HTTP ${res.status}`);
  return new Set((await res.json()).shas);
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

async function store(entries, skipped, backfill) {
  let inserted = 0;
  for (const part of chunks(entries, skipped)) {
    const res = await fetch(`${site()}/api/changelog/entries`, {
      method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify({ ...part, backfill }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`yoke.is entries: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
    inserted += body.inserted;
  }
  return inserted;
}

async function main() {
  const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
  const limit = Number(arg("--limit", 40));
  const backfill = process.argv.includes("--backfill");
  const viaCli = process.env.CHANGELOG_LLM === "claude-cli";
  if (!process.env.CHANGELOG_TOKEN) throw new Error("CHANGELOG_TOKEN is not set");
  if (!viaCli && !process.argv.includes("--check") && !process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set");
  const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20 });
  const known = await knownShas();
  const all = readCommits(git);
  const fresh = all.filter((c) => !known.has(c.sha));

  if (process.argv.includes("--check")) {
    const late = fresh.filter((c) => Date.now() - Date.parse(c.date) > CHECK_GRACE_MS);
    if (late.length) {
      console.error(`::error::${late.length} commit(s) on main are older than 2 hours and not in the changelog:`);
      for (const c of late) console.error(`  ${c.sha.slice(0, 10)} ${c.subject}`);
      process.exit(1);
    }
    console.log(`Changelog is current: ${all.length - fresh.length} of the last ${all.length} commits handled, ${fresh.length} newer than 2 hours.`);
    return;
  }
  if (!fresh.length) { console.log("Changelog up to date: nothing new to curate."); return; }

  const chores = fresh.map((c) => [c, choreReason(c)]).filter(([, r]) => r);
  const todo = fresh.filter((c) => !choreReason(c)).slice(0, limit);
  console.log(`${fresh.length} new commits: ${chores.length} chores, ${todo.length} to curate (limit ${limit}).`);
  const entries = [], skipped = chores.map(([c, reason]) => ({ sha: c.sha, reason }));
  let failed = 0, batches = 0;
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    batches++;
    try {
      const r = partition(viaCli ? callCli(batch) : await callApi(batch), batch);
      entries.push(...r.entries);
      skipped.push(...r.skipped);
      console.log(`  batch ${batches}: ${r.entries.length} entries, ${r.skipped.length} not user-facing`);
    } catch (err) {
      failed++;
      console.warn(`  batch ${batches} failed, tried again next run: ${err.message}`);
    }
  }
  const inserted = await store(entries, skipped, backfill);
  console.log(`Done. Stored ${inserted} entries and ${skipped.length} skips${backfill ? " (backfill: not emailed)" : ""}.`);
  if (batches > 0 && failed === batches) { console.error("::error::every batch failed"); process.exit(1); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((err) => { console.error(`::error::${err.message}`); process.exit(1); });
