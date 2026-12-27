import { describe, expect, it } from "vitest";
import { AGENTS, ASKED, PEOPLE, SHARED, creditFor, lookup, main, ruleId, syncCredits } from "./credits.mjs";

const sha = (c) => c.repeat(40);
const person = { login: "ada", databaseId: 11 }, other = { login: "bo", databaseId: 12 };
const shared = { login: "team", databaseId: 21 }, agent = { login: "claude", databaseId: 31 }, stranger = { login: "newcomer", databaseId: 41 };
const lists = { people: new Map([[11, "ada"], [12, "bo"]]), shared: new Map([[21, "team"]]), agents: new Map([[31, "claude"]]) };
const commit = (author, coauthors = [], parents = 1) => ({ message: ["Change it", "", ...coauthors.map((u) => `Co-authored-by: ${u.login} <${u.login}@example.com>`)].join("\n"), parents: { totalCount: parents }, authors: { nodes: [author, ...coauthors].map((user) => ({ user })) } });
const ids = (...commits) => creditFor(commits, lists).contributors.map((p) => p.id);
const answering = (repository, extra = {}) => async () => Response.json({ data: { repository }, ...extra });
const pull = (commits, o = {}) => ({ number: 7, mergedAt: "2026-12-10T00:00:00Z", commits: { nodes: commits.map((c) => ({ commit: c })) }, ...o });

describe("creditFor", () => {
  it("credits the person whose own account wrote a commit, by account number", () => {
    expect(creditFor([commit(person)], lists).contributors).toEqual([{ id: "gh-11", login: "ada" }]);
  });
  it("keeps the id when the person renames their account", () => {
    expect(creditFor([commit({ ...person, login: "ada-new" })], lists).contributors).toEqual([{ id: "gh-11", login: "ada-new" }]);
  });
  it("says unknown for the shared account, a missing account and no commits", () => {
    expect(ids(commit(shared))).toEqual([]);
    expect(ids(commit(null))).toEqual([]);
    expect(ids()).toEqual([]);
  });
  it("never credits an agent, as author or co-author", () => {
    expect(ids(commit(agent))).toEqual([]);
    expect(ids(commit(shared, [agent]))).toEqual([]);
    expect(ids(commit(person, [agent]))).toEqual(["gh-11"]);
  });
  it("credits each person once over all the commits, listed co-authors included", () => {
    expect(ids(commit(shared, [person]), commit(person), commit(agent, [other]))).toEqual(["gh-11", "gh-12"]);
  });
  it("credits whoever a commit says asked for it, beside whoever wrote it", () => {
    const asked = (line, author = shared) => ({ ...commit(author), message: `Change it\n\n${line}\nCo-authored-by: x <x@example.com>` });
    expect(creditFor([asked("Asked-by: bo", person)], lists).contributors, "after the author").toEqual([{ id: "gh-11", login: "ada" }, { id: "gh-12", login: "bo" }]);
    expect(ids(asked("asked-by: @Bo ", agent)), "agents wrote all of it").toEqual(["gh-12"]);
    expect(ids(asked("Asked-by: ada", person)), "the author asked: once").toEqual(["gh-11"]);
    expect(creditFor([asked("Asked-by: ada", { ...person, login: "ada-new" })], lists).contributors, "under GitHub's name").toEqual([{ id: "gh-11", login: "ada-new" }]);
    expect(creditFor([asked("Asked-by: Claude")], lists), "never an agent, which is on a list").toEqual({ contributors: [], unlisted: [] });
    for (const line of ["It was Asked-by: bo", "Asked-by: bo and others", "Accountable: bo", "Asked by bo"]) expect(ids(asked(line)), line).toEqual([]);
    expect(creditFor([asked("Asked-by: newcomer")], lists)).toEqual({ contributors: [], unlisted: ["newcomer"] });
  });
  it("credits whoever asked for a PR on the list, and only for that PR", () => {
    const listed = { ...lists, asked: new Map([[12, [7]]]) };
    const of = (pr) => creditFor([commit(person)], listed, pr).contributors.map((p) => p.id);
    expect(of(7)).toEqual(["gh-11", "gh-12"]);
    expect(of(8)).toEqual(["gh-11"]);
    expect(of(null)).toEqual(["gh-11"]);
  });
  it("doesn't guess about an account on no list, and names it", () => {
    expect(creditFor([commit(stranger), commit(stranger)], lists)).toEqual({ contributors: [], unlisted: ["newcomer"] });
  });
});

