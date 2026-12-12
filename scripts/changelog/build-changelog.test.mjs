import { describe, expect, it } from "vitest";
import { beadIds, callApi, CATEGORIES, choreReason, chunks, lateCommits, leak, partition, prompt, readCommits, sync, SYSTEM } from "./build-changelog.mjs";

const c = (o = {}) => ({ sha: "a".repeat(40), date: "2026-12-12T10:40:00-08:00", subject: "Board: drag cards (#42)", body: "", pr: 42, files: ["src/board.ts"], ...o });

describe("choreReason", () => {
  it("skips chores by subject and version bumps", () => {
    expect(choreReason(c({ subject: "chore: bump deps" }))).toBe("chore");
    expect(choreReason(c({ subject: "CI: cancel superseded runs" }))).toBe("chore");
    expect(choreReason(c({ subject: "docs(readme): typo" }))).toBe("chore");
    expect(choreReason(c({ subject: "Release 0.1.6 (#89)" }))).toBe("version bump");
  });
  it("skips commits that touch no product file", () => {
    expect(choreReason(c({ files: [".github/workflows/ci.yml", "README.md", "src/x.test.ts", "scripts/tests/a.sh"] }))).toBe("no product files");
  });
  it("counts markdown inside the app as product, and leaves style or build subjects to the model", () => {
    expect(choreReason(c({ files: ["src-tauri/preamble/v1.md"] }))).toBeNull();
    expect(choreReason(c({ subject: "Style: tighter rail spacing" }))).toBeNull();
    expect(choreReason(c({ subject: "Build: ship the voice model" }))).toBeNull();
  });
  it("keeps product changes, whatever the subject says", () => {
    expect(choreReason(c())).toBeNull();
    expect(choreReason(c({ subject: "Merge polled threads instead of overwriting lines" }))).toBeNull();
    expect(choreReason(c({ files: ["README.md", "src-tauri/src/lib.rs"] }))).toBeNull();
    expect(choreReason(c({ files: [] }))).toBeNull();
  });
});

describe("readCommits", () => {
  it("reads sha, date, subject, body, PR number and files from git log", () => {
    const log = "\x1e" + "b".repeat(40) + "\x1f2026-12-12T10:40:00-08:00\x1fBoard: drag cards (#42)\x1fLine one\nLine two\n\x1f\n\nsrc/board.ts\nsrc/board.test.ts\n" +
      "\x1e" + "c".repeat(40) + "\x1f2026-12-11T09:00:00-08:00\x1fFirst commit\x1f\x1f\n\nREADME.md\n";
    let args;
    const out = readCommits((a) => { args = a; return log; }, 10);
    expect(args).toContain("-n10");
    expect(out).toEqual([
      { sha: "b".repeat(40), date: "2026-12-12T10:40:00-08:00", subject: "Board: drag cards (#42)", body: "Line one\nLine two", pr: 42, files: ["src/board.ts", "src/board.test.ts"] },
      { sha: "c".repeat(40), date: "2026-12-11T09:00:00-08:00", subject: "First commit", body: "", pr: null, files: ["README.md"] },
    ]);
  });
});

