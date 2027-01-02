import { expect, it } from "vitest";
import { MESSAGE_LIMIT, byKind, messageMatches, paletteMatches, snippet, type PaletteEntry } from "./commandPaletteLogic";
import type { ChatEvent } from "./thread";
const entries: PaletteEntry[] = [
  { id: "p", label: "Café", detail: "Project · iMac", target: { kind: "project", project: "p" } },
  { id: "a", label: "AP", detail: "Café · working", target: { kind: "agent", project: "p", agent: "sous" } },
  { id: "t", label: "Repair navigation", detail: "task-abc · Café", keywords: "yoke-abc", target: { kind: "task", project: "p", task: "yoke-abc" } },
];
it("matches titles, display and canonical ids, project context and accented names", () => {
  expect(paletteMatches(entries, "repair cafe").map(e => e.id)).toEqual(["t"]);
  for (const query of ["task-abc", "yoke-abc"]) expect(paletteMatches(entries, query)[0].id).toBe("t");
  expect(paletteMatches(entries, "cafe")[0].id).toBe("p");
  expect(paletteMatches(entries, "missing")).toEqual([]);
});
it.each(["yoke-abc", "task-abc"])("ranks exact identifier %s ahead of child identifiers", (query) => {
  const task = (id: string): PaletteEntry => ({ id, label: "Work", detail: "", identifiers: [id, id.replace("yoke-", "task-")], target: { kind: "task", project: "p", task: id } });
  expect(paletteMatches([task("yoke-abc.1"), task("yoke-abc.2"), task("yoke-abc.3"), task("yoke-abc")], query).map((e) => e.id)).toEqual(["yoke-abc", "yoke-abc.1", "yoke-abc.2", "yoke-abc.3"]);
});
it("groups all destinations and never truncates matching tasks", () => {
  expect(paletteMatches(entries, "").map(e => e.id)).toEqual(["p", "t", "a"]);
  const tasks = Array.from({ length: 120 }, (_, i) => ({ ...entries[2], id: String(i) }));
  expect(paletteMatches(tasks, "repair")).toHaveLength(120);
});

const host = { name: "Lena", role: "host" as const };
const thread = (): ChatEvent[] => [
  { type: "sent", id: "m1", at: 1, text: "Can you fix the  café\nlogin?", to: "p", label: "AP", author: host },
  { type: "reply", id: "m1", at: 2, file: "f1", seq: 0, is_final: true, text: "Fixed the cafe login <!-- yoke:ticket x -->" },
  { type: "posted", id: "o1", at: 3, file: "f2", text: "Deploy went out" },
];
it("finds turns and replies by every word, accent- and case-blind, newest first, keyed as chat draws them", () => {
  const threads = new Map([["p", thread()]]);
  const hits = messageMatches([{ id: "p", name: "Yoke", chief: "AP" }], threads, "CAFE login");
  expect(hits.map((m) => [m.key, m.who, m.text])).toEqual([["m1#0", "AP", "Fixed the cafe login"], ["m1", "Lena", "Can you fix the café login?"]]);
  expect(messageMatches([{ id: "p", name: "Yoke", chief: "AP" }], threads, "deploy")[0]).toMatchObject({ key: "o1#0", who: "AP" });
  expect(messageMatches([{ id: "p", name: "Yoke" }], threads, "ticket")).toEqual([]);
  expect(messageMatches([{ id: "p", name: "Yoke" }], threads, "c")).toEqual([]);
});
it("searches only the projects it is given, and caps the newest", () => {
  const many: ChatEvent[] = Array.from({ length: MESSAGE_LIMIT + 5 }, (_, i) => ({ type: "sent", id: `s${i}`, at: i, text: "ping", to: "q", label: "AP" }));
  const threads = new Map([["p", thread()], ["q", many]]);
  expect(messageMatches([{ id: "p", name: "Yoke" }], threads, "ping")).toEqual([]);
  const hits = messageMatches([{ id: "q", name: "Quay" }], threads, "ping");
  expect(hits).toHaveLength(MESSAGE_LIMIT);
  expect(hits[0].key).toBe(`s${MESSAGE_LIMIT + 4}`);
});
it("cuts a snippet around the match and marks it in the original spelling", () => {
  expect(snippet("Can you fix the café login?", "cafe")).toEqual({ before: "Can you fix the ", match: "café", after: " login?" });
  const long = `${"a".repeat(200)} needle ${"b".repeat(200)}`;
  const cut = snippet(long, "needle", 60);
  expect(cut.match).toBe("needle");
  expect(cut.before.startsWith("…") && cut.after.endsWith("…")).toBe(true);
  expect((cut.before + cut.match + cut.after).length).toBeLessThanOrEqual(62);
});
it("sees a thread that grew in place, and marks a match after a character outside the BMP", () => {
  const events = thread();
  const threads = new Map([["p", events]]);
  expect(messageMatches([{ id: "p", name: "Yoke" }], threads, "zebra")).toEqual([]);
  events.push({ type: "sent", id: "m9", at: 9, text: "zebra crossing", to: "p", label: "AP" });
  expect(messageMatches([{ id: "p", name: "Yoke" }], threads, "zebra").map((m) => m.key)).toEqual(["m9"]);
  expect(snippet("🦊 found the Fox", "fox")).toEqual({ before: "🦊 found the ", match: "Fox", after: "" });
});
it("never cuts a snippet inside a character outside the BMP", () => {
  const text = `${"🦊".repeat(40)} needle ${"🦊".repeat(80)}`;
  for (const width of [59, 60, 61, 62]) {
    const cut = snippet(text, "needle", width);
    const all = cut.before + cut.match + cut.after;
    expect(cut.match).toBe("needle");
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(all)).toBe(false);
  }
  // Nothing to mark: the start of the text, cut at a whole character too.
  const head = snippet("🦊".repeat(80), "needle", 60).before;
  expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(head)).toBe(false);
});