describe("the lists", () => {
  const drodio = { login: "drodio", databaseId: 838698 }, mark = { login: "marksamuelku", databaseId: 177688023 }, claude = { login: "claude", databaseId: 81847 };
  it("credit the drodio account's changes to DROdio, and anyone else the commits name", () => {
    const named = (...commits) => creditFor(commits);
    expect(named(commit(drodio, [claude]))).toEqual({ contributors: [{ id: "gh-838698", login: "drodio" }], unlisted: [] });
    expect(named(commit(drodio), commit(mark)).contributors.map((p) => p.id)).toEqual(["gh-838698", "gh-177688023"]);
    expect(named(commit(mark)).contributors.map((p) => p.id)).toEqual(["gh-177688023"]);
  });
  it("put no account on two lists", () => {
    const all = [...PEOPLE.keys(), ...SHARED.keys(), ...AGENTS.keys()];
    expect(new Set(all).size).toBe(all.length);
  });
  it("credit Andi for what they asked for and an agent built from the drodio account", () => {
    expect(creditFor([commit(drodio, [claude])], undefined, 2982).contributors).toEqual([{ id: "gh-838698", login: "drodio" }, { id: "gh-7364627", login: "andi23rosca" }]);
  });
  it("name only people in ASKED, each PR once", () => {
    for (const [id, prs] of ASKED) {
      expect(PEOPLE.has(id)).toBe(true);
      expect(new Set(prs).size).toBe(prs.length);
    }
  });
  it("change the rule id when a person or a PR they asked for is added or a name is corrected, and not otherwise", () => {
    expect(ruleId({ ...lists, people: new Map([[11, "ada-new"], [12, "bo"]]) })).not.toBe(ruleId(lists));
    expect(ruleId({ ...lists, asked: new Map([[11, [7]]]) })).not.toBe(ruleId(lists));
    expect(ruleId(lists)).toBe(ruleId({ ...lists }));
    expect(ruleId({ ...lists, people: new Map([...lists.people, [13, "cy"]]) })).not.toBe(ruleId(lists));
  });
});