describe("partition", () => {
  const batch = [c(), c({ sha: "b".repeat(40), pr: null })];
  it("turns the reply into entries and skips, keeping only known areas and types", () => {
    const text = `Here you go: [
      {"commit":"aaaaaaaaaa","title":" Drag cards ","summary":"Move cards.","bullets":["a","b","c","d","e",1],"changeType":"odd","categories":["board","nope","chat","voice","agents"]},
      {"commit":"bbbbbbbbbb","skip":true},
      {"commit":"cccccccccc","title":"stray"}
    ]`;
    const { entries, skipped } = partition(text, batch);
    expect(skipped).toEqual([{ sha: "b".repeat(40), reason: "not user-facing" }]);
    expect(entries).toEqual([{
      sha: "a".repeat(40), pr: 42, shippedAt: "2026-12-12T10:40:00-08:00", title: "Drag cards", summary: "Move cards.",
      bullets: ["a", "b", "c", "d"], changeType: "enhancement", categories: ["board", "chat", "voice"],
    }]);
  });
  it("leaves a commit the reply doesn't name for the next run, and counts a repeat once", () => {
    const { entries, skipped } = partition('[{"commit":"aaaaaaaaaa","title":"x","summary":"y"},{"commit":"aaaaaaaaaa","skip":true}]', batch);
    expect(entries.map((e) => e.sha)).toEqual(["a".repeat(40)]);
    expect(skipped).toEqual([]);
  });
  it("holds an entry that repeats a bead id its commit named", () => {
    const named = [c({ subject: "Board: drag", body: "Cards move between columns (yoke-dqq)." })];
    const r = partition('[{"commit":"aaaaaaaaaa","title":"Drag","summary":"Closes yoke-dqq."}]', named);
    expect(r.held).toEqual([{ sha: "a".repeat(40), why: "a bead id" }]);
  });
  it("ignores a commit id under 7 characters rather than guess", () => {
    const { entries, skipped } = partition('[{"commit":"a","title":"x","summary":"y"},{"commit":"bbbbbb","skip":true}]', batch);
    expect([entries, skipped]).toEqual([[], []]);
  });
  it("holds back an entry that names a person, a key, a path, a PR or a bead", () => {
    const r = partition('[{"commit":"aaaaaaaaaa","title":"Fix","summary":"Thanks to dana@example.com"},{"commit":"bbbbbbbbbb","title":"Ok","summary":"Cards drag."}]', batch);
    expect(r.held).toEqual([{ sha: "a".repeat(40), why: "an email address" }]);
    expect(r.entries.map((e) => e.sha)).toEqual(["b".repeat(40)]);
  });
});

describe("leak", () => {
  const e = (summary) => ({ title: "Title", summary, bullets: [] });
  const none = new Set();
  it.each([
    ["Uses sk-ant-abcdefgh12345", "a key"],
    ["Commit 4329116aa0bb12cd changed it", "a long hex string"],
    ["Fixed in src/board.ts today", "a file path"],
    ["Shipped in #85", "a PR number"],
  ])("%s → %s", (summary, why) => expect(leak(e(summary), none)).toBe(why));
  it("passes plain language, including numbers and slashes in prose", () => {
    expect(leak(e("Voice sends after 3 s, and on/off toggles work. Up to 40 agents."), none)).toBeNull();
    expect(leak({ title: "Drag cards", summary: "Move cards between columns.", bullets: ["Works with 2 or more boards"] }, none)).toBeNull();
    expect(leak(e("A Yoke-like flow, Yoke-wide settings, and yoke-wide defaults."), none)).toBeNull();
    expect(leak(e("Agents can read/write/edit/delete/rename/move files and folders."), none)).toBeNull();
    expect(leak(e("Undo/redo works everywhere, including drag-and-drop-between-columns-and-boards."), none)).toBeNull();
    expect(leak(e("Adds one-click-setup-for-2-or-more-agents and 3-column-drag-and-drop-between-boards."), none)).toBeNull();
    expect(leak(e("Served from cdn-images-2-for-every-mac-and-every-team-member.example"), none)).toBeNull();
    expect(leak(e("Runs in the yoke-app window, Yoke-v2 and Yoke-2025 style words pass."), none)).toBeNull();
  });
  it.each([
    ["Token aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z", "a long token"],
    ["Base64 QWxhZGRpbjpvcGVuIHNlc2FtZQ+/aBcD1234xyZ", "a long token"],
    ["Token 3f9k2m8q1z7x4c6v0b5n8m2l4k6j9h1g3f5d7s9a", "a long token"],
    ["Fixes yoke-9m2", "a bead id"],
    ["Closes yoke-xlr.34", "a bead id"],
  ])("still catches %s", (summary, why) => {
    expect(leak(e(summary), none)).toBe(why);
  });
  it("holds an entry that names a bead id from its own commits, whatever its shape", () => {
    const ids = beadIds([c({ subject: "Remote agents: rename (yoke-xlr.34) (#85)", body: "Also fixes the yoke-desktop window (yoke-dqq, bd-a3f8.2)" })]);
    expect([...ids]).toEqual(["yoke-xlr.34", "yoke-dqq", "bd-a3f8.2"]);
    expect(leak(e("The yoke-desktop window opens faster"), ids)).toBeNull();
    for (const summary of ["Closes Yoke-DQQ", "Fixes yoke-xlr.34", "See bd-a3f8.2"]) expect(leak(e(summary), ids)).toBe("a bead id");
    expect(leak(e("Works in the yoke-app window"), ids)).toBeNull();
    expect([...beadIds([c({ subject: "x", body: "", files: ["src/yoke-server.ts"] })])]).toEqual([]);
    expect(leak(e("Fixes bd-2fa"), none)).toBe("a bead id");
    expect(leak(e("Closes yoke-xyz"), none)).toBeNull();   // a letters-only id no commit named: left to the prompt
  });
});

