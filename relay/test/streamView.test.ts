import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import corpus from "../../test-fixtures/stream-redaction.json";
import { LEASE_KINDS, OUTCOMES } from "../src/leases";
import logSource from "../src/projectLog.ts?raw";
import { HISTORY_FIELDS, ProjectLog, TASK_FIELDS } from "../src/projectLog";
import type { Level } from "../src/redact";
import { changeStream, createStream, endStream } from "../src/streams";
import { CACHE_EVENTS, type Context, EVENT_RULES, FIELD_MAX, FIT_TASKS, hidden, type Person, StreamView, unruled, WITHHELD } from "../src/streamView";

type Case = { name: string; input: string; hidden: [string, string][]; floor?: boolean };
const positives = corpus.positives as Case[];

// The people the corpus was written for (src-tauri/src/redact.rs, relay/test/redact.test.ts).
const HOST = "user_hollis";
const host: Person = { id: HOST, name: "Hollis Quent", role: "owner", photo: "https://img.clerk.test/hollis", online: true };
const roster: Person[] = [
  host,
  { id: "user_dana", name: "Dana Example", role: "collaborator", photo: "https://img.clerk.test/dana" },
  { id: "user_rowan", name: "Rowan Fakename", role: "collaborator" },
  { id: "user_maple", name: "Maple Testperson", role: "viewer" },
  { id: "user_zoe", name: "Zoë Smith", role: "collaborator" },
];
const ctx = (level: Level, more: Partial<Context> = {}): Context => ({ level, host, members: roster, project: "Launch", ...more });
let n = 0;
const rid = () => `req${String(++n).padStart(16, "0")}`;

/** A fresh project log, in a Durable Object's storage, for `run`. */
function withLog<T>(run: (log: ProjectLog, sql: SqlStorage) => T | Promise<T>): Promise<T> {
  return runInDurableObject(env.CREDITS.get(env.CREDITS.newUniqueId()), (_, state) => run(new ProjectLog(state.storage, {}, () => HOST, () => {}), state.storage.sql));
}

/** The project's people, its two agents (each named by a write or a channel), and its General chat. */
function people(log: ProjectLog) {
  for (const m of roster.slice(1)) log.member(m.id, m.role!, m.name);
  log.post({ user: HOST, agent: "maple" }, rid(), { text: "Ready." }, () => true);
  log.setChannel({ user: HOST }, null, { name: "Builds", agents: ["otter"] }, roster.map((m) => m.id));
}

