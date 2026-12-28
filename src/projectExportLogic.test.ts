import { expect, it } from "vitest";
import { agreement, buildExport, loses, type LogEvent } from "./projectExportLogic";

const garden = { project: "p", name: "Garden", people: 2 };
const at = Date.UTC(2026, 11, 18);
const iso = new Date(at).toISOString();
const event = (seq: number, kind: string, ref: string, data: object, by = "u1", agent?: string): LogEvent => ({ seq, at, by, kind, ref, data, ...(agent && { agent }) });

it("keeps every task, comment, channel and message, under people's names", () => {
  const copy = JSON.parse(buildExport(garden, {
    tasks: [{ id: "t1", title: "Plant", status: "open", seq: 4 }],
    channels: [{ id: "general", name: "General", people: null }, { id: "c1", name: "Secret", people: ["u2"] }],
    members: [{ id: "u1", name: "Hana", role: "owner", admitted: true }, { id: "u2", name: "Vera", role: "viewer", admitted: true }],
    memories: [],
    events: [
      event(1, "member", "u3", { role: "collaborator", name: "Gus" }, "relay"),
      event(2, "message", "general", { id: "m1", text: "hi" }, "u3"),
      event(3, "message", "c1", { id: "m2", text: "ask", to: { member: "u1", agent: "ash" } }, "u2"),
      event(4, "message", "c1", { id: "m3", text: "done", re: "m2" }, "u1", "ash"),
      event(5, "request", "c1", { id: "m2", state: "done" }),
      event(6, "comment", "t1", { text: "Soon" }, "u2"),
      event(7, "comment", "t1", { author: "Old", text: "From before", created_at: "2025-01-01T00:00:00Z", imported: true }),
    ],
  }, new Date(at)));
  expect(copy).toEqual({
    project: "Garden", saved_at: iso,
    people: [{ name: "Hana", role: "owner" }, { name: "Vera", role: "viewer" }],
    tasks: [{ id: "t1", title: "Plant", status: "open", comments: [{ by: "Vera", at: iso, text: "Soon" }, { by: "Old", at: "2025-01-01T00:00:00Z", text: "From before" }] }],
    channels: [
      { name: "General", only_for: null, messages: [{ id: "m1", by: "Gus", at: iso, text: "hi" }] },
      { name: "Secret", only_for: ["Vera"], messages: [
        { id: "m2", by: "Vera", at: iso, text: "ask", to: { agent: "ash", of: "Hana" }, request: "done" },
        { id: "m3", by: "Hana", agent: "ash", at: iso, text: "done", reply_to: "m2" },
      ] },
    ],
    memories: [],
  });
});

it("keeps the project's memories, each under who saved it last", () => {
  const copy = JSON.parse(buildExport(garden, {
    tasks: [],
    channels: [],
    members: [{ id: "u1", name: "Hana", role: "owner", admitted: true }, { id: "u2", name: "vera@example.com", role: "viewer", admitted: true }, { id: "u3", name: "ana@example.com", role: "viewer", admitted: false }],
    memories: [{ key: "deploy", seq: 4, text: "Deploy the relay first" }, { key: "names", seq: 2, text: "Short names" }, { key: "tone", seq: 5, text: "Be brief" }],
    events: [
      event(2, "memory", "names", { text: "Short names" }, "u2"),
      event(5, "memory", "tone", { text: "Be brief" }, "u3"),
      event(3, "memory", "deploy", { text: "Deploy later" }, "u2"),
      event(4, "memory", "deploy", { text: "Deploy the relay first" }, "u1", "ash"),
    ],
  }, new Date(at)));
  // The number Vera gets in the people list is the one her memory carries; Ana was never let in,
  // so the number she gets is first given by her memory.
  expect(copy.people).toEqual([{ name: "Hana", role: "owner" }, { name: "Someone with no name (1)", role: "viewer" }]);
  expect(copy.memories).toEqual([
    { key: "deploy", text: "Deploy the relay first", by: "Hana", agent: "ash", at: iso },
    { key: "names", text: "Short names", by: "Someone with no name (1)", at: iso },
    // Two people with no name who saved memories stay apart.
    { key: "tone", text: "Be brief", by: "Someone with no name (2)", at: iso },
  ]);
  // One whose saving event the copy didn't read is kept, without who saved it.
  const unread = JSON.parse(buildExport(garden, { tasks: [], channels: [], members: [], events: [], memories: [{ key: "k", seq: 9, text: "T" }] }, new Date(at)));
  expect(unread.memories).toEqual([{ key: "k", text: "T" }]);
});

it("counts the people who lose a project, and puts the projects in what is agreed to", () => {
  expect([0, 1, 4].map((people) => loses({ ...garden, people }))).toEqual(["Only you are in it", "1 other person loses it", "4 other people lose it"]);
  expect(agreement([])).toBe("I understand this deletes my account for good and can't be undone.");
  expect(agreement([garden])).toBe("I understand this deletes my account for good, erases this project for everyone in it, and can't be undone.");
});

it("never writes an email address as someone's name, lists only who was let in, and names who made a task", () => {
  const copy = buildExport(garden, {
    tasks: [{ id: "t1", title: "Plant", created_by: "u2", assignee: "ana@example.com", seq: 3 }],
    channels: [{ id: "general", name: "General", people: null }, { id: "crew", name: "Crew", people: ["u2", "u3"] }],
    members: [{ id: "u1", name: "Hana", role: "owner", admitted: true }, { id: "u2", name: "vera@example.com", role: "viewer", admitted: true }, { id: "u4", name: "Wes", role: "viewer", admitted: false }],
    memories: [],
    events: [
      event(1, "member", "u3", { role: "collaborator", name: "gus@example.com" }, "relay"),
      event(2, "message", "general", { id: "m1", text: "mail gus@example.com today" }, "u3"),
      event(3, "comment", "t1", { author: "old@example.com", text: "From before", created_at: "2025-01-01T00:00:00Z", imported: true }),
      event(4, "comment", "t1", { author: " Vera@Example.COM", text: "Same person", created_at: "2025-01-02T00:00:00Z", imported: true }),
    ],
  }, new Date(at));
  const parsed = JSON.parse(copy);
  // Every value that names someone, wherever the copy names people.
  const named = [
    ...parsed.people.map((p: { name: string }) => p.name),
    ...parsed.tasks.flatMap((t: { created_by?: string; assignee?: string; comments: { by: string | null }[] }) => [t.created_by, t.assignee, ...t.comments.map((c) => c.by)]),
    ...parsed.channels.flatMap((c: { only_for: string[] | null; messages: { by: string; to?: { of: string } }[] }) => [...(c.only_for ?? []), ...c.messages.flatMap((m) => [m.by, m.to?.of])]),
  ].filter((n) => n != null);
  expect(named.length).toBeGreaterThan(0);
  expect(named.filter((n: string) => n.includes("@"))).toEqual([]);
  expect(parsed.people).toEqual([{ name: "Hana", role: "owner" }, { name: "Someone with no name (1)", role: "viewer" }]);
  // Each person with no name keeps one number through the copy, and no two share one.
  expect(parsed.tasks[0]).toMatchObject({ created_by: "Someone with no name (1)", assignee: "Someone with no name (2)", comments: [{ by: "Someone with no name (3)" }, { by: "Someone with no name (1)" }] });
  // Words people wrote stay as they wrote them.
  expect(parsed.channels[0].messages[0]).toMatchObject({ by: "Someone with no name (4)", text: "mail gus@example.com today" });
  expect(parsed.channels[1].only_for).toEqual(["Someone with no name (1)", "Someone with no name (4)"]);
});
