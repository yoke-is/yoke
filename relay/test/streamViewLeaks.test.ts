import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectLog } from "../src/projectLog";
import type { Level } from "../src/redact";
import { type Context, hidden, type Person, sipHash, StreamView, WITHHELD } from "../src/streamView";
import { call, mockClerk, named, person, project } from "./projectFixture";

// Values of known shape (ids, a tracker's words), names the log learns, and markers, under Hide.
const HOST = "user_hollis";
const host: Person = { id: HOST, name: "Hollis Quent", role: "owner" };
const roster: Person[] = [host, { id: "user_dana", name: "Dana Example", role: "collaborator" }, { id: "user_rowan", name: "Rowan Fakename", role: "collaborator" }];
const ctx = (level: Level, more: Partial<Context> = {}): Context => ({ level, host, members: roster, project: "Yoke", ...more });
let n = 0;
const rid = () => `req${String(++n).padStart(16, "0")}`;

function withLog<T>(run: (log: ProjectLog) => T | Promise<T>): Promise<T> {
  return runInDurableObject(env.CREDITS.get(env.CREDITS.newUniqueId()), (_, state) => run(new ProjectLog(state.storage, {}, () => HOST, () => {})));
}

function people(log: ProjectLog) {
  for (const m of roster.slice(1)) log.member(m.id, m.role!, m.name);
}

/** Everything a viewer can read of the project, as one string. */
function everything(view: StreamView, c: Context): string {
  const out: unknown[] = [view.project(c), view.tasks(c), view.channels(c), view.members(c), view.since(c, 0)];
  for (const ch of view.channels(c).channels) out.push(view.messages(c, ch.id as string, Number.MAX_SAFE_INTEGER));
  for (const t of view.tasks(c).tasks) if (typeof t.id === "string") out.push(view.taskWithChanges(c, t.id));
  return JSON.stringify(out);
}

function imported(log: ProjectLog, tasks: Record<string, unknown>[], author = "Hollis Quent") {
  const { import: run, ...held } = log.stageImport({ tasks: tasks.map((t) => ({ ...t, comments: [{ author, text: "Done.", created_at: "2026-12-01T00:00:00Z" }] })) }).body as Record<string, unknown>;
  log.finishImport({ user: HOST }, { import: run, ...held });
}

const titles = (view: StreamView, c: Context) => view.tasks(c).tasks.map((t) => t.title);

it("withholds a task whose id, parent, link, status or kind would be hidden, and sends none of those values", () =>
  withLog((log) => {
    people(log);
    const key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    imported(log, [
      { id: key, title: "Keyed" },
      { id: "dana.example", title: "Named" },
      { id: "yoke-26fvy.4", title: "Child", parent: "dana.example" },
      { id: "yoke-26fvy.5", title: "Linked", dependencies: [{ depends_on_id: "4155550134", type: "blocks" }] },
      { id: "yoke-26fvy.6", title: "Stated", status: "dana_example" },
      { id: "yoke-26fvy.7", title: "Kinded", issue_type: "rowan" },
      { id: "yoke-26fvy.9", title: "Typed", dependencies: [{ depends_on_id: "yoke-26fvy.8", type: "dana_example" }] },
      { id: "yoke-26fvy.8", title: "Plain", status: "in_progress", issue_type: "bug", dependencies: [{ depends_on_id: "yoke-26fvy.7", type: "discovered-from" }] },
    ]);
    const made = (log.createTask({ user: HOST }, { title: "Made here" }).body as { id: string }).id;
    const view = new StreamView(log, "s1");
    const sent = everything(view, ctx("full"));
    for (const never of [key, "ghp_", "dana", "Dana", "4155550134", "rowan"]) expect(sent, never).not.toContain(never);
    expect(titles(view, ctx("full"))).toEqual(["Not shown in the live stream", "Not shown in the live stream", "Not shown in the live stream", "Not shown in the live stream", "Not shown in the live stream", "Not shown in the live stream", "Not shown in the live stream", "Plain", "Made here"]);
    const shown = view.tasks(ctx("full")).tasks;
    // A withheld task keeps its id when that is fine to send, so the board still holds its place.
    expect(shown.map((t) => t.id)).toEqual([undefined, undefined, "yoke-26fvy.4", "yoke-26fvy.5", "yoke-26fvy.6", "yoke-26fvy.7", "yoke-26fvy.9", "yoke-26fvy.8", made]);
    expect(shown[7]).toMatchObject({ status: "in_progress", issue_type: "bug", dependencies: [{ depends_on_id: "yoke-26fvy.7", type: "discovered-from" }] });
    // Nothing is hidden at `none`.
    expect(titles(view, ctx("none"))).toEqual(["Keyed", "Named", "Child", "Linked", "Stated", "Kinded", "Typed", "Plain", "Made here"]);
  }));