/** Every string a viewer would be sent by each read, run together. */
function everything(view: StreamView, c: Context): string {
  const out: unknown[] = [view.project(c), view.tasks(c), view.channels(c), view.members(c)];
  for (const ch of view.channels(c).channels) out.push(view.messages(c, ch.id as string, Number.MAX_SAFE_INTEGER));
  for (const t of view.tasks(c).tasks) out.push(view.taskWithChanges(c, t.id as string));
  for (let since = 0; ;) {
    const page = view.since(c, since);
    out.push(page);
    if (!page.more) break;
    since = page.seq;
  }
  const strings: string[] = [];
  const walk = (v: unknown) => {
    // The ids the server makes are random hex, which can hold a short original such as `abc`.
    if (typeof v === "string") strings.push(/^[ct]-[0-9a-f]{10}$/.test(v) ? "" : v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (walk(k), walk(x));
  };
  walk(out);
  return strings.join("\u0001");
}

/** The corpus in every free-text place a stream projects: chat, task titles, descriptions and labels,
 *  channel names (those that fit a channel's 40 characters, up to the log's 50 channels), and
 *  the project's name. */
function seed(log: ProjectLog) {
  people(log);
  let channels = 1;
  for (const c of positives) {
    log.post({ user: "user_dana" }, rid(), { text: c.input }, () => true);
    log.createTask({ user: "user_dana" }, { title: c.input, description: `Steps:\n\n${c.input}`, ...(c.input.length <= 100 && { labels: [c.input] }) });
    // A setting's value alone is no secret: it is one only beside its name.
    const name = [c.input, ...c.hidden.filter(([kind]) => kind !== "v").map(([, h]) => h)].find((s) => s.length <= 40);
    if (name && channels++ < 49) log.setChannel({ user: HOST }, null, { name }, roster.map((m) => m.id));
    log.rename({ user: HOST }, c.input);
  }
}

/** What each positive shows when its hidden parts are taken out. */
const shown = (c: Case) => c.hidden.reduce((text, [, h]) => text.split(h).join("\u0001"), c.input);
/** Text the corpus shows at full, and at the floor, where a positive with nothing for the floor shows whole. */
const VISIBLE = { full: positives.map(shown), floor: positives.map((c) => (c.floor ? shown(c) : c.input)) };
/** Which of `originals` `sent` holds, leaving out those that are also ordinary text in the corpus at
 *  `level` (`abc` is hidden as a token's value and shown in a dashboard's path). */
const leaked = (sent: string, originals: string[], level: "full" | "floor") =>
  originals.filter((o) => sent.includes(o) && !VISIBLE[level].some((v) => v.includes(o)));
const floorHidden = positives.filter((c) => c.floor).flatMap((c) => c.hidden.map(([, h]) => h));
const allHidden = positives.flatMap((c) => c.hidden.map(([, h]) => h));

/** Every 6-character piece of `s`. */
const pieces = (s: string) => Array.from({ length: Math.max(0, s.length - 5) }, (_, i) => s.slice(i, i + 6));

it("hides every corpus positive at full, nor sends any six characters of a secret", () =>
  withLog((log) => {
    seed(log);
    const view = new StreamView(log, "s1");
    // A message's alias is 16 random hex digits, which can hold a short corpus value by chance.
    const aliases: string[] = [];
    for (let since = 0; ;) {
      const page = view.since(ctx("full"), since);
      for (const e of page.events) if (e.kind === "message" || e.kind === "request") aliases.push(...[e.data?.id, e.data?.re].filter((v): v is string => typeof v === "string"));
      if (!page.more) break;
      since = page.seq;
    }
    expect(aliases.length).toBeGreaterThan(0);
    const sent = aliases.reduce((s, a) => s.replaceAll(a, ""), everything(view, ctx("full"))) + positives.map((c) => view.project(ctx("full", { project: c.input })).name).join("\u0001");
    expect(leaked(sent, allHidden, "full")).toEqual([]);
    const secrets = positives.flatMap((c) => c.hidden.filter(([kind]) => kind === "s").map(([, h]) => h));
    expect(leaked(sent, secrets.flatMap(pieces), "full")).toEqual([]);
  }));

it("hides what the floor always hides at the floor, and sends members' text as it is when nothing is hidden", () =>
  withLog((log) => {
    seed(log);
    const floor = everything(new StreamView(log, "s1"), ctx("floor"));
    expect(leaked(floor, floorHidden, "floor")).toEqual([]);
    // At the floor a person's name is not hidden.
    expect(floor).toContain("Dana Example");
    const view = new StreamView(log, "s2");
    const none = view.tasks(ctx("none")).tasks;
    for (const c of positives) {
      const task = none.find((t) => t.title === c.input);
      expect(task, c.name).toBeDefined();
      expect(task!.description).toBe(`Steps:\n\n${c.input}`);
    }
    const said = view.messages(ctx("none"), "general", Number.MAX_SAFE_INTEGER).messages.map((m) => m.data.text);
    expect(said).toEqual(expect.arrayContaining(positives.map((c) => c.input).slice(-99)));
  }));

it("hides corpus positives in people's names, and leaves out their email and, under Hide, their id and photo", () =>
  withLog((log) => {
    people(log);
    const members: Person[] = [host, ...positives.map((c, i) => ({ id: `user_p${i}`, name: c.input, role: "collaborator", photo: `https://img.clerk.test/p${i}`, email: `p${i}@mail.test` }))];
    const full = new StreamView(log, "s1").members(ctx("full", { members }));
    const sent = JSON.stringify(full);
    expect(leaked(sent, allHidden, "full")).toEqual([]);
    expect(sent).not.toContain("@mail.test");
    expect(sent).not.toContain("user_p");
    expect(sent).not.toContain("img.clerk.test");
    // The host stays who they are.
    expect(full.members[0]).toEqual({ id: HOST, name: "Hollis Quent", role: "owner", online: true });
    const floor = new StreamView(log, "s2").members(ctx("floor", { members }));
    expect(leaked(JSON.stringify(floor), floorHidden, "floor")).toEqual([]);
    expect(floor.members[1]).toMatchObject({ id: "user_p0", photo: "https://img.clerk.test/p0" });
    // A photo is only ever an https address.
    const odd = new StreamView(log, "s3").members(ctx("floor", { members: [host, { id: "user_x", name: "X", photo: "javascript:alert(1)" }, { id: "user_y", name: "Y", photo: "https://img.clerk.test/\uE000s4\uE001" }] }));
    expect(odd.members.slice(1)).toEqual([{ id: "user_x", name: "X", role: null }, { id: "user_y", name: "Y", role: null }]);
    expect(JSON.stringify(floor)).not.toContain("@mail.test");
  }));

it("keeps the host's and the agents' names in view at full, and hides other people's names and ids", () =>
  withLog((log) => {
    people(log);
    log.post({ user: "user_dana" }, rid(), { text: "Hollis Quent asked maple and otter; Dana Example and Rowan will review.", to: { member: HOST, agent: "maple" } }, () => true);
    log.post({ user: HOST }, rid(), { text: "Thanks, Zoë Smith." }, () => true);
    const view = new StreamView(log, "s1");
    const [, asked, thanks] = view.messages(ctx("full"), "general", Number.MAX_SAFE_INTEGER).messages;
    expect(asked.data.text).toBe("Hollis Quent asked maple and otter; \uE000n12\uE001 and \uE000n8\uE001 will review.");
    expect(asked.by).toBeUndefined();
    expect(asked.data.to).toEqual({ member: HOST, agent: "maple" });
    expect(thanks).toMatchObject({ by: HOST, data: { text: "Thanks, \uE000n12\uE001." } });
    // The agent's write is named by its agent; the person whose agent it is isn't.
    const ready = view.messages(ctx("full"), "general", Number.MAX_SAFE_INTEGER).messages[0];
    expect(ready).toMatchObject({ by: HOST, agent: "maple", data: { text: "Ready." } });
    const members = view.members(ctx("full")).members;
    expect(members.map((m) => m.name)).toEqual(["Hollis Quent", "\uE000n12\uE001", "\uE000n16\uE001", "\uE000n16\uE001", "\uE000n12\uE001"]);
    expect(members.filter((m) => m.id)).toEqual([expect.objectContaining({ id: HOST })]);
    const joined = view.since(ctx("full"), 0).events.filter((e) => e.kind === "member");
    expect(joined.map((e) => [e.ref, e.data.name])).toEqual([[undefined, "\uE000n12\uE001"], [undefined, "\uE000n16\uE001"], [undefined, "\uE000n16\uE001"], [undefined, "\uE000n12\uE001"]]);
  }));

it("takes agents' names only from the creator's own writes, so a member can't unblur a person by naming an agent after them", () =>
  withLog((log) => {
    people(log);
    log.post({ user: "user_rowan" }, rid(), { text: "Dana Example's phone is new." }, () => true);
    log.post({ user: "user_rowan", agent: "Dana Example" }, rid(), { text: "Done." }, () => true);
    log.setChannel({ user: "user_rowan" }, null, { name: "Ops", agents: ["Zoë Smith"] }, roster.map((m) => m.id));
    log.post({ user: "user_rowan" }, rid(), { text: "Zoë Smith?", to: { member: HOST, agent: "Rowan Fakename" } }, () => true);
    const said = new StreamView(log, "s1").messages(ctx("full"), "general", Number.MAX_SAFE_INTEGER).messages.map((m) => m.data.text);
    expect(said).toEqual(["Ready.", "\uE000n12\uE001's phone is new.", "Done.", "\uE000n12\uE001?"]);
  }));

/** Brings `task` in from a tracker, with a comment by `author`. */
function imported(log: ProjectLog, task: Record<string, unknown>, author: string) {
  const { import: run, ...held } = log.stageImport({ tasks: [{ ...task, comments: [{ author, text: "Done.", created_at: "2026-12-01T00:00:00Z" }] }] }).body as Record<string, unknown>;
  log.finishImport({ user: HOST }, { import: run, ...held });
}

it("hides the people an imported tracker names, in their fields and in text, and never the host or a known agent", () =>
  withLog((log) => {
    people(log);
    imported(log, { id: "old-1", title: "Ask Priya Natarajan, then Tomas Reyes, then Wen Li", created_by: "Priya Natarajan", assignee: "Tomas Reyes" }, "Wen Li");
    imported(log, { id: "old-2", title: "Second", created_by: "Hollis Quent", assignee: "maple" }, "maple");
    const view = new StreamView(log, "s1");
    expect(everything(view, ctx("full"))).not.toMatch(/Priya|Natarajan|Tomas|Reyes|Wen|\bLi\b/);
    const [first, second] = view.tasks(ctx("full")).tasks;
    expect(first).toMatchObject({ title: "Ask \uE000n16\uE001, then \uE000n12\uE001, then \uE000n8\uE001", created_by: "\uE000n16\uE001", assignee: "\uE000n12\uE001" });
    expect(second).toMatchObject({ created_by: "Hollis Quent", assignee: "maple" });
    expect(view.tasks(ctx("none")).tasks[0]).toMatchObject({ created_by: "Priya Natarajan", assignee: "Tomas Reyes" });
  }));

it("hides a person's name field whole, whatever it says", () =>
  withLog((log) => {
    people(log);
    const names = ["maple", "Maple", "\u{1F984}", "...", "Dana <!-- yoke:x --> Example"];
    names.forEach((name, i) => log.member(`user_n${i}`, "viewer", name));
    const view = new StreamView(log, "s1");
    const c = ctx("full", { members: [host, ...names.map((name, i) => ({ id: `user_n${i}`, name, role: "viewer" }))] });
    const rows = view.members(c).members.slice(1).map((m) => m.name);
    const events = view.since(c, 0).events.filter((e) => e.kind === "member").slice(-names.length).map((e) => e.data.name);
    for (const said of [...rows, ...events]) expect(said).toMatch(/^\uE000n\d+\uE001$/);
    expect(rows).toHaveLength(names.length);
  }));

it("doesn't take an agent another member put in a channel for one the creator named, when the creator renames it", () =>
  withLog((log) => {
    people(log);
    const everyone = roster.map((m) => m.id);
    const { id } = log.setChannel({ user: "user_rowan" }, null, { name: "Ops", agents: ["Dana Example"] }, everyone).body as { id: string };
    log.setChannel({ user: HOST }, id, { name: "Operations" }, everyone);
    log.post({ user: HOST }, rid(), { text: "Dana Example called; birch is on it" }, () => true);
    const view = new StreamView(log, "s1");
    expect(everything(view, ctx("full"))).not.toContain("Dana Example");
    // One the creator adds is an agent.
    log.setChannel({ user: HOST }, id, { agents: ["Dana Example", "birch"] }, everyone);
    expect(view.messages(ctx("full"), "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.text).toBe("\uE000n12\uE001 called; birch is on it");
    expect(view.channels(ctx("full")).channels.at(-1)!.agents).toEqual(["\uE000n12\uE001", "birch"]);
  }));

it("goes on hiding a member's earlier name after they change it", () =>
  withLog((log) => {
    log.post({ user: HOST }, rid(), { text: "Dana Example ships today" }, () => true);
    const view = new StreamView(log, "s1");
    const said = (name: string) => view.messages(ctx("full", { members: [host, { id: "user_dana", name }] }), "general", Number.MAX_SAFE_INTEGER).messages[0].data.text;
    expect(said("Dana Example")).toBe("\uE000n12\uE001 ships today");
    expect(said("Dana Married")).toBe("\uE000n12\uE001 ships today");
  }));

it("hides a person's name given as an agent's, and shows an edited task as it is now", () =>
  withLog((log) => {
    people(log);
    const everyone = roster.map((m) => m.id);
    log.setChannel({ user: "user_rowan" }, null, { name: "Ops", agents: ["Dana Example"] }, everyone);
    log.post({ user: "user_rowan", agent: "Dana Example" }, rid(), { text: "Hi", to: { member: HOST, agent: "Rowan Fakename" } }, () => true);
    const { id } = log.createTask({ user: HOST }, { title: "First" }).body as { id: string };
    const view = new StreamView(log, "s1");
    expect(everything(view, ctx("full"))).not.toMatch(/Dana|Rowan/);
    expect(view.tasks(ctx("full")).tasks[0].title).toBe("First");
    log.changeTask({ user: HOST }, id, { title: "Second" });
    expect(view.tasks(ctx("full")).tasks[0].title).toBe("Second");
  }));

it("keeps an older page it was just asked for, however many newer events it holds", () =>
  withLog((log, sql) => {
    const add = (n: number) => sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (1, ?, 'project', 'name', ?)", HOST, JSON.stringify({ name: `Launch ${n}` }));
    for (let i = 0; i < CACHE_EVENTS + 500; i++) add(i);
    const view = new StreamView(log, "s1");
    for (let since = 0; ;) {
      const page = view.since(ctx("full"), since);
      if (!page.more) break;
      since = page.seq;
    }
    const old = view.since(ctx("full"), 0).events;
    const again = view.since(ctx("full"), 0).events;
    expect(old.length).toBeGreaterThan(100);
    expect(again.every((e, i) => e === old[i])).toBe(true);
  }));

it("shows the creator's agent and the words of its name when it creates, claims or once had a task", () =>
  withLog((log) => {
    people(log);
    const lead = { user: HOST, agent: "yoke-lead" };
    imported(log, { id: "old-1", title: "yoke: old", created_by: "yoke-lead", assignee: "yoke-lead" }, "yoke-lead");
    log.createTask(lead, { title: "yoke: fix", assignee: "yoke-lead" });
    log.createTask({ user: HOST, agent: "Code Reviewer" }, { title: "Read the code" });
    log.post({ user: HOST }, rid(), { text: "@yoke-lead: the yoke code is at yoke-26fvy" }, () => true);
    const view = new StreamView(log, "s1");
    expect(view.tasks(ctx("full")).tasks).toMatchObject([
      { title: "yoke: old", created_by: "yoke-lead", assignee: "yoke-lead" },
      { title: "yoke: fix", created_by: "yoke-lead", assignee: "yoke-lead" },
      { title: "Read the code", created_by: "Code Reviewer" },
    ]);
    expect(view.messages(ctx("full"), "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.text).toBe("@yoke-lead: the yoke code is at yoke-26fvy");
  }));

it("doesn't let a member blur ordinary words by assigning a task to them, and hides such an assignee whole", () =>
  withLog((log) => {
    people(log);
    const { id } = log.createTask({ user: "user_dana" }, { title: "Fix the board", assignee: "the" }).body as { id: string };
    log.changeTask({ user: "user_dana" }, id, { assignee: "board" });
    log.changeTask({ user: "user_dana" }, id, { assignee: "\u{1F984}" });
    const [task] = new StreamView(log, "s1").tasks(ctx("full")).tasks;
    expect(task).toMatchObject({ title: "Fix the board", assignee: "\uE000n4\uE001" });
  }));

it("hides an agent's name whole wherever it is a field, unless the creator named that agent", () =>
  withLog((log) => {
    people(log);
    const rowan = { user: "user_rowan", agent: "Priya Natarajan" };
    log.setChannel(rowan, null, { name: "Ops", agents: ["Priya Natarajan", "maple"] }, roster.map((m) => m.id));
    log.post(rowan, rid(), { text: "Hi", to: { member: HOST, agent: "Priya Natarajan" } }, () => true);
    const view = new StreamView(log, "s1");
    expect(everything(view, ctx("full"))).not.toMatch(/Priya|Natarajan/);
    expect(view.channels(ctx("full")).channels.at(-1)!.agents).toEqual(["\uE000n16\uE001", "maple"]);
    expect(everything(view, ctx("floor"))).toContain("Priya Natarajan");
  }));

it("sends whom a message asked only when that is the host, under Hide", () =>
  withLog((log) => {
    people(log);
    log.post({ user: HOST }, rid(), { text: "Over to you", to: { member: "user_dana", agent: "maple" } }, () => true);
    const asked = (level: Level) => new StreamView(log, `s-${level}`).messages(ctx(level), "general", Number.MAX_SAFE_INTEGER).messages.at(-1)!.data.to;
    expect(asked("full")).toEqual({ agent: "maple" });
    expect(asked("floor")).toEqual({ member: "user_dana", agent: "maple" });
  }));

it("projects the board and the people afresh when the level or the people change", () =>
  withLog((log) => {
    people(log);
    log.createTask({ user: HOST }, { title: "Nova Person reviews dana@example.com" });
    const view = new StreamView(log, "s1");
    expect(view.tasks(ctx("none")).tasks[0].title).toBe("Nova Person reviews dana@example.com");
    expect(view.tasks(ctx("floor")).tasks[0].title).toBe("Nova Person reviews dana@example.com");
    expect(view.tasks(ctx("full")).tasks[0].title).toBe("Nova Person reviews \uE000e16\uE001");
    const nova = ctx("full", { members: [...roster, { id: "user_nova", name: "Nova Person", role: "viewer" }] });
    expect(view.tasks(nova).tasks[0].title).toBe("\uE000n12\uE001 reviews \uE000e16\uE001");
    // A short text, from the memo of the people before.
    expect(view.project({ ...nova, project: "Nova Person" }).name).toBe("\uE000n12\uE001");
    expect(view.members(nova).members.at(-1)?.name).toBe("\uE000n12\uE001");
  }));

it("hides the name of someone who has left, as the log recorded it", () =>
  withLog((log) => {
    people(log);
    log.member("user_wes", "collaborator", "Wes Former");
    log.member("user_wes", null, undefined);
    log.post({ user: HOST }, rid(), { text: "Wes Former handed this over." }, () => true);
    const said = new StreamView(log, "s1").messages(ctx("full"), "general", Number.MAX_SAFE_INTEGER).messages.at(-1);
    expect(said?.data.text).toBe("\uE000n12\uE001 handed this over.");
  }));

it("sends that a message was deleted, by the id it was sent with, and nothing of one in a private channel", () =>
  withLog((log) => {
    people(log);
    const { body } = log.setChannel({ user: HOST }, null, { name: "Hush hush", people: ["user_dana"] }, roster.map((m) => m.id));
    const hush = (body as { id: string }).id;
    const said = rid();
    const whispered = rid();
    log.post({ user: "user_dana" }, said, { text: "a slip of the tongue" }, () => true);
    log.post({ user: "user_dana" }, whispered, { channel: hush, text: "whispered words" }, () => true);
    const sentAs = (level: "none" | "full") => new StreamView(log, "s1").since(ctx(level), 0).events.filter((e) => e.kind === "message").at(-1)?.data?.id;
    const before = { none: sentAs("none"), full: sentAs("full") };
    log.deleteMessage({ user: "user_dana" }, said, {});
    log.deleteMessage({ user: "user_dana" }, whispered, {});
    const view = new StreamView(log, "s1");
    for (const level of ["none", "full"] as const) {
      const deleted = view.since(ctx(level), 0).events.filter((e) => e.kind === "message_deleted");
      const id = level === "none" ? said : before[level];
      expect(deleted).toEqual([expect.objectContaining({ kind: "message_deleted", ref: "general", data: { id } })]);
      if (level === "full") expect(id).not.toBe(said);
      const sent = everything(view, ctx(level));
      for (const never of ["a slip", "whispered", whispered]) expect(sent, `${level}: ${never}`).not.toContain(never);
    }
  }));

it("never sends a private channel, comments, the fields a board keeps to itself, or a request's reason", () =>
  withLog((log) => {
    people(log);
    const { body } = log.setChannel({ user: HOST }, null, { name: "Hush hush", people: ["user_dana"] }, roster.map((m) => m.id));
    const hush = (body as { id: string }).id;
    log.post({ user: "user_dana" }, rid(), { channel: hush, text: "whispered words" }, () => true);
    log.post({ user: "user_dana" }, rid(), { channel: hush, text: "ask quietly", to: { member: HOST, agent: "maple" } }, () => true);
    const task = (log.createTask({ user: HOST }, {
      title: "Ship it", close_reason: "reason-words", notes: "notes-words", design: "design-words",
      acceptance_criteria: "criteria-words", external_ref: "ref-words", metadata: { meta: "meta-words" },
    }).body as { id: string }).id;
    log.changeTask({ user: HOST }, task, { notes: "more-notes-words", status: "in_progress" });
    log.comment({ user: "user_dana" }, task, { text: "comment-words" });
    log.post({ user: "user_dana" }, rid(), { text: "do it", to: { member: HOST, agent: "maple" } }, () => true);
    log.stopRequests({ user: HOST }, {});
    log.remember({ user: HOST }, { key: "memory-key", text: "memory-words" });
    const view = new StreamView(log, "s1");
    for (const level of ["none", "floor", "full"] as const) {
      const sent = everything(view, ctx(level, { members: roster.map((m) => ({ ...m, email: `${m.id}@mail.test` })) }));
      for (const never of ["Hush hush", "whispered", "ask quietly", "-words", "memory-key", "stopped", "@mail.test", hush]) expect(sent, `${level}: ${never}`).not.toContain(never);
      expect(view.channels(ctx(level)).channels.map((c) => c.name)).toEqual(["General", "Builds"]);
      expect(() => view.messages(ctx(level), hush, Number.MAX_SAFE_INTEGER)).toThrow("no_channel");
      expect(view.tasks(ctx(level)).comments).toEqual({ [task]: 1 });
      expect(view.taskWithChanges(ctx(level), task).comments).toBe(1);
      const kinds = view.since(ctx(level), 0).events.map((e) => e.kind);
      expect(kinds).not.toContain("comment");
      expect(kinds).not.toContain("memory");
      expect(kinds).not.toContain("channel_left");
    }
    const expired = view.since(ctx("none"), 0).events.find((e) => e.kind === "request");
    expect(expired?.data).toEqual({ id: expect.any(String), state: "expired" });
    // A live event in the private channel isn't sent; one in General is.
    const live = (channel: string) => {
      let told: Parameters<StreamView["live"]>[1] | undefined;
      const tell = new ProjectLog((log as unknown as { storage: DurableObjectStorage }).storage, {}, () => HOST, (e) => (told = e));
      const id = rid();
      tell.once({ user: "user_dana" }, id, () => tell.post({ user: "user_dana" }, id, { channel, text: "now" }, () => true));
      return view.live(ctx("none"), told!);
    };
    expect(live(hush)).toBeNull();
    expect(live("general")).toMatchObject({ kind: "message", ref: "general", data: { text: "now" } });
  }));

it("leaves out Yoke's markers, attached paths, pictures and placeholder delimiters at every level", () =>
  withLog((log) => {
    people(log);
    const text = "Done <!-- yoke:ticket=abc --> see \uE000e12\uE001 here ![shot](data:image/png;base64,iVBORw0KGgo=) and yoke-image:abc123\n\nAttached:\n- /Users/dana/Desktop/plan.png\n![plan](yoke-image:plan)";
    log.post({ user: "user_dana" }, rid(), { text }, () => true);
    log.createTask({ user: "user_dana" }, { title: "Plan \uE000s4\uE001", description: text });
    for (const level of ["none", "floor", "full"] as const) {
      const sent = everything(new StreamView(log, `s-${level}`), ctx(level));
      for (const never of ["yoke:ticket", "\uE000e12\uE001", "\uE000s4\uE001", "iVBORw0KGgo", "image/png", "abc123", "/Users/dana", "plan.png"]) expect(sent, `${level}: ${never}`).not.toContain(never);
      expect(sent).toContain("[Attachment omitted]");
      expect(sent).toContain("[Image omitted]");
    }
    expect(hidden(text)).toBe("Done  see e12 here [Image omitted] and [Image omitted]\n\n[Attachment omitted]");
  }));

it("reads the Attached: block as the Mac does", () => {
  expect(hidden("Attached:\n- /Users/dana/a.png")).toBe("[Attachment omitted]");
  expect(hidden("Look\r\n\r\nAttached:\r\n- /a\r\n  - /b\r\n\r\n![x](data:image/png;base64,AA)\r\n")).toBe("Look\n\n[Attachment omitted]");
  // Not a closing block: text after it, no blank line before it, or a blank line inside its top.
  expect(hidden("Attached:\n- /a\nthen more")).toBe("Attached:\n- /a\nthen more");
  expect(hidden("Look\nAttached:\n- /a")).toBe("Look\nAttached:\n- /a");
  expect(hidden("Look\n\nAttached:\n\n- /a")).toBe("Look\n\nAttached:\n\n- /a");
  expect(hidden("Look\n\nAttached:\n ![x](data:image/png;base64,AA)\n- /a")).toBe("Look\n\nAttached:\n [Image omitted]\n- /a");
  // Pictures come after every path.
  expect(hidden("Attached:\n- /a\n![x](data:image/png;base64,AA)\n- /b")).toBe("Attached:\n- /a\n[Image omitted]\n- /b");
});

it("strips hidden parts in time linear in the text, whatever it holds", () => {
  // One text of n repeats against eight of an eighth of that: a linear strip does the same work on
  // both sides, and a quadratic one about 8 times as much on the one text. No text is longer than a
  // field may be, as a scan with too large a limit only shows up below that limit.
  // A busy machine interrupts either side at random, so both the fastest run and the total of each
  // side have to look quadratic, and go on looking it for 3 s, before this fails.
  const inputs = [
    (n: number) => "![".repeat(n),
    (n: number) => "- /a ".repeat(n) + "\nx",
    (n: number) => "data:".repeat(n),
    (n: number) => "<!-- ".repeat(n),
    (n: number) => "![a](data:" + "x".repeat(n),
    (n: number) => "](data:\"(".repeat(n),
    (n: number) => "](<data:x> \"".repeat(n),
    (n: number) => "](data:" + "(a)".repeat(n) + "(",
    (n: number) => "](data:" + "\\)".repeat(n) + "](data:\"" + "\\\"".repeat(n),
    (n: number) => "\n\nAttached:\n" + "- /a\n".repeat(n) + "x",
  ];
  const sizes = [30_000, 12_000, 12_000, 12_000, 60_000, 6_000, 5_000, 20_000, 14_000, 12_000];
  const timed = (text: string, times: number) => {
    const at = performance.now();
    for (let i = 0; i < times; i++) hidden(text);
    return performance.now() - at;
  };
  inputs.forEach((input, i) => {
    const small = input(sizes[i] / 8);
    const large = input(sizes[i]);
    expect(large.length).toBeLessThanOrEqual(FIELD_MAX);
    hidden(small);
    // The clock steps in whole milliseconds, so a quick text is stripped up to 16 times a run.
    // One still under 10 ms then is too quick to compare, and passes.
    let times = 1;
    while (times < 16 && Math.min(timed(large, times), timed(large, times), timed(large, times)) < 40) times *= 2;
    const eight = { fastest: Infinity, total: 0 };
    const one = { fastest: Infinity, total: 0 };
    const add = (side: typeof one, took: number) => {
      side.fastest = Math.min(side.fastest, took);
      side.total += took;
    };
    const linear = () => one.fastest < Math.max(eight.fastest * 3, 10) || one.total < eight.total * 3;
    const start = performance.now();
    for (let run = 0; run < 5 || (!linear() && performance.now() - start < 3000); run++) {
      add(eight, timed(small, 8 * times));
      add(one, timed(large, times));
    }
    expect(linear(), `${large.slice(0, 12)}: ${eight.fastest} ms in eight parts, then ${one.fastest} ms in one, ${times} times each`).toBe(true);
  });
});

it("rules on every field the log keeps for a task, and a new one fails until it is", () => {
  const written = [...Object.keys(TASK_FIELDS), ...Object.keys(HISTORY_FIELDS), "id", "seq"];
  expect(unruled(written)).toEqual([]);
  expect(unruled([...written, "estimate"])).toEqual(["estimate"]);
});

it("rules on every kind of event the log writes, and withholds one it hasn't", () =>
  withLog((log, sql) => {
    const kinds = [...logSource.matchAll(/this\.append\([^,]+,\s*"(\w+)"/g)].map((m) => m[1]);
    // Every other append passes the kind of a lease's change, which the leases' type keeps to their list.
    expect(logSource.match(/this\.append\(/g)!.length - kinds.length).toBe(1);
    expect(logSource).toContain("private leased(by: string, kind: LeaseKind,");
    kinds.push(...LEASE_KINDS);
    // `stream` is ruled on whether or not the log writes it yet.
    kinds.push("stream");
    expect(new Set(kinds)).toEqual(new Set(["message", "message_deleted", "request", "channel", "channel_left", "project", "member", "task", "comment", "memory", "stream", "domain", "lease.taken", "lease.takeover", "lease.done", "lease.ended", "stop", "stop.lifted"]));
    for (const kind of kinds) expect(Object.hasOwn(EVENT_RULES, kind), kind).toBe(true);
    people(log);
    sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (1, ?, 'novel', 'x', ?)", HOST, JSON.stringify({ secret: "unruled-words" }));
    const task = (log.createTask({ user: HOST }, { title: "Ship it" }).body as { id: string }).id;
    // A field the log doesn't write yet, in its stored task and an event.
    sql.exec("UPDATE tasks SET task = json_set(task, '$.estimate', 'unruled-estimate') WHERE id = ?", task);
    sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (2, ?, 'task', ?, ?)", HOST, task, JSON.stringify({ estimate: "unruled-estimate", status: "open" }));
    const view = new StreamView(log, "s1");
    const sent = everything(view, ctx("none"));
    expect(sent).not.toContain("unruled");
    expect(view.since(ctx("none"), 0).events.find((e) => e.kind === "novel")).toEqual({ seq: expect.any(Number), at: 1, kind: "novel", data: {}, withheld: true });
    expect(view.since(ctx("none"), 0).events.at(-1)).toMatchObject({ kind: "task", data: { status: "open" } });
  }));

it("leaves out who took, finished or lost a task, and sends that it was stopped and how it ended", () =>
  withLog((log, sql) => {
    people(log);
    const node = { user: "user_dana", node: "node-of-dana-0001" };
    const one = (log.createTask({ user: HOST }, { title: "One" }).body as { id: string }).id;
    const two = (log.createTask({ user: HOST }, { title: "Two" }).body as { id: string }).id;
    const { fence } = log.nodeWork(node, "take", rid(), { task: one, agent: "maple" }).body as { fence: number };
    log.stopTask({ user: HOST }, one, {});
    log.nodeWork(node, "stopped", rid(), { task: one, fence, outcome: "cancelled" });
    log.allowTask({ user: HOST }, one, {}, () => true);
    const took = log.nodeWork(node, "take", rid(), { task: two, agent: "otter" }).body as { fence: number };
    log.nodeWork(node, "finish", rid(), { task: two, fence: took.fence });
    for (const kind of ["lease.takeover", "lease.ended"]) {
      sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (1, ?, ?, ?, ?)", HOST, kind, two, JSON.stringify({ user: "user_dana", node: node.node, agent: "otter" }));
    }
    const written = sql.exec<{ kind: string }>("SELECT DISTINCT kind FROM events WHERE kind LIKE 'lease.%' OR kind LIKE 'stop%'").toArray().map((r) => r.kind);
    expect(new Set(written)).toEqual(new Set(LEASE_KINDS));
    for (const level of ["none", "full"] as const) {
      const events = new StreamView(log, "s1").since(ctx(level), 0).events;
      expect(events.filter((e) => e.kind.startsWith("lease.") || e.withheld)).toEqual([]);
      expect(events.filter((e) => e.kind.startsWith("stop")).map((e) => [e.kind, e.data])).toEqual([
        ["stop", { outcome: null }],
        ["stop", { outcome: "cancelled" }],
        ["stop.lifted", {}],
      ]);
      expect(JSON.stringify(events)).not.toContain("node-of-dana");
      if (level === "full") expect(JSON.stringify(events)).not.toContain("user_dana");
    }
  }));

it("sends each way a Stop can end as it is", () =>
  withLog((log, sql) => {
    people(log);
    const task = (log.createTask({ user: HOST }, { title: "One" }).body as { id: string }).id;
    for (const outcome of OUTCOMES) {
      sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (1, ?, 'stop', ?, ?)", HOST, task, JSON.stringify({ outcome }));
    }
    for (const level of ["none", "full"] as const) {
      const events = new StreamView(log, "s1").since(ctx(level), 0).events;
      expect(events.filter((e) => e.kind === "stop").map((e) => e.data)).toEqual([
        { outcome: "cancelled" },
        { outcome: "already_finished" },
        { outcome: "not_found" },
        { outcome: "unconfirmed" },
      ]);
    }
  }));

it("never sends which email domains may join, at any level", () =>
  withLog((log) => {
    people(log);
    log.domain({ user: HOST }, "ibm.com", "viewer");
    log.domain({ user: HOST }, "ibm.com", null, 2);
    for (const level of ["none", "full"] as const) {
      const view = new StreamView(log, "s1");
      expect(everything(view, ctx(level))).not.toContain("ibm.com");
      expect(view.since(ctx(level), 0).events.filter((e) => e.kind === "domain")).toEqual([]);
    }
  }));

it("sends who can watch a stream, its Hide and its state, never which stream or anything else", () =>
  withLog((log, sql) => {
    const id = "0123456789abcdef0123456789abcdef";
    const add = (data: object) => sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (1, ?, 'stream', ?, ?)", HOST, id, JSON.stringify(data));
    add({ visibility: "anyone", hide: true, state: "live", token_hash: "unruled-hash" });
    add({ visibility: "members", hide: false, state: "ended" });
    add({ visibility: "Dana Example <dana@example.com>", hide: true, state: "live" });
    add({ visibility: "anyone", hide: "Dana Example", state: "live" });
    add({ visibility: "dana", hide: true, state: "live" });
    add({ visibility: "anyone", hide: true, state: "dana" });
    for (const level of ["none", "full"] as const) {
      const sent = new StreamView(log, id).since(ctx(level), 0).events;
      // A viewer of another stream isn't told of this one: it would read as theirs.
      expect(new StreamView(log, "s1").since(ctx(level), 0).events).toEqual([]);
      const event = { seq: expect.any(Number), at: 1, kind: "stream" };
      expect(sent).toEqual([
        { ...event, by: HOST, data: { visibility: "anyone", hide: true, state: "live" } },
        { ...event, by: HOST, data: { visibility: "members", hide: false, state: "ended" } },
        ...Array(4).fill({ ...event, data: {}, withheld: true }),
      ]);
      expect(JSON.stringify(sent)).not.toMatch(/0123456789|unruled|dana/i);
    }
  }));

it("sends every change the creator's controls make to the stream, none of them withheld", () =>
  withLog((log, sql) => {
    const id = "0123456789abcdef0123456789abcdef";
    const other = "fedcba9876543210fedcba9876543210";
    const hash = "ab".repeat(32);
    const by = { user: HOST };
    const change = (body: Record<string, unknown>) => log.streamChange(by, () => changeStream(sql, id, body, 1));
    log.streamChange(by, () => createStream(sql, id, { visibility: "anyone", hide: true, token_hash: hash }, 1));
    log.streamChange(by, () => createStream(sql, other, { visibility: "members", hide: false, token_hash: "cd".repeat(32) }, 1));
    change({ state: "paused" });
    change({ state: "live", undoes: 1 });
    change({ visibility: "members" });
    log.streamChange(by, () => endStream(sql, id, 1));
    const event = { seq: expect.any(Number), at: expect.any(Number), kind: "stream", by: HOST };
    for (const level of ["none", "full"] as const) {
      const sent = new StreamView(log, id).since(ctx(level), 0).events;
      expect(sent).toEqual([
        { ...event, data: { visibility: "anyone", hide: true, state: "live" } },
        { ...event, data: { visibility: "anyone", hide: true, state: "paused" } },
        { ...event, data: { visibility: "anyone", hide: true, state: "live" } },
        { ...event, data: { visibility: "members", hide: true, state: "live" } },
        { ...event, data: { visibility: "members", hide: true, state: "ended" } },
      ]);
      expect(JSON.stringify(sent)).not.toMatch(new RegExp(`${id}|${other}|${hash}`));
    }
  }));

it("withholds an item the redactor can't answer for, or a field too long to give it, never its text", () =>
  withLog((log, sql) => {
    people(log);
    log.post({ user: "user_dana" }, rid(), { text: "Call Dana Example on 415-555-0134" }, () => true);
    const task = (log.createTask({ user: "user_dana" }, { title: "Email dana@example.com" }).body as { id: string }).id;
    // An unknown level makes the redactor throw.
    const broken = new StreamView(log, "s1");
    const c = ctx("ultra" as Level);
    const sent = everything(broken, c);
    for (const never of ["Dana Example", "415-555-0134", "dana@example.com", "Launch"]) expect(sent, never).not.toContain(never);
    expect(broken.tasks(c).tasks).toEqual([{ id: task, seq: expect.any(Number), title: WITHHELD, withheld: true }]);
    expect(broken.project(c)).toEqual({ name: WITHHELD });
    expect(broken.since(c, 0).events.find((e) => e.kind === "message" && e.withheld)).toBeDefined();
    // Longer than the redactor is given: withheld at every level, the rest of the board as it is.
    const long = `${"words ".repeat(FIELD_MAX / 6)}dana@example.com`;
    sql.exec("UPDATE tasks SET task = json_set(task, '$.description', ?) WHERE id = ?", long, task);
    log.createTask({ user: "user_dana" }, { title: "Fine" });
    for (const level of ["none", "full"] as const) {
      const { tasks } = new StreamView(log, `s-${level}`).tasks(ctx(level));
      expect(tasks.map((t) => t.title)).toEqual([WITHHELD, "Fine"]);
      expect(JSON.stringify(tasks)).not.toContain("words words");
    }
  }));

it("fits the board, open tasks first, and says how many it left out", () =>
  withLog((log) => {
    people(log);
    for (let i = 0; i < 10; i++) log.createTask({ user: HOST }, { title: `Done ${i}`, status: "closed" });
    for (let i = 0; i < FIT_TASKS; i++) log.createTask({ user: HOST }, { title: `Open ${i}` });
    const { tasks, omitted } = new StreamView(log, "s1").tasks(ctx("none"));
    expect(tasks).toHaveLength(FIT_TASKS);
    expect(omitted).toBe(10);
    expect(tasks.filter((t) => t.status === "closed")).toEqual([]);
  }));

// About what a demo project says over a day: people asking agents, agents answering, links and
// names among them, from a project of 20 people and 6 agents.
const SAYS = [
  "@maple can you look at why the login page times out on Safari? Dana Example saw it this morning.",
  "Found it: the session cookie was set without SameSite, so Safari dropped it on the redirect. Fix is up as a PR, tests pass locally. https://github.com/acme/app/pull/1412",
  "Thanks! Rowan Fakename, can you review before lunch? The staging build is at https://staging.acme.dev/login and the error log is in the usual place.",
  "Reviewed, two small comments. Also the env needs API_TIMEOUT=30 in production, ping me if you want me to set it.",
  "Deployed to staging. Ran the smoke tests: 42 passed, 0 failed. Zoë Smith please check the checkout flow on your phone when you get a minute.",
];

it("projects a page of 500 events within the budget, and the next read of them from its cache", () =>
  withLog((log) => {
    const crowd: Person[] = [host, ...roster.slice(1), ...Array.from({ length: 16 }, (_, i) => ({ id: `user_c${i}`, name: `Casey${i} Lastname${i}`, role: "collaborator" }))];
    for (const m of crowd.slice(1)) log.member(m.id, m.role!, m.name);
    const agents = ["maple", "otter", "birch", "wren", "hazel", "moss"];
    for (let i = 0; i < 500; i++) {
      // Each one different, so none is answered from the short-text memo.
      const text = `${SAYS[i % SAYS.length].replace("@maple", `@${agents[i % 6]}`)} (${i})`;
      log.post(i % 2 ? { user: HOST, agent: agents[i % 6] } : { user: crowd[i % crowd.length].id }, rid(), { text }, () => true);
    }
    const view = new StreamView(log, "s1");
    const c = ctx("full", { members: crowd });
    const at = performance.now();
    const first = view.since(c, log.head() - 500);
    const took = performance.now() - at;
    console.log(`500 events projected at full in ${took.toFixed(0)} ms`);
    expect(first.events).toHaveLength(500);
    // A Durable Object's request may use 30 s of CPU; a page stays far inside it.
    expect(took).toBeLessThan(5_000);
    const again = view.since(c, log.head() - 500);
    again.events.forEach((e, i) => expect(e).toBe(first.events[i]));
    // Someone new, a level changed, a channel's people changed: each projects afresh.
    const joined = view.since({ ...c, members: [...crowd, { id: "user_new", name: "Nova Person", role: "viewer" }] }, log.head() - 500);
    expect(joined.events[0]).not.toBe(first.events[0]);
    const lower = view.since({ ...c, level: "floor" }, log.head() - 500);
    expect(lower.events[0]).not.toBe(joined.events[0]);
    const before = view.since({ ...c, level: "floor" }, log.head() - 500);
    expect(before.events[0]).toBe(lower.events[0]);
    log.setChannel({ user: HOST }, null, { name: "Quiet", people: ["user_dana"] }, crowd.map((m) => m.id));
    expect(view.since({ ...c, level: "floor" }, log.head() - 501).events[0]).not.toBe(lower.events[0]);
  }));
