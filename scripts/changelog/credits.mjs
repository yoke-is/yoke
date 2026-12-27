#!/usr/bin/env node
// Tells yoke.is which people shipped each changelog entry, by a stable public id: "gh-" and the number of
// their GitHub account, which stays the same when they rename it. Never an email address.
//
//   node scripts/changelog/credits.mjs
//
// The evidence rule. A person is credited with a change they wrote or asked for.
// Asked for: one of its commits says so on a line of its own, "Asked-by: " and the account's name in PEOPLE (without
// an @, which would notify them), or ASKED lists its PR. It counts beside whoever wrote the change, even when that was
// only agents. Whoever adds either goes by the task: its Accountable person, or whoever wrote the message it came from.
// Wrote: GitHub ties one of the commits they wrote for it
// to an account in PEOPLE, as its author or in a Co-authored-by line. For a change that landed as a PR those
// are the PR's own commits, up to its first 100: a squash merge names whoever opened the PR as its author, whoever wrote it.
// Merges inside the PR don't count, since anyone can press Update branch, nor do commits it only carries from
// a PR that landed on main before it (a stacked branch, or main's commits replayed). A commit pushed without a PR speaks for itself.
// A person and the agents they bring count as one. An agent that commits from its person's account is that person
// already; a commit by an account in AGENTS counts for the people it names as co-authors, or else for whoever opened the PR.
// A co-author GitHub ties to no account doesn't count as named: it can as well be another agent.
// Everything else is "unknown", said openly:
//   - SHARED accounts, which prove nothing about who wrote a change. None is listed now;
//   - an agent's commit that names no person's account, pushed without a PR or in one that no person's account opened;
//   - commits GitHub ties to no account;
//   - a PR that was never merged. (Its merge commit isn't compared with the entry's: main's early history was
//     rewritten, so for older PRs GitHub names a commit that is no longer on main.)
//   - an account on no list: the run names it, and a person adds it here if it is someone's own.
// A PR one person wrote alone isn't read that closely (lookup): there, commits carried from an earlier PR count.
// The drodio account is DROdio's own, and other people's agents commit from it too. Its changes are credited to
// DROdio all the same, work that others asked for included.
// Who merged the PR and who committed it are never evidence, nor is who opened the PR for what anyone but an agent
// wrote in it, nor a person a PR's text only mentions.
//
// yoke.is keeps each credit with the id of the rule that gave it and answers with the entries whose credit
// came from another rule, or that have none. So the first run fills in every past release, a change to the
// lists or to RULE goes back over all of them, and a run with nothing new makes no GitHub request.
// Env: CHANGELOG_TOKEN, GH_TOKEN (read access to this public repo), CHANGELOG_URL (default https://yoke.is).

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

// GitHub account number -> the account's name. Asked-by lines are matched against the names in PEOPLE, so correct one
// there when its person renames their account.
export const PEOPLE = new Map([[177688023, "marksamuelku"], [95421, "srosro"], [771819, "mattdoka"], [838698, "drodio"], [7364627, "andi23rosca"]]);
export const SHARED = new Map();
export const AGENTS = new Map([[81847, "claude"]]);
// Account number -> the PRs whose task that person asked for, from before commits said so. Some are still open.
export const ASKED = new Map([
  [7364627, [2803, 2806, 2822, 2831, 2835, 2858, 2870, 2886, 2952, 2959, 2960, 2961, 2962, 2963, 2965, 2969, 2970, 2972, 2973, 2975, 2976, 2977, 2978, 2979,
    2982, 2985, 3000, 3018, 3021, 3033, 3034, 3038, 3069, 3070, 3167, 3368, 3370, 3371, 3375, 3376, 3377, 3382, 3383, 3388, 3401, 3408]],
  [177688023, [1181, 1204, 1540, 1558, 1607, 1619, 1791, 2017, 2031, 2525, 2629]],
]);
const LISTS = { people: PEOPLE, shared: SHARED, agents: AGENTS, asked: ASKED };
// Raise this with any change to who is credited or which commits count (creditFor, lookup, writtenIn).
const RULE = 4;
const BATCH = 40;   // entries in one GitHub request; yoke.is takes at most 100 in one post

export const ruleId = ({ people, shared, agents, asked = new Map() } = LISTS) =>
  `${RULE}-${createHash("sha256").update(JSON.stringify([people, shared, agents, asked].map((m) => [...m].sort(([a], [b]) => a - b)))).digest("hex").slice(0, 12)}`;

// The account names a commit's Asked-by lines give.
const askersOf = (c) => [...(c?.message ?? "").matchAll(/^asked-by:[ \t]*@?([a-z0-9-]{1,39})[ \t]*$/gim)].map((m) => m[1]);