it("sends a tracker's own words as they are, whatever the people are called", () =>
  withLog((log) => {
    const odd = [host, { id: "user_open", name: "Open Bug", role: "viewer" }, { id: "user_block", name: "Blocks Task", role: "viewer" }];
    for (const m of odd.slice(1)) log.member(m.id, m.role!, m.name);
    imported(log, [{ id: "yoke-1", title: "One", status: "open", issue_type: "bug" }, { id: "yoke-2", title: "Two", issue_type: "task", dependencies: [{ depends_on_id: "yoke-1", type: "blocks" }] }]);
    const tasks = new StreamView(log, "s1").tasks(ctx("full", { members: odd })).tasks;
    expect(tasks).toMatchObject([{ title: "One", status: "open", issue_type: "bug" }, { title: "Two", issue_type: "task", dependencies: [{ depends_on_id: "yoke-1", type: "blocks" }] }]);
  }));

it("sends a message's and a request's id under Hide only as this stream's alias of it", () =>
  withLog((log) => {
    people(log);
    const phone = "415-555-0134-dana-example";
    const random = "dd5885fb899748f2ba17a9314630f8a8";
    log.post({ user: "user_dana" }, phone, { text: "First" }, () => true);
    log.post({ user: "user_dana" }, random, { text: "Do it", to: { member: HOST, agent: "maple" }, re: phone }, () => true);
    log.stopRequests({ user: HOST }, {});
    const at = (view: StreamView, level: Level) => view.since(ctx(level), 0).events;
    const one = new StreamView(log, "0123456789abcdef0123456789abcdef");
    const events = at(one, "full");
    const sent = JSON.stringify(events);
    // With their hyphens: bare digits can turn up in an event's time or in an alias.
    for (const never of ["415-", "-555-", "-0134", "dana", random]) expect(sent, never).not.toContain(never);
    const first = events.find((e) => e.kind === "message" && e.data.text === "First")!;
    const ask = events.find((e) => e.kind === "message" && e.data.text === "Do it")!;
    const request = events.find((e) => e.kind === "request")!;
    expect(first.data.id).toMatch(/^[0-9a-f]{16}$/);
    // The same id is the same alias wherever it is, so a reply and a request still point at theirs.
    expect(ask.data.re).toBe(first.data.id);
    expect(request.data.id).toBe(ask.data.id);
    expect(at(one, "floor").find((e) => e.kind === "message")!.data.id).toBe(first.data.id);
    // Another stream's aliases are its own; at `none` ids are as they are.
    expect(at(new StreamView(log, "fedcba9876543210fedcba9876543210"), "full").find((e) => e.kind === "message")!.data.id).not.toBe(first.data.id);
    expect(at(one, "none").find((e) => e.kind === "message")!.data.id).toBe(phone);
    // A view made after a restart gives the same aliases.
    expect(at(new StreamView(log, "0123456789abcdef0123456789abcdef"), "full").find((e) => e.kind === "message")!.data.id).toBe(first.data.id);
  }));

