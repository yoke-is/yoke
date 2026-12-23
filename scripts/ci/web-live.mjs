#!/usr/bin/env node
// Says whether the web app on app.yoke.is has fallen behind main. It is deployed by hand, so a merged
// change to it stays off app.yoke.is until someone deploys it. The live app names the commit it was
// deployed from in /health.json (stamped by `npm run deploy:web:production`); this lists the commits
// on main since then that change what the web build is made of, and fails once the oldest of them has
// waited more than MAX_DAYS.
//
//   node scripts/ci/web-live.mjs
//
// Exit 0 when it is up to date or only just behind, 1 when it is behind, 2 when it can't tell
// (app.yoke.is didn't answer, or names no commit, one with uncommitted changes or one that isn't on
// main): an unknown is not a pass.

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HEALTH_URL = "https://app.yoke.is/health.json";
export const MAX_DAYS = 2;
// What the web build is made of. web-live.test.mjs holds it to what deploys staging.
export const WEB_PATHS = ["package.json", "package-lock.json", "public", "scripts/web-bundle-origin.ts", "src", "src-tauri/agent-names.txt", "tsconfig*.json", "vite*.ts", "web.html", "web"];
// Tests live beside the code and change nothing a person sees.
const TESTS = [":(exclude)*.test.ts", ":(exclude)*.test.mjs"];
const DEPLOY = "Deploy it with the steps for the web app in .yoke/deploy.md.";

// health: the parsed /health.json answer. since(sha): the commits on main after it that change
// WEB_PATHS, oldest first, each { sha, at (ms), title }, or null when it isn't on main. Returns
// { code, lines } for the caller to print and exit with.
export function check(health, since, now) {
  const stamp = typeof health?.commit === "string" ? health.commit : null;
  if (!stamp) return { code: 2, lines: [`${HEALTH_URL} names no commit, so how far behind it is can't be told. ${DEPLOY}`] };
  if (!/^[0-9a-f]{40}$/.test(stamp)) return { code: 2, lines: [`${HEALTH_URL} names "${stamp}", not a commit on main. ${DEPLOY}`] };
  const waiting = since(stamp);
  if (!waiting) return { code: 2, lines: [`app.yoke.is was deployed from ${stamp}, which isn't on main in this clone. ${DEPLOY}`] };
  const lines = [`app.yoke.is was deployed from ${stamp}.`];
  if (!waiting.length) return { code: 0, lines: [...lines, "Nothing merged since then changes it."] };
  const days = (now - waiting[0].at) / 86_400_000;
  lines.push(`Merged since and not live, oldest first (${waiting.length}; the oldest has waited ${days.toFixed(1)} days):`);
  lines.push(...waiting.map((c) => `  ${c.sha.slice(0, 10)} ${c.title}`));
  if (days <= MAX_DAYS) return { code: 0, lines };
  return { code: 1, lines: [...lines, `That is more than ${MAX_DAYS} days. ${DEPLOY}`] };
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

// The commits after `sha` up to `head`, or null when `sha` isn't part of it.
export function since(sha, head = "HEAD", run = git) {
  try {
    run("merge-base", "--is-ancestor", sha, head);
  } catch {
    return null;
  }
  return run("log", "--first-parent", "--reverse", "--format=%H%x09%ct%x09%s", `${sha}..${head}`, "--", ...WEB_PATHS, ...TESTS)
    .split("\n").filter(Boolean).map((line) => {
      const [commit, at, ...title] = line.split("\t");
      return { sha: commit, at: Number(at) * 1000, title: title.join("\t") };
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let health;
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(15_000) });
    // A version from before /health.json answers 404: it is up, and names no commit.
    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
    health = res.ok ? await res.json() : null;
  } catch (e) {
    console.log(`${HEALTH_URL} didn't answer: ${e.message}`);
    process.exit(2);
  }
  const { code, lines } = check(health, since, Date.now());
  console.log(lines.join("\n"));
  process.exit(code);
}