// The people to credit for an entry, from the commits written for it and its PR's number, and any account that is on
// no list. Those who asked come after those who wrote it, under the name PEOPLE has: an Asked-by line holds no number.
export function creditFor(commits, { people, shared, agents, asked = new Map() } = LISTS, pr = null) {
  const names = commits.flatMap(askersOf);
  const byName = (name, list = people) => [...list].find(([, login]) => login.toLowerCase() === name.toLowerCase());
  const askers = [...names.map((n) => byName(n)).filter(Boolean), ...[...people].filter(([id]) => pr && asked.get(id)?.includes(pr))]
    .map(([databaseId, login]) => ({ databaseId, login }));
  const wrote = usersOf(commits);
  const unique = [...new Map([...askers, ...wrote].map((u) => [u.databaseId, u])).values()].sort((a, b) => wrote.includes(b) - wrote.includes(a));
  return {
    contributors: unique.filter((u) => people.has(u.databaseId)).map((u) => ({ id: `gh-${u.databaseId}`, login: u.login })),
    unlisted: [...new Set([...unique.filter((u) => ![people, shared, agents].some((l) => l.has(u.databaseId))).map((u) => u.login), ...names.filter((n) => ![people, shared, agents].some((l) => byName(n, l)))])],
  };
}

const USER = "user { login databaseId }";
// GitHub charges by the lists a query could open: 1 point for 40 entries read with ONE, about 2 for each PR
// read with ALL. CI has 1,000 points an hour. A message is read for the PR number in its first line and for whom
// its Co-authored-by and Asked-by lines name: it can hold email addresses, which go nowhere from here.
const ONE = `message parents { totalCount } author { ${USER} }`;
const LANDED = "number mergedAt baseRefName";
const ALL = `parents { totalCount } authors(first: 10) { nodes { ${USER} } } message associatedPullRequests(first: 5) { nodes { ${LANDED} } }`;
const commitsOf = (pr, fields) => `pullRequest(number: ${pr}) { number mergedAt author { ... on User { login databaseId } } commits(first: 100) { nodes { commit { ${fields} } } } }`;

async function ask(fields, token, fetcher) {
  const res = await fetcher("https://api.github.com/graphql", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "yoke-changelog-sync" },
    body: JSON.stringify({ query: `{ repository(owner: "yoke-is", name: "yoke") { ${fields.join(" ")} } }` }), signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => ({}));
  // A number that is no PR's comes back as null with this error; the other answers beside it are good.
  const failed = (body.errors ?? []).find((e) => e.type !== "NOT_FOUND");
  if (!res.ok || failed) throw new Error(`GitHub: HTTP ${res.status} ${failed?.message ?? ""}`.trim());
  return (key) => {
    const found = body.data?.repository?.[key];
    if (found === undefined) throw new Error(`GitHub gave no answer for ${key}`);
    return found;
  };
}