it("keys a stream's aliases with a secret of the log's, not with the stream id every viewer has", async () => {
  const alias = () =>
    withLog((log) => {
      log.post({ user: HOST }, "dd5885fb899748f2ba17a9314630f8a8", { text: "Hi" }, () => true);
      return new StreamView(log, "0123456789abcdef0123456789abcdef").since(ctx("full"), 0).events.find((e) => e.kind === "message")!.data.id;
    });
  const [one, two] = [await alias(), await alias()];
  expect(one).toMatch(/^[0-9a-f]{16}$/);
  expect(two).not.toBe(one);
});

it("computes SipHash-2-4 as its paper does", () => {
  const key: [bigint, bigint] = [0x0706050403020100n, 0x0f0e0d0c0b0a0908n];
  const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => i);
  expect(sipHash(key, bytes(0))).toBe(0x726fdb47dd0e0e31n);
  expect(sipHash(key, bytes(15))).toBe(0xa129ca6149be45e5n);
  expect(sipHash(key, bytes(63))).toBe(0x958a324ceb064572n);
});

it("leaves out a marker that taking another out makes, in time linear in the text", () => {
  expect(hidden("Hi <!-- <!-- yoke:a -->yoke:secret --> there")).toBe("Hi  there");
  expect(hidden(`Hi ${"<!-- ".repeat(6)}<!-- yoke:a -->${"yoke:b -->".repeat(6)} there`)).toBe("Hi <!-- <!--");
  const text = `${"<!-- ".repeat(20_000)}<!-- yoke:a -->${"yoke:b -->".repeat(20_000)}`;
  const start = performance.now();
  expect(hidden(text)).not.toContain("yoke:");
  expect(performance.now() - start).toBeLessThan(500);
});

it("leaves out an inline picture's address however long its alt text", () => {
  const alt = "a picture of the plan ".repeat(60);
  expect(hidden(`See ![${alt}](data:text/plain,secret-words) and ![${alt}](yoke-image:abc123)`)).toBe(`See ![${alt}] [Image omitted] and ![${alt}] [Image omitted]`);
});

it("leaves out an inline picture's address however it is written, as the Mac does", () => {
  for (const [text, want] of [
    ["a ![two\nlines](data:text/plain,SECRET) b", "a ![two\nlines] [Image omitted] b"],
    ["a ![x [y]](yoke-image:SECRET) b", "a ![x [y]] [Image omitted] b"],
    ["a ![x](data:text/plain,one SECRET) b", "a [Image omitted] b"],
    ['a ![x](data:text/plain,y "SECRET (1) :)") b', "a [Image omitted] b"],
    ["a ![x](<data:text/plain,one SECRET>) b", "a [Image omitted] b"],
    ["a ![x](< DATA:text/plain,SECRET> 'SECRET') b", "a [Image omitted] b"],
    ['a ![x](data:image/svg+xml,<svg a="b" c="rotate(4)">SECRET</svg>) b', "a [Image omitted] b"],
    ["a ![x](data:text/plain,f(1) SECRET) b (c)", "a [Image omitted] b (c)"],
    ["a ![x](data:text/plain,Case\\)SECRET) b", "a [Image omitted] b"],
    ["a ![x](data:image/png,Case\\)SECRET) b", "a [Image omitted] b"],
    ['a ![x](data:text/plain,y "S\\")SECRET" (\\)SECRET)) b', "a [Image omitted] b"],
    ["a ![x](<data:text/plain,y\\>\\)SECRET>) b", "a [Image omitted] b"],
    ["a ![x](data:text/plain,((1)) SECRET\nb", "a [Image omitted]\nb"],
    ["a [x](https://example.com/data:1) b", "a [x](https://example.com/data:1) b"],
  ]) expect(hidden(text), text).toBe(want);
});