describe("lookup", () => {
  const byPr = { sha: sha("a"), pr: 7 }, direct = { sha: sha("a"), pr: null };
  // Answers as GitHub does: the co-authors of a PR's commits only when they are asked for.
  const github = (main, pr, asked = [], numbered = {}) => async (_url, init) => {
    const query = JSON.parse(init.body).query;
    asked.push(query);
    const brief = pr && { ...pr, commits: { nodes: pr.commits.nodes.map(({ commit: c }) => ({ commit: { message: c.message, parents: c.parents, author: c.authors.nodes[0] } })) } };
    return Response.json({ data: { repository: query.includes("c0:") ? { c0: main, p0: brief } : query.includes("p0:") ? { p0: pr } : Object.fromEntries([...query.matchAll(/(n(\d+)):/g)].map(([, k, n]) => [k, numbered[n] ?? null])) } });
  };
  const credited = async (entry, found, main = commit(person), numbered = {}) => ids(...(await lookup([entry], "t", entry.pr ? github(main, found, [], numbered) : answering({ c0: found }), lists))[0]);
  it("never credits whoever opened, merged or committed a PR that others wrote, or a person its text calls Accountable", async () => {
    // As GitHub gives a squash merge: the opener is the author of the commit on main.
    const opener = { author: person, mergedBy: person, body: "Accountable: ada" };
    expect(await credited(byPr, pull([commit(shared), commit(other)], opener), { ...commit(person), committer: { user: person } })).toEqual(["gh-12"]);
    expect(await credited(byPr, pull([commit(shared), commit(null)], opener), commit(person)), "nor for commits tied to no account").toEqual([]);
  });
  it("credits an agent's own commits to the person whose account opened the PR", async () => {
    const by = (author, commits, main = commit(author)) => credited(byPr, pull(commits, { author }), main);
    expect(await by(person, [commit(agent), commit(agent)])).toEqual(["gh-11"]);
    expect(await by(person, [commit(agent), commit(other)]), "beside another person's").toEqual(["gh-11", "gh-12"]);
    expect(await by(person, [commit(agent, [other])]), "not when the agent names whose it is").toEqual(["gh-12"]);
    expect(await by(person, [commit(agent, [agent])]), "but when it names only an agent").toEqual(["gh-11"]);
    const unlinked = commit(agent, [other]);
    unlinked.authors.nodes[1].user = null;
    expect(await by(person, [unlinked]), "or somebody whose address GitHub ties to no account").toEqual(["gh-11"]);
    expect(await by(person, [commit(other, [agent])]), "an agent that only helped somebody else").toEqual(["gh-12"]);
    expect(await by(person, [commit(shared), commit(agent, [], 2)]), "a merge the agent made").toEqual([]);
    expect(await by(shared, [commit(agent)]), "opened by a shared account").toEqual([]);
    expect(await by(agent, [commit(agent)]), "by the agent").toEqual([]);
    expect(await by(person, [commit(agent)], commit(agent)), "also when main's commit names only the agent").toEqual(["gh-11"]);
    const [byBot] = await lookup([byPr], "t", github(commit(agent), pull([commit(agent)], { author: {} })), lists);
    expect(creditFor(byBot, lists), "by a bot, which is no User on GitHub").toEqual({ contributors: [], unlisted: [] });
    expect(await by(null, [commit(agent)]), "by an account since deleted").toEqual([]);
  });
  it("credits whoever wrote a PR's commits, also when the shared account opened it", async () => {
    expect(await credited(byPr, pull([commit(shared), commit(person)], { author: shared }))).toEqual(["gh-11"]);
  });
  it("credits a co-author named in one of the PR's commits, asking for co-authors only when someone may be credited", async () => {
    const asked = [];
    const pr = pull([commit(shared, [person])]);
    const found = await lookup([byPr], "t", github(commit(shared, [person]), pr, asked), lists);
    expect(ids(...found[0])).toEqual(["gh-11"]);
    expect(asked).toHaveLength(2);
    asked.length = 0;
    await lookup([byPr], "t", github(commit(shared, [agent]), pull([commit(shared, [agent])]), asked), lists);
    expect(asked).toHaveLength(1);
    expect(asked.join()).not.toContain("authors(first: 10)");
  });
  it("reads a PR once when one person wrote all of it, and closely when anyone else had a part", async () => {
    const looks = async (pr, main) => {
      const asked = [];
      const [found] = await lookup([byPr], "t", github(main, pull(pr), asked), lists);
      return [asked.length, ids(...found)];
    };
    expect(await looks([commit(person), commit(person, [agent])], commit(person, [agent]))).toEqual([1, ["gh-11"]]);
    expect(await looks([commit(person), commit(person)], commit(person, [other])), "a co-author only main's commit names so far").toEqual([2, ["gh-11"]]);
    expect(await looks([commit(person), commit(other)], commit(person))).toEqual([2, ["gh-11", "gh-12"]]);
    expect(await looks([commit(person), commit(agent, [other])], commit(person))).toEqual([2, ["gh-11", "gh-12"]]);
    expect(await looks([commit(other)], commit(person)), "someone else opened it").toEqual([2, ["gh-12"]]);
    expect(await looks([commit(person), commit(person, [other])], null), "main's commit is gone").toEqual([2, ["gh-11", "gh-12"]]);
    expect(await looks([commit(person), commit(person, [other])], commit(person)), "main's commit dropped the co-author").toEqual([2, ["gh-11", "gh-12"]]);
    expect(await looks([commit(person), commit(person, [agent, other])], commit(person, [agent])), "and kept only the agent").toEqual([2, ["gh-11", "gh-12"]]);
    expect(await looks([commit(agent, [other])], commit(agent)), "dropped from an agent's PR").toEqual([2, ["gh-12"]]);
    const loud = { ...commit(person, [agent]), message: "Change it\n\nCO-AUTHORED-BY: claude <CLAUDE@example.com>" };
    expect(await looks([loud], commit(person, [agent])), "the same address in capitals").toEqual([1, ["gh-11"]]);
    expect(await looks([commit(person), commit(person)], null), "main's commit is gone, and nobody else is named").toEqual([1, ["gh-11"]]);
  });
  // Each PR in the next two tests also has a commit by the shared account, so it is read closely.
  const before = "2026-12-09T00:00:00Z", after = "2026-12-11T00:00:00Z";
  it("doesn't credit the squash of a PR that landed before this one", async () => {
    const from = (message) => ({ ...commit(person), message });
    const three = (o = {}) => ({ 3: { number: 3, mergedAt: before, baseRefName: "main", ...o } });
    const squash = pull([commit(shared), from("Board: drag cards (#3)\n\nMore about (#7)")]);
    expect(await credited(byPr, squash, commit(person), three())).toEqual([]);
    expect(await credited(byPr, squash, commit(shared), three()), "nor when main's commit names only the shared account").toEqual([]);
    expect(await credited(byPr, squash, commit(person), three({ baseRefName: "ada/part-two" })), "merged into this PR's branch: it lands here").toEqual(["gh-11"]);
    expect(await credited(byPr, squash, commit(person), three({ mergedAt: null })), "never merged").toEqual(["gh-11"]);
    expect(await credited(byPr, squash), "an issue's number").toEqual(["gh-11"]);
    expect(await credited(byPr, pull([commit(shared), from("Undo it\n\nSee (#3)")]), commit(person), three()), "named in the body only").toEqual(["gh-11"]);
    expect(await credited(byPr, pull([commit(shared), from("Board: drag cards (#7)")]), commit(person), { 7: { number: 7, mergedAt: before, baseRefName: "main" } })).toEqual(["gh-11"]);
  });
  it("doesn't credit a stacked PR's base commits, which landed with an earlier PR", async () => {
    const also = (mergedAt, baseRefName = "main") => ({ ...commit(person), message: "x", associatedPullRequests: { nodes: [{ number: 7, mergedAt: "2026-12-10T00:00:00Z", baseRefName: "main" }, { number: 6, mergedAt, baseRefName }] } });
    expect(await credited(byPr, pull([commit(shared), also(before)]))).toEqual([]);
    expect(await credited(byPr, pull([commit(shared), also(before, "ada/part-two")]))).toEqual(["gh-11"]);
    expect(await credited(byPr, pull([commit(shared), also(after)]))).toEqual(["gh-11"]);
    expect(await credited(byPr, pull([commit(shared), also(null)]))).toEqual(["gh-11"]);
  });
  it("doesn't credit a merge inside the PR", async () => {
    expect(await credited(byPr, pull([commit(shared), commit(person, [], 2)]))).toEqual([]);
  });
  it("says unknown for a PR that was never merged", async () => {
    expect(await credited(byPr, pull([commit(person)], { mergedAt: null }))).toEqual([]);
  });
  it("credits whoever a PR's commit says asked for it, not whoever asked for the PR it is stacked on", async () => {
    const asks = (who, o = {}) => ({ ...commit(person), message: `Change it\n\nAsked-by: ${who}`, ...o });
    expect(await credited(byPr, pull([commit(person), asks("bo")]))).toEqual(["gh-11", "gh-12"]);
    const base = asks("bo", { associatedPullRequests: { nodes: [{ number: 6, mergedAt: before, baseRefName: "main" }] } });
    expect(await credited(byPr, pull([base, commit(person)]), asks("bo")), "one person wrote both").toEqual(["gh-11"]);
    expect(await credited(direct, asks("bo")), "without a PR").toEqual(["gh-11", "gh-12"]);
  });
  it("credits a PR whose merge commit was rewritten since", async () => {
    expect(await credited(byPr, pull([commit(person)], { mergeCommit: { oid: sha("b") } }))).toEqual(["gh-11"]);
  });
  it("goes by the commit itself when there was no PR, and says unknown when GitHub doesn't have it", async () => {
    expect(await credited(direct, commit(person))).toEqual(["gh-11"]);
    expect(await credited(direct, null)).toEqual([]);
  });
  it("goes by the commit itself when its number is an issue's, not a PR's", async () => {
    expect(await credited(byPr, null)).toEqual(["gh-11"]);
  });
  it("never asks about a number GitHub can't take", async () => {
    const asked = [];
    await lookup([byPr], "t", github(commit(person), pull([commit(shared), { ...commit(person), message: "Import ticket (#4294967296)" }]), asked), lists);
    const [direct] = await lookup([{ ...byPr, pr: 4294967296 }], "t", github(commit(person), null, asked), lists);
    expect(ids(...direct)).toEqual(["gh-11"]);
    expect(asked.join()).not.toContain("4294967296");
  });
  it("takes a commit or an author GitHub leaves out as nobody", async () => {
    const gaps = { number: 7, mergedAt: "2026-12-10T00:00:00Z", commits: { nodes: [null, { commit: null }, { commit: { parents: { totalCount: 1 }, author: null, authors: { nodes: [null] } } }, { commit: commit(person) }] } };
    const answer = async (_url, init) => Response.json({ data: { repository: init.body.includes("c0:") ? { c0: commit(person), p0: gaps } : { p0: gaps } } });
    expect(ids(...(await lookup([byPr], "t", answer, lists))[0])).toEqual(["gh-11"]);
  });
  it("asks for no email or name", async () => {
    let body;
    await lookup([byPr, { sha: sha("b"), pr: null }], "t", async (_url, init) => { body = init.body; return Response.json({ data: { repository: { c0: null, p0: null, c1: null } } }); });
    expect(body).toContain("number: 7");
    expect(body).toContain(sha("b"));
    expect(body).not.toMatch(/email|name\s*}/);
    // Whom the Co-authored-by lines name, on main's commit and the PR's.
    expect(body).toMatch(/on Commit { message /);
    expect(body).toMatch(/commit { message /);
    expect(body, "who opened the PR, for its agents' commits").toMatch(/mergedAt author { \.\.\. on User { login databaseId } }/);
  });
  it("one number that is no PR's doesn't stop the others", async () => {
    const found = await lookup([byPr, direct], "t", answering({ c0: commit(shared), p0: null, c1: commit(person) }, { errors: [{ type: "NOT_FOUND", message: "no such PR" }] }));
    expect(found.map((c) => ids(...c))).toEqual([[], ["gh-11"]]);
  });
  it("throws on any other error or a missing answer, so nothing is stored as unknown by mistake", async () => {
    await expect(lookup([direct], "t", answering({ c0: null }, { errors: [{ type: "NOT_FOUND" }, { message: "rate limited" }] }))).rejects.toThrow(/rate limited/);
    await expect(lookup([direct], "t", async () => Response.json({}, { status: 502 }))).rejects.toThrow(/502/);
    await expect(lookup([direct], "t", answering({}))).rejects.toThrow(/no answer/);
  });
});

describe("syncCredits", () => {
  const run = async (stale, look) => {
    const posts = [], warnings = [];
    const r = await syncCredits({ stale, lookup: look, post: async (c) => { posts.push(c); return c.length; }, lists, log() {}, warn: (m) => warnings.push(m) });
    return { r, posts, warnings };
  };
  const two = [{ sha: sha("a"), pr: 1 }, { sha: sha("b"), pr: null }];
  it("stores every entry, those of unknown authorship included", async () => {
    const { r, posts } = await run(two, async () => [[commit(person)], [commit(shared)]]);
    expect(posts.flat()).toEqual([{ sha: sha("a"), contributors: [{ id: "gh-11", login: "ada" }] }, { sha: sha("b"), contributors: [] }]);
    expect(r).toEqual({ stored: 2, unknown: 1 });
  });
  it("stores whoever asked for a listed PR beside whoever wrote it", async () => {
    const posts = [];
    await syncCredits({ stale: two, lookup: async () => [[commit(person)], [commit(person)]], post: async (c) => { posts.push(...c); return c.length; }, lists: { ...lists, asked: new Map([[12, [1]]]) }, log() {}, warn() {} });
    expect(posts.map((c) => c.contributors.map((p) => p.id))).toEqual([["gh-11", "gh-12"], ["gh-11"]]);
  });
  it("splits a long history into requests of at most 40, losing none", async () => {
    const shas = Array.from({ length: 90 }, (_, i) => i.toString(16).padStart(40, "0"));
    const { posts } = await run(shas.map((s) => ({ sha: s, pr: null })), async (part) => part.map(() => [commit(shared)]));
    expect(posts.map((p) => p.length)).toEqual([40, 40, 10]);
    expect(posts.flat().map((c) => c.sha)).toEqual(shas);
  });
  it("goes on past a request that fails, then fails the run", async () => {
    const posts = [], shas = Array.from({ length: 90 }, (_, i) => ({ sha: i.toString(16).padStart(40, "0"), pr: null }));
    const look = async (part) => { if (part[0] === shas[0]) throw new Error("down"); return part.map(() => [commit(shared)]); };
    await expect(syncCredits({ stale: shas, lookup: look, post: async (c) => { posts.push(c); return c.length; }, lists, log() {}, warn() {} })).rejects.toThrow(/40 entries not credited.*down/);
    expect(posts.flat().map((c) => c.sha)).toEqual(shas.slice(40).map((e) => e.sha));
  });
  it("stores nothing for a request that failed", async () => {
    const posts = [];
    await expect(syncCredits({ stale: two, lookup: async () => { throw new Error("down"); }, post: async (c) => posts.push(c), lists, log() {}, warn() {} })).rejects.toThrow("down");
    expect(posts).toEqual([]);
  });
  it("warns once about an account on no list", async () => {
    const { warnings } = await run(two, async (p) => p.map(() => [commit(stranger)]));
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
      return init.method === "POST" ? Response.json({ ok: true, stored: 1 }) : Response.json({ ok: true, entries: [{ sha: sha("a"), pr: null }] });
    };
    await main({ env, fetcher, log() {}, warn() {} });
    expect(calls.map(([m, u]) => `${m} ${new URL(u).pathname}`)).toEqual(["GET /api/changelog/credits", "POST /graphql", "POST /api/changelog/credits"]);
    expect(new URL(calls[0][1]).searchParams.get("rule")).toBe(ruleId());
    expect(JSON.parse(calls[2][2])).toEqual({ rule: ruleId(), credits: [{ sha: sha("a"), contributors: [{ id: "gh-838698", login: "drodio" }] }] });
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