it("groups ranked matches by kind, each kind where its best match ranks, keeping rank order inside a kind", () => {
  const e = (id: string, kind: "task" | "project" | "agent"): PaletteEntry => ({ id, label: id, detail: "", target: kind === "task" ? { kind, project: "p", task: id } : kind === "project" ? { kind, project: id } : { kind, project: "p", agent: id } });
  const ranked = [e("t1", "task"), e("p1", "project"), e("t2", "task"), e("a1", "agent"), e("t3", "task"), e("p2", "project")];
  expect(byKind(ranked).map((x) => x.id)).toEqual(["t1", "t2", "t3", "p1", "p2", "a1"]);
  expect(byKind([])).toEqual([]);
});
it("credits each answer to the lead of the project asked, and again when a project is renamed", () => {
  const events: ChatEvent[] = [
    { type: "sent", id: "b", at: 1, text: "Ready?", to: "birch", label: "Birch" }, { type: "reply", id: "b", at: 2, file: "b.md", seq: null, is_final: true, text: "Ship today" },
    { type: "sent", id: "c", at: 1, text: "Ready?", to: "cedar", label: "Cedar" }, { type: "reply", id: "c", at: 3, file: "c.md", seq: null, is_final: true, text: "Ship later" },
  ];
  const threads = new Map([["p", events]]);
  const who = (birch: string) => messageMatches([{ id: "p", name: "Yoke", chief: "AP" }, { id: "birch", name: birch }, { id: "cedar", name: "Cedar" }], threads, "ship").map((m) => m.who);
  expect(who("Birch")).toEqual(["Concierge (Cedar)", "Concierge (Birch)"]);
  expect(who("Elm")).toEqual(["Concierge (Cedar)", "Concierge (Elm)"]);
});

it("shows a message's words without its heading, quote and bold marks", () => {
  const events: ChatEvent[] = [{ type: "sent", id: "m1", at: 1, text: "## Testing (ignore)\n> **A. The agent** waits, see https://x.test/a", to: "p", label: "AP" }];
  const [hit] = messageMatches([{ id: "p", name: "Yoke" }], new Map([["p", events]]), "x.test agent");
  expect(hit.text).toBe("Testing (ignore) A. The agent waits, see https://x.test/a");
});

it("finds a message by the marks inside its code, and shows them", () => {
  const events: ChatEvent[] = [{ type: "sent", id: "m1", at: 1, text: '**Run** `find -name "*.ts" -o -name "*.rs"`', to: "p", label: "AP" }];
  const hits = messageMatches([{ id: "p", name: "Yoke" }], new Map([["p", events]]), "*.ts");
  expect(hits.map((m) => m.text)).toEqual(['Run find -name "*.ts" -o -name "*.rs"']);
});