it("shows the ids of a prefix every imported id shares, whoever is named like it, and hides the name in text", () =>
  withLog((log) => {
    people(log);
    imported(log, [{ id: "acme-app-1", title: "Acme app: one", created_by: "acme_app" }, { id: "acme-app-2", title: "Two, by wren", created_by: "acme", assignee: "wren" }], "wren");
    log.createTask({ user: HOST }, { title: "Made here" });
    const sent = new StreamView(log, "s1").tasks(ctx("full")).tasks;
    expect(sent.slice(0, 2)).toMatchObject([
      { id: "acme-app-1", title: "\uE000n8\uE001: one", created_by: "\uE000n8\uE001" },
      { id: "acme-app-2", title: "Two, by \uE000n4\uE001", created_by: "\uE000n4\uE001", assignee: "\uE000n4\uE001" },
    ]);
  }));

it("hides a person's name in text when every imported id starts with it, and in the rest of an id", () =>
  withLog((log) => {
    people(log);
    imported(log, [{ id: "maria-lopez-1", title: "Ask @maria.lopez or María López", created_by: "maria.lopez" }, { id: "maria-lopez-2", title: "Two", parent: "maria-lopez-1" }, { id: "maria-lopez-maria-lopez", title: "Three" }]);
    log.post({ user: HOST }, rid(), { text: "maria-lopez has maria-lopez-1" }, () => true);
    log.changeTask({ user: HOST }, "maria-lopez-2", { priority: 1 });
    const view = new StreamView(log, "s1");
    const c = ctx("full");
    expect(view.tasks(c).tasks.map((t) => [t.id, t.title, t.parent ?? null])).toEqual([
      ["maria-lopez-1", "Ask @\uE000n12\uE001 or \uE000n12\uE001", null],
      ["maria-lopez-2", "Two", "maria-lopez-1"],
      [undefined, WITHHELD, null],
    ]);
    expect(view.messages(c, "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.text).toBe("\uE000n12\uE001 has \uE000n12\uE001-1");
    expect(view.since(c, 0).events.at(-1)).toMatchObject({ ref: "maria-lopez-2", data: { priority: 1 } });
  }));

it("withholds an id with a handle in it that not every id shares, or that is a member's name", () =>
  withLog((log) => {
    people(log);
    // One task and its children are one id, so nothing says what its prefix is.
    imported(log, [{ id: "wren-1.1", title: "One", created_by: "wren" }, { id: "wren-1.2", title: "Two" }]);
    const ids = () => new StreamView(log, "s1").tasks(ctx("full")).tasks.map((t) => t.id);
    expect(ids()).toEqual([undefined, undefined]);
  }).then(() => withLog((log) => {
    people(log);
    imported(log, [{ id: "wren-1", title: "One", created_by: "wren" }, { id: "wren-2", title: "Two" }, { id: "old-3", title: "Three" }]);
    expect(new StreamView(log, "s1").tasks(ctx("full")).tasks.map((t) => t.id)).toEqual([undefined, undefined, "old-3"]);
  })).then(() => withLog((log) => {
    people(log);
    imported(log, [{ id: "dana-1", title: "One" }, { id: "dana-2", title: "Two" }]);
    expect(new StreamView(log, "s1").tasks(ctx("full")).tasks.map((t) => t.id)).toEqual([undefined, undefined]);
  })));

it("hides a person an import names by a plain handle or an address, and never an accented host", () =>
  withLog((log) => {
    const zoe = { ...host, name: "Zoë Quent" };
    imported(log, [
      { id: "old-1", title: "Ask José García", created_by: "jose.garcia" },
      { id: "old-2", title: "Ask Priya Natarajan and Zoë", created_by: "priya.natarajan@example.com", assignee: "zoe" },
      { id: "priya_natarajan.1", title: "Hers" },
    ], "zoe");
    const tasks = new StreamView(log, "s1").tasks(ctx("full", { host: zoe, members: [zoe] })).tasks;
    expect(tasks.map((t) => [t.id, t.title])).toEqual([
      ["old-1", "Ask \uE000n12\uE001"],
      ["old-2", "Ask \uE000n16\uE001 and Zoë"],
      [undefined, WITHHELD],
    ]);
  }));

it("leaves the host's own first name in view when an import spells it plainly", () =>
  withLog((log) => {
    imported(log, [{ id: "old-1", title: "Ask Łukasz and Lukasz", created_by: "lukasz" }], "lukasz");
    const lukasz = { ...host, name: "Łukasz Quent" };
    expect(new StreamView(log, "s1").tasks(ctx("full", { host: lukasz, members: [lukasz] })).tasks[0].title).toBe("Ask Łukasz and Lukasz");
  }));

it("says at which level it answers, so a viewer knows when what it holds is from another", () =>
  withLog((log) => {
    people(log);
    const id = rid();
    log.post({ user: HOST }, id, { text: "First" }, () => true);
    const view = new StreamView(log, "s1");
    const read = (level: Level) => view.since(ctx(level), 0);
    const first = (level: Level) => read(level).events.find((e) => e.data.text === "First")!.data.id;
    expect([read("none").level, read("full").level]).toEqual(["none", "full"]);
    // The same message, by an id that doesn't match across the change.
    expect(first("none")).toBe(id);
    expect(first("full")).toMatch(/^[0-9a-f]{16}$/);
  }));

it("keeps a member's earlier name in the log, so a stream started later goes on hiding it", () =>
  withLog((log) => {
    people(log);
    log.post({ user: HOST }, rid(), { text: "Dana Example ships today" }, () => true);
    const before = log.head();
    log.member("user_dana", "collaborator", "Dana Married");
    expect(log.head()).toBe(before + 1);
    // The same name and role again writes nothing.
    log.member("user_dana", "collaborator", "Dana Married");
    log.member("user_dana", "collaborator", undefined);
    expect(log.head()).toBe(before + 1);
    // A fresh view, as after the server restarts, knows only today's members.
    const now = [host, { id: "user_dana", name: "Dana Married", role: "collaborator" }];
    const said = new StreamView(log, "s1").messages(ctx("full", { members: now }), "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.text;
    expect(said).toBe("\uE000n12\uE001 ships today");
  }));

it("hides an imported handle only whole, and never the host's own name given by a tracker", () =>
  withLog((log) => {
    people(log);
    imported(log, [{ id: "yoke-26fvy.1", title: "Old", created_by: "yoke-old", assignee: "Hollis" }, { id: "yoke-26fvy.2", title: "Ask Priya Natarajan", created_by: "Priya Natarajan" }], "hollis");
    log.post({ user: HOST }, rid(), { text: "Hollis Quent: yoke-old left the yoke code at yoke-26fvy.1; Priya agreed" }, () => true);
    const view = new StreamView(log, "s1");
    const said = view.messages(ctx("full"), "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.text;
    expect(said).toBe("Hollis Quent: \uE000n8\uE001 left the yoke code at yoke-26fvy.1; \uE000n8\uE001 agreed");
    expect(view.project(ctx("full")).name).toBe("Yoke");
    expect(view.tasks(ctx("full")).tasks.map((t) => t.id)).toEqual(["yoke-26fvy.1", "yoke-26fvy.2"]);
  }));

it("hides an imported first.last handle as the full name it stands for, in text and in a task's id", () =>
  withLog((log) => {
    people(log);
    imported(log, [{ id: "yoke-1", title: "Ask Priya Natarajan", created_by: "priya.natarajan" }, { id: "priya_natarajan.1", title: "Hers" }]);
    log.post({ user: HOST }, rid(), { text: "Priya Natarajan and priya_natarajan say yoke" }, () => true);
    const view = new StreamView(log, "s1");
    const said = view.messages(ctx("full"), "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.text;
    expect(said).toBe("\uE000n16\uE001 and \uE000n16\uE001 say yoke");
    expect(everything(view, ctx("full"))).not.toMatch(/natarajan/i);
    expect(view.tasks(ctx("full")).tasks.map((t) => t.id)).toEqual(["yoke-1", undefined]);
  }));

it("sends an id that ends in a separator, unless a name is in it", () =>
  withLog((log) => {
    people(log);
    imported(log, [{ id: "yoke-26fvy.4.", title: "Dot" }, { id: "abc-", title: "Dash" }, { id: "dana_example_", title: "Named" }]);
    expect(new StreamView(log, "s1").tasks(ctx("full")).tasks.map((t) => t.id)).toEqual(["yoke-26fvy.4.", "abc-", undefined]);
  }));

it("withholds a later change to a task whose id is a name, which only the event's ref carries", () =>
  withLog((log) => {
    people(log);
    imported(log, [{ id: "dana.example", title: "Named" }]);
    log.changeTask({ user: HOST }, "dana.example", { priority: 1 });
    const view = new StreamView(log, "s1");
    const last = view.since(ctx("full"), 0).events.at(-1)!;
    expect(last).toMatchObject({ kind: "task", withheld: true, data: {} });
    expect(last).not.toHaveProperty("ref");
    expect(view.since(ctx("none"), 0).events.at(-1)).toMatchObject({ kind: "task", ref: "dana.example" });
  }));

it("hides a member whose name holds a placeholder delimiter or a marker", () =>
  withLog((log) => {
    const odd = [host, { id: "user_a", name: "Da\uE000na Example", role: "viewer" }, { id: "user_b", name: "Rowan <!-- yoke:x --> Fakename", role: "viewer" }];
    for (const m of odd.slice(1)) log.member(m.id, m.role!, m.name);
    log.post({ user: HOST }, rid(), { text: "Dana Example and Rowan  Fakename and Rowan" }, () => true);
    const said = new StreamView(log, "s1").messages(ctx("full", { members: odd }), "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.text;
    expect(said).not.toMatch(/Dana|Rowan|Fakename/);
  }));

it("takes a task's creator and assignee as names only from an import, not from the host's own tasks", () =>
  withLog((log) => {
    people(log);
    const lead = { user: HOST, agent: "lead" };
    const { id } = log.createTask({ user: HOST }, { title: "One", assignee: "board" }).body as { id: string };
    log.createTask(lead, { title: "Two", assignee: "review" });
    log.changeTask({ user: HOST }, id, { assignee: "launch" });
    // An import's task can have an id of the server's own shape, and its creator isn't the host's id.
    imported(log, [{ id: "t-0123456789", title: "Three", created_by: "Priya Natarajan", assignee: "Tomas Reyes" }]);
    log.post({ user: HOST }, rid(), { text: "board review launch: Priya and Tomas Reyes" }, () => true);
    const said = new StreamView(log, "s1").messages(ctx("full"), "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.text;
    expect(said).toBe("board review launch: \uE000n8\uE001 and \uE000n12\uE001");
  }));

describe("a member's new name from Clerk", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    named.clear();
  });

  it("goes in the project log with the old one, so a stream started later hides both", async () => {
    mockClerk();
    const p = await project();
    const dana = await person("dana");
    named.set(dana.user, { first_name: "Dana", last_name: "Example" });
    await p.join(dana, "collaborator");
    named.set(dana.user, { first_name: "Dana", last_name: "Married" });
    expect((await call(dana, "POST", `/api/rooms/${p.room}/profile-changed`)).status).toBe(204);
    const names = await runInDurableObject(p.stub, (_, state) =>
      state.storage.sql.exec<{ name: string }>("SELECT json_extract(data, '$.name') AS name FROM events WHERE kind = 'member' AND ref = ? ORDER BY seq", dana.user).toArray().map((r) => r.name),
    );
    expect(names).toEqual(["Dana Example", "Dana Married"]);
  });
});