const usersOf = (commits) => commits.flatMap((c) => c.authors.nodes.map((a) => a?.user)).filter(Boolean);
// Whether a commit of the PR names a co-author that the commit on main doesn't.
const coauthors = (c) => [...(c?.message ?? "").matchAll(/^co-authored-by:[^<\n]*<([^<>\n]*)>/gim)].map((m) => m[1].toLowerCase());
const dropped = (pull, main) => pull.commits.nodes.some((n) => coauthors(n?.commit).some((who) => !coauthors(main).includes(who)));
// The PR a squash commit's subject names, as "(#12)" at its end. It can also be an issue's number, or no
// number GitHub takes: past 9 digits it could fail the whole request.
const squashOf = (c) => Number(c?.message?.split("\n")[0].match(/\(#(\d{1,9})\)\s*$/)?.[1]) || null;
// Whether a PR only carries this commit: it is the squash of a PR that landed on main before this one, or was in
// one. A PR merged into this PR's branch reaches main only here, so its commits count here.
const carried = (c, pull, named) => [...(c.associatedPullRequests?.nodes ?? []), named.get(squashOf(c))]
  .some((p) => p && p.number !== pull.number && p.baseRefName === "main" && p.mergedAt && p.mergedAt < pull.mergedAt);

// The commits written for a PR that was merged, each with its authors. One by an agent's own account
// that names no person's account is taken for the opener's agent's, and has the opener too.
const writtenIn = (pull, agents, named = new Map()) => (pull?.mergedAt ? pull.commits.nodes.map((n) => n?.commit).filter(Boolean) : [])
  .filter((c) => c.parents.totalCount < 2 && !carried(c, pull, named)).map((c) => [c.message, c.authors?.nodes ?? [c.author]])
  .map(([message, nodes]) => ({ message, authors: { nodes: pull.author?.databaseId && agents.has(nodes[0]?.user?.databaseId) && nodes.every((a) => !a?.user || agents.has(a.user.databaseId)) ? [{ user: pull.author }, ...nodes] : nodes } }));

// The commits written for each entry ({ sha, pr }), in the order given; none when GitHub can't show any.
export async function lookup(asked, token, fetcher = fetch, { shared, agents } = LISTS) {
  const entries = asked.map(({ sha, pr }) => ({ sha, pr: pr < 1e9 ? pr : null }));   // as in squashOf
  const first = await ask(entries.flatMap(({ sha, pr }, i) => [
    `c${i}: object(oid: "${sha}") { ... on Commit { message parents { totalCount } authors(first: 50) { nodes { ${USER} } } } }`,
    ...(pr ? [`p${i}: ${commitsOf(pr, ONE)}`] : []),
  ]), token, fetcher);
  // A commit pushed without a PR can end in an issue's number, which is no PR's.
  const landed = entries.map(({ pr }, i) => Boolean(pr && first(`p${i}`)));
  const written = entries.map((_, i) => (landed[i] ? writtenIn(first(`p${i}`), agents) : [first(`c${i}`)].filter((c) => c?.parents.totalCount < 2)));
  // The PR's commits are read closely where that, or the commit on main, names anyone but the shared accounts and
  // agents, since the commit on main names co-authors and people who only merged or were carried in, all alike; and
  // where the commit on main dropped a co-author, or a commit says who asked. When one person wrote every commit and
  // no commit names anybody else, the first look stands, to stay inside GitHub's limit. It misses only commits
  // carried from a PR that landed earlier.
  const close = entries.flatMap((_, i) => {
    if (!landed[i]) return [];
    const named = new Set(usersOf([first(`c${i}`), ...written[i]].filter(Boolean)).map((u) => u.databaseId).filter((id) => ![shared, agents].some((l) => l.has(id))));
    const alone = named.size === 1 && written[i].every((c) => named.has(c.authors.nodes[0]?.user?.databaseId));
    return written[i].some((c) => askersOf(c).length) || dropped(first(`p${i}`), first(`c${i}`)) || (named.size && !alone) ? [i] : [];
  });
  for (let at = 0; at < close.length; at += 5) {
    const part = close.slice(at, at + 5);
    const second = await ask(part.map((i) => `p${i}: ${commitsOf(entries[i].pr, ALL)}`), token, fetcher);
    const pulls = part.map((i) => second(`p${i}`));
    const numbers = [...new Set(pulls.flatMap((p) => p?.commits.nodes.map((c) => squashOf(c?.commit)) ?? []).filter(Boolean))];
    const third = numbers.length ? await ask(numbers.map((n) => `n${n}: pullRequest(number: ${n}) { ${LANDED} }`), token, fetcher) : null;
    const named = new Map(numbers.map((n) => [n, third(`n${n}`)]));
    part.forEach((i, k) => { written[i] = writtenIn(pulls[k], agents, named); });
  }
  return written;
}

export async function syncCredits({ stale, lookup, post, lists = LISTS, log = console.log, warn = (m) => console.log(`::warning::${m}`) }) {
  const unlisted = new Set();
  let stored = 0, unknown = 0, failed = 0, why;
  for (let i = 0; i < stale.length; i += BATCH) {
    const part = stale.slice(i, i + BATCH);
    // One batch that keeps failing must not hold up the others, which come in the same order every run.
    try {
      const written = await lookup(part);
      const credits = part.map(({ sha, pr }, n) => {
        const c = creditFor(written[n], lists, pr);
        c.unlisted.forEach((login) => unlisted.add(login));
        return { sha, contributors: c.contributors };
      });
      stored += await post(credits);
      unknown += credits.filter((c) => !c.contributors.length).length;
    } catch (err) {
      failed += part.length;
      why ??= err.message;
    }
  }
  if (unlisted.size) warn(`Not credited, on no list in scripts/changelog/credits.mjs: ${[...unlisted].join(", ")}. Add each to PEOPLE if it is one person's own account.`);
  log(`Stored who shipped ${stored} entries, ${unknown} of them unknown.`);
  if (failed) throw new Error(`${failed} entries not credited, tried again next run: ${why}`);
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
  if (!Array.isArray(answer.entries)) throw new Error("yoke.is credits: no entries in the reply");
  if (!answer.entries.length) return log("Every entry's contributors are up to date.");
  await syncCredits({
    stale: answer.entries, log, warn, lookup: (part) => lookup(part, github, fetcher),
    post: async (credits) => {
      const body = await ask(url, { method: "POST", body: JSON.stringify({ rule, credits }) });
      if (!body) throw new Error("yoke.is credits: HTTP 404");
      return body.stored;
    },
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((err) => { console.error(`::error::${err.message}`); process.exit(1); });
