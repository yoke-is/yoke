import { describe, expect, it } from "vitest";
import { AGENTS, PEOPLE, SHARED, creditFor, lookup, main, ruleId, syncCredits } from "./credits.mjs";

const sha = (c) => c.repeat(40);
const person = { login: "ada", databaseId: 11 }, other = { login: "bo", databaseId: 12 };
const shared = { login: "team", databaseId: 21 }, agent = { login: "claude", databaseId: 31 }, stranger = { login: "newcomer", databaseId: 41 };
const lists = { people: new Map([[11, "ada"], [12, "bo"]]), shared: new Map([[21, "team"]]), agents: new Map([[31, "claude"]]) };
const commit = (author, coauthors = [], extra = {}) => ({ oid: sha("a"), author: { user: author }, authors: { nodes: [author, ...coauthors].map((user) => ({ user })) }, ...extra });
const ids = (c) => creditFor(c, lists).contributors.map((p) => p.id);

describe("creditFor", () => {
  it("credits the person whose own account wrote the commit, by account number", () => {
    expect(creditFor(commit(person), lists).contributors).toEqual([{ id: "gh-11", login: "ada" }]);
  });
  it("keeps the id when the person renames their account", () => {
    expect(creditFor(commit({ ...person, login: "ada-new" }), lists).contributors).toEqual([{ id: "gh-11", login: "ada-new" }]);
  });
  it("says unknown for the shared account, a missing account and a missing commit", () => {
    expect(ids(commit(shared))).toEqual([]);
    expect(ids(commit(null))).toEqual([]);
    expect(ids(null)).toEqual([]);
  });
  it("never credits an agent, as author or co-author", () => {
    expect(ids(commit(agent))).toEqual([]);
    expect(ids(commit(shared, [agent]))).toEqual([]);
    expect(ids(commit(person, [agent]))).toEqual(["gh-11"]);
  });
  it("credits a listed co-author once, also on a shared account's commit", () => {
    expect(ids(commit(shared, [person, person]))).toEqual(["gh-11"]);
    expect(ids(commit(person, [shared, other]))).toEqual(["gh-11", "gh-12"]);
  });
  it("never credits whoever merged the PR, opened it or is accountable for its task", () => {
    const pr = { mergedBy: person, author: person };
    expect(ids(commit(shared, [], { committer: { user: person }, associatedPullRequests: { nodes: [pr] }, message: "Accountable: ada\nReviewed-by: ada" }))).toEqual([]);
  });
  it("doesn't guess about an account on no list, and names it", () => {
    expect(creditFor(commit(stranger, [stranger]), lists)).toEqual({ contributors: [], unlisted: ["newcomer"] });
  });
});

describe("the lists", () => {
  it("put no account on two lists", () => {
    const all = [...PEOPLE.keys(), ...SHARED.keys(), ...AGENTS.keys()];
    expect(new Set(all).size).toBe(all.length);
  });
  it("change the rule id when a person is added, and not otherwise", () => {
    expect(ruleId(lists)).toBe(ruleId({ ...lists }));
    expect(ruleId({ ...lists, people: new Map([...lists.people, [13, "cy"]]) })).not.toBe(ruleId(lists));
  });
});

describe("lookup", () => {
  it("asks for no email, name or message", async () => {
    let body;
    await lookup([sha("a")], "t", async (_url, init) => { body = init.body; return Response.json({ data: { repository: { c0: null } } }); });
    expect(body).toContain(sha("a"));
    expect(body).not.toMatch(/email|name\s*}|message/);
  });
  it("throws on an error or a reply that skips a commit, so nothing is stored as unknown by mistake", async () => {
    const answer = (reply, status = 200) => lookup([sha("a")], "t", async () => Response.json(reply, { status }));
    await expect(answer({ errors: [{ message: "rate limited" }], data: { repository: { c0: null } } })).rejects.toThrow(/rate limited/);
    await expect(answer({}, 502)).rejects.toThrow(/502/);
    await expect(answer({ data: { repository: {} } })).rejects.toThrow(/no answer/);
  });
});

describe("syncCredits", () => {
  const run = async (stale, look) => {
    const posts = [], warnings = [];
    const r = await syncCredits({ stale, lookup: look, post: async (c) => { posts.push(c); return c.length; }, lists, log() {}, warn: (m) => warnings.push(m) });
    return { r, posts, warnings };
  };
  it("stores every entry, those of unknown authorship included", async () => {
    const { r, posts } = await run([sha("a"), sha("b")], async () => [commit(person), commit(shared)]);
    expect(posts.flat()).toEqual([{ sha: sha("a"), contributors: [{ id: "gh-11", login: "ada" }] }, { sha: sha("b"), contributors: [] }]);
    expect(r).toEqual({ stored: 2, unknown: 1 });
  });
  it("splits a long history into requests of at most 80, losing none", async () => {
    const shas = Array.from({ length: 205 }, (_, i) => i.toString(16).padStart(40, "0"));
    const { posts } = await run(shas, async (part) => part.map(() => commit(shared)));
    expect(posts.map((p) => p.length)).toEqual([80, 80, 45]);
    expect(posts.flat().map((c) => c.sha)).toEqual(shas);
  });
  it("stores nothing for a request that failed", async () => {
    const posts = [];
    await expect(syncCredits({ stale: [sha("a")], lookup: async () => { throw new Error("down"); }, post: async (c) => posts.push(c), lists, log() {}, warn() {} })).rejects.toThrow("down");
    expect(posts).toEqual([]);
  });
  it("warns once about an account on no list", async () => {
    const { warnings } = await run([sha("a"), sha("b")], async (p) => p.map(() => commit(stranger)));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/newcomer/);
  });
});

describe("main", () => {
  const env = { CHANGELOG_TOKEN: "c".repeat(40), GH_TOKEN: "g".repeat(40) };
  it("reads what is out of date, looks it up and posts it under this rule", async () => {
    const calls = [];
    const fetcher = async (url, init = {}) => {
      calls.push([init.method ?? "GET", String(url), init.body]);
      if (String(url).includes("api.github.com")) return Response.json({ data: { repository: { c0: commit({ login: "drodio", databaseId: 838698 }) } } });
      return init.method === "POST" ? Response.json({ ok: true, stored: 1 }) : Response.json({ ok: true, shas: [sha("a")] });
    };
    await main({ env, fetcher, log() {}, warn() {} });
    expect(calls.map(([m, u]) => `${m} ${new URL(u).pathname}`)).toEqual(["GET /api/changelog/credits", "POST /graphql", "POST /api/changelog/credits"]);
    expect(new URL(calls[0][1]).searchParams.get("rule")).toBe(ruleId());
    expect(JSON.parse(calls[2][2])).toEqual({ rule: ruleId(), credits: [{ sha: sha("a"), contributors: [] }] });
  });
  it("does nothing while yoke.is doesn't have the route yet", async () => {
    const said = [];
    await main({ env, fetcher: async () => new Response("", { status: 404 }), log: (m) => said.push(m), warn() {} });
    expect(said.join()).toMatch(/doesn't store contributors yet/);
  });
  it("refuses a malformed token without repeating it", async () => {
    const bad = "first-half\nsecond-half";
    const err = await main({ env: { ...env, CHANGELOG_TOKEN: bad }, fetcher: fetch, log() {}, warn() {} }).catch((e) => e);
    expect(err.message).toMatch(/CHANGELOG_TOKEN/);
    expect(err.message).not.toMatch(/half/);
  });
});