describe("sync", () => {
  const NOW = Date.parse("2026-12-12T20:00:00Z");
  const reply = (batch) => JSON.stringify(batch.map((b) => ({ commit: b.sha.slice(0, 10), title: `T ${b.sha[0]}`, summary: "S", changeType: "feature", categories: ["board"] })));
  const run = async (fresh, opts = {}) => {
    const posts = [];
    const r = await sync({ fresh, llm: async (b) => reply(b), post: async (p) => { posts.push(p); return p.entries.length; }, limit: 40, now: NOW, log: () => {}, ...opts });
    return { r, posts };
  };
  it("emails only recent entries; older ones and chores are stored as history", async () => {
    const { r, posts } = await run([
      c({ sha: "a".repeat(40), date: "2026-12-12T10:00:00Z" }),
      c({ sha: "b".repeat(40), date: "2026-12-01T10:00:00Z" }),
      c({ sha: "d".repeat(40), subject: "CI: faster", files: [".github/workflows/ci.yml"] }),
    ]);
    expect(posts.map((p) => [p.backfill, p.entries.map((e) => e.sha[0]), p.skipped.map((s) => s.sha[0])]))
      .toEqual([[true, ["b"], ["d"]], [false, ["a"], []]]);
    expect(r).toMatchObject({ inserted: 2, news: 1, skipped: 1, allFailed: false });
  });
  it("emails at most 10 entries from one run, the newest; an entry with no readable date is never emailed", async () => {
    const fresh = Array.from({ length: 12 }, (_, i) => c({ sha: (i + 1).toString(16).repeat(40), date: new Date(NOW - (i + 1) * 60_000).toISOString() }));
    const warned = [];
    const { posts } = await run(fresh, { warn: (m) => warned.push(m) });
    const mailed = posts.filter((p) => !p.backfill).flatMap((p) => p.entries.map((e) => e.sha[0]));
    expect(mailed).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "a"]);
    expect(warned).toEqual(["2 recent entries over this run's limit of 10 emails are stored without an email."]);
    const undated = await run([c({ date: "not a date" })]);
    expect(undated.posts.map((p) => p.backfill)).toEqual([true]);
  });
  it("warns about a held-back entry and leaves its commit for the next run", async () => {
    const warned = [];
    const { posts } = await run([c({ date: "2026-12-12T10:00:00Z" })], { llm: async (b) => JSON.stringify([{ commit: b[0].sha.slice(0, 10), title: "x", summary: "see #12" }]), warn: (m) => warned.push(m) });
    expect(warned).toEqual(["aaaaaaaaaa held back: its entry contained a PR number; written again next run."]);
    expect(posts.flatMap((p) => [...p.entries, ...p.skipped])).toEqual([]);
  });
  it("fails the run when yoke.is refuses a post", async () => {
    await expect(run([c()], { post: async () => { throw new Error("HTTP 422"); } })).rejects.toThrow("HTTP 422");
  });
  it("on a backfill, nothing is emailed", async () => {
    const { posts } = await run([c({ date: "2026-12-12T10:00:00Z" })], { backfill: true });
    expect(posts.every((p) => p.backfill)).toBe(true);
  });
  it("still stores chores when every model batch fails, and says so", async () => {
    const { r, posts } = await run([c(), c({ sha: "d".repeat(40), subject: "chore: x" })], { llm: async () => { throw new Error("529"); } });
    expect(r.allFailed).toBe(true);
    expect(posts[0].skipped.map((s) => s.sha[0])).toEqual(["d"]);
  });
  it("sends at most `limit` commits to the model", async () => {
    const seen = [];
    await run(Array.from({ length: 12 }, (_, i) => c({ sha: i.toString(16).repeat(40) })), { limit: 9, llm: async (b) => { seen.push(b.length); return reply(b); } });
    expect(seen).toEqual([8, 1]);
  });
});

