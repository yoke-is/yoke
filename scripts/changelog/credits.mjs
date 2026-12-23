#!/usr/bin/env node
// Tells yoke.is which people shipped each changelog entry, by a stable public id: "gh-" and the number of
// their GitHub account, which stays the same when they rename it. Never an email address.
//
//   node scripts/changelog/credits.mjs
//
// The evidence rule. A person is credited with a change when GitHub ties the commit on main to an account
// in PEOPLE, as its author or in a Co-authored-by line. Everything else is "unknown", said openly:
//   - SHARED accounts, which many people's agents commit from, so the account proves nothing;
//   - AGENTS, and commits GitHub ties to no account;
//   - an account on no list: the run names it, and a person adds it here if it is someone's own.
// Who merged or opened the PR, who committed it and who is Accountable for the task are never evidence.
//
// yoke.is keeps each credit with the id of the rule that gave it and answers with the entries whose credit
// came from another rule, or that have none. So the first run fills in every past release, a change to the
// lists or to RULE goes back over all of them, and a run with nothing new makes no GitHub request.
// Env: CHANGELOG_TOKEN, GH_TOKEN (read access to this public repo), CHANGELOG_URL (default https://yoke.is).

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

// GitHub account number -> the account's name when it was added, for whoever reads this list.
export const PEOPLE = new Map([[177688023, "marksamuelku"], [95421, "srosro"], [771819, "mattdoka"]]);
export const SHARED = new Map([[838698, "drodio"]]);
export const AGENTS = new Map([[81847, "claude"]]);
const LISTS = { people: PEOPLE, shared: SHARED, agents: AGENTS };
// Raise this when creditFor changes what it credits.
const RULE = 1;
const BATCH = 80;   // commits in one GitHub request; yoke.is takes at most 100 in one post

export const ruleId = ({ people, shared, agents } = LISTS) =>
  `${RULE}-${createHash("sha256").update(JSON.stringify([people, shared, agents].map((m) => [...m.keys()].sort((a, b) => a - b)))).digest("hex").slice(0, 12)}`;

// The people to credit for one commit as GitHub describes it (null when GitHub doesn't have it), and any
// account that is on no list.
export function creditFor(commit, { people, shared, agents } = LISTS) {
  const users = [commit?.author?.user, ...(commit?.authors?.nodes ?? []).map((a) => a.user)].filter(Boolean);
  const unique = [...new Map(users.map((u) => [u.databaseId, u])).values()];
  return {
    contributors: unique.filter((u) => people.has(u.databaseId)).map((u) => ({ id: `gh-${u.databaseId}`, login: u.login })),
    unlisted: unique.filter((u) => ![people, shared, agents].some((l) => l.has(u.databaseId))).map((u) => u.login),
  };
}

// What GitHub says about each commit, in the order given.
export async function lookup(shas, token, fetcher = fetch) {
  const user = "user { login databaseId }";
  const query = `{ repository(owner: "yoke-is", name: "yoke") { ${shas.map((s, i) =>
    `c${i}: object(oid: "${s}") { ... on Commit { oid author { ${user} } authors(first: 50) { nodes { ${user} } } } }`).join(" ")} } }`;
  const res = await fetcher("https://api.github.com/graphql", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "yoke-changelog-sync" },
    body: JSON.stringify({ query }), signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.errors) throw new Error(`GitHub: HTTP ${res.status} ${body.errors?.[0]?.message ?? ""}`.trim());
  return shas.map((s, i) => {
    const commit = body.data?.repository?.[`c${i}`];
    if (commit === undefined) throw new Error(`GitHub gave no answer for ${s}`);
    return commit;
  });
}

export async function syncCredits({ stale, lookup, post, lists = LISTS, log = console.log, warn = (m) => console.log(`::warning::${m}`) }) {
  const unlisted = new Set();
  let stored = 0, unknown = 0;
  for (let i = 0; i < stale.length; i += BATCH) {
    const part = stale.slice(i, i + BATCH);
    const commits = await lookup(part);
    const credits = part.map((sha, n) => {
      const c = creditFor(commits[n], lists);
      c.unlisted.forEach((login) => unlisted.add(login));
      return { sha, contributors: c.contributors };
    });
    stored += await post(credits);
    unknown += credits.filter((c) => !c.contributors.length).length;
  }
  if (unlisted.size) warn(`Not credited, on no list in scripts/changelog/credits.mjs: ${[...unlisted].join(", ")}. Add each to PEOPLE if it is one person's own account.`);
  log(`Stored who shipped ${stored} entries, ${unknown} of them unknown.`);
  return { stored, unknown };
}

// fetch quotes a header value it can't send in its error, so a malformed token is refused before that.
function secret(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  if (!/^[\x21-\x7e]+$/.test(value)) throw new Error(`${name} has a character a token can't have`);
  return value;
}

export async function main({ env = process.env, fetcher = fetch, log = console.log, warn } = {}) {
  const url = `${(env.CHANGELOG_URL || "https://yoke.is").replace(/\/$/, "")}/api/changelog/credits`;
  const github = secret(env, "GH_TOKEN");
  const headers = { authorization: `Bearer ${secret(env, "CHANGELOG_TOKEN")}`, "content-type": "application/json", "user-agent": "yoke-changelog-sync" };
  const rule = ruleId();
  const ask = async (address, init) => {
    const res = await fetcher(address, { ...init, headers, signal: AbortSignal.timeout(60_000) });
    if (res.status === 404) return null;
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`yoke.is credits: HTTP ${res.status} ${body.error ?? ""}`.trim());
    return body;
  };
  const answer = await ask(`${url}?rule=${rule}`);
  if (!answer) return log("yoke.is doesn't store contributors yet: nothing sent.");
  if (!Array.isArray(answer.shas)) throw new Error("yoke.is credits: no shas in the reply");
  if (!answer.shas.length) return log("Every entry's contributors are up to date.");
  await syncCredits({
    stale: answer.shas, log, warn, lookup: (shas) => lookup(shas, github, fetcher),
    post: async (credits) => {
      const body = await ask(url, { method: "POST", body: JSON.stringify({ rule, credits }) });
      if (!body) throw new Error("yoke.is credits: HTTP 404");
      return body.stored;
    },
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((err) => { console.error(`::error::${err.message}`); process.exit(1); });