describe("callApi", () => {
  const ok = () => new Response(JSON.stringify({ content: [{ type: "text", text: "[]" }] }), { status: 200 });
  it("retries a rate limit as long as Retry-After asks, and a dropped connection, then gives up after 3 tries", async () => {
    const waits = [];
    const replies = [new Response("busy", { status: 429, headers: { "retry-after": "7" } }), "drop", ok()];
    const f = async () => { const r = replies.shift(); if (r === "drop") throw new TypeError("fetch failed"); return r; };
    expect(await callApi([c()], { fetch: f, wait: async (ms) => waits.push(ms), key: "k" })).toBe("[]");
    expect(waits).toEqual([7000, 30000]);
    const always = async () => new Response("down", { status: 503 });
    await expect(callApi([c()], { fetch: always, wait: async () => {}, key: "k" })).rejects.toThrow("HTTP 503");
  });
  it("retries a timeout and a dropped connection, and gives up after 3 tries", async () => {
    const waits = [];
    const errs = [new DOMException("", "TimeoutError"), new TypeError("fetch failed")];
    const f = async () => { if (errs.length) throw errs.shift(); return ok(); };
    expect(await callApi([c()], { fetch: f, wait: async (ms) => waits.push(ms), key: "k" })).toBe("[]");
    expect(waits).toEqual([15000, 30000]);
    let calls = 0;
    const never = async () => { calls++; throw new TypeError("fetch failed"); };
    await expect(callApi([c()], { fetch: never, wait: async () => {}, key: "k" })).rejects.toThrow("fetch failed");
    expect(calls).toBe(3);
  });
  it("does not retry a fault of its own", async () => {
    let calls = 0;
    const f = async () => { calls++; throw new RangeError("bug"); };
    await expect(callApi([c()], { fetch: f, wait: async () => {}, key: "k" })).rejects.toThrow("bug");
    expect(calls).toBe(1);
  });
  it("does not retry a refused request", async () => {
    let calls = 0;
    const f = async () => { calls++; return new Response("bad", { status: 400 }); };
    await expect(callApi([c()], { fetch: f, wait: async () => {}, key: "k" })).rejects.toThrow("HTTP 400");
    expect(calls).toBe(1);
  });
});

describe("lateCommits", () => {
  it("flags commits older than 2 hours only", () => {
    const now = Date.parse("2026-12-12T20:00:00Z");
    const fresh = [c({ sha: "1".repeat(40), date: "2026-12-12T17:59:00Z" }), c({ sha: "2".repeat(40), date: "2026-12-12T18:01:00Z" })];
    expect(lateCommits(fresh, now).map((x) => x.sha[0])).toEqual(["1"]);
  });
});

describe("errors", () => {
  it("throws on a reply with no JSON array, so the batch is retried", () => {
    expect(() => partition("sorry", [c()])).toThrow(SyntaxError);
  });
});

describe("prompt and chunks", () => {
  it("gives the model short shas, subjects, bodies and files, and the areas yoke.is knows", () => {
    const p = prompt([c({ body: "x\n\ny" })]);
    expect(p).toContain("1. commit aaaaaaaaaa\nsubject: Board: drag cards (#42)\nbody: x y\nfiles: src/board.ts");
    for (const slug of CATEGORIES) expect(SYSTEM).toContain(`"${slug}"`);
    expect(SYSTEM).toMatch(/NO PII/);
  });
  it("splits entries and skips into posts of at most 100 items", () => {
    const parts = chunks(Array.from({ length: 150 }, (_, i) => ({ sha: String(i) })), [{ sha: "s" }]);
    expect(parts.map((p) => [p.entries.length, p.skipped.length])).toEqual([[100, 0], [50, 1]]);
  });
});
