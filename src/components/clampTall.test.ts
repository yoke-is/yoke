// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Bead } from "../boardLogic";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: null, projects: [] as unknown[], selected: "tall", status: new Map(), beads: new Map(), rooms: new Map(), mode: { kind: "view" } } };
vi.mock("../app", () => app);
vi.mock("../board", () => ({ openBead: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
const p = { id: "tall", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
beforeEach(() => { app.state.projects = [p]; app.render.mockClear(); });

const post = (id: string, at: number, text: string) => ({ type: "posted" as const, id, at, file: `${id}.md`, text });
const more = (el: Element, key: string) => [...el.querySelectorAll<HTMLButtonElement>(`[data-msg="${key}"] button`)].find((b) => b.textContent === "Read more");

it("cuts a message off with Read more, which opens its thread at that message", async () => {
  const { chat } = await import("../chat");
  const { openThread } = await import("../threadOpen");
  const { chatView } = await import("./threadTestHelpers");
  chat.threads.set(p.id, [{ type: "sent", id: "m1", at: 1, text: "Mine", to: p.id, label: "Concierge" }, post("a", 2, "An update")]);
  const view = chatView(p);
  more(view, "a#0")!.click();
  expect(openThread(p.id)).toMatchObject({ root: "a", show: "a#0" });
  expect(app.render).toHaveBeenCalled();
  more(view, "m1")!.click();
  expect(openThread(p.id)).toMatchObject({ root: "m1", show: "m1" });
});

it("shows a question whole until it is settled", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const question = post("q", 1, "<!-- yoke:needs-answer -->\nShall I ship it?");
  chat.threads.set(p.id, [question]);
  let view = chatView(p);
  expect(view.querySelector('[data-msg="q#0"]')!.textContent).toContain("Shall I ship it?");
  expect(more(view, "q#0")).toBeUndefined();
  chat.threads.set(p.id, [question, post("r", 2, "Shipped.\n\n<!-- yoke:resolved msg-q -->")]);
  view = chatView(p);
  expect(more(view, "q#0")).toBeDefined();
});

it("leaves Help's messages whole, as they have no thread", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  chat.threads.set(p.id, [{ type: "sent", id: "h", at: 1, text: "@help How do I share?", to: p.id, label: "Help", bot: "help" } as never, { type: "reply", id: "h", at: 2, file: "h.md", seq: null, is_final: true, text: "Press Share." }]);
  const view = chatView(p);
  expect(view.querySelector('[data-msg="h#0"]')!.textContent).toContain("Press Share.");
  expect(more(view, "h")).toBeUndefined();
  expect(more(view, "h#0")).toBeUndefined();
});

it("shows a proposed reading whole until it is settled", async () => {
  const { chat, noteBeads } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  noteBeads(p.id, [{ id: "yoke-7k2.4", issue_type: "task", title: "Speed", status: "open", priority: 1, labels: [], parent: null, assignee: null, dependencies: [], description: "", created_at: null, updated_at: null, closed_at: null } as Bead]);
  const READING = "01MA2R7PVQZH4EQDN36ZJBBQ8K";
  const proposal = post(READING, 3, "<!-- yoke:one-reading bead=task-7k2.4 a=msg-01MA2R7PVQZH4EQDN36ZJBBQ8H b=msg-01M9MAJBPEPKKS6V7RJBGMYF00 -->\nTwo asks clash.\n\nProposed reading: keep both?");
  chat.threads.set(p.id, [proposal]);
  let view = chatView(p);
  expect(view.querySelector(".reading-card")).not.toBeNull();
  expect(more(view, `${READING}#0`)).toBeUndefined();
  chat.threads.set(p.id, [proposal, post("r2", 4, "Settled.\n\n<!-- yoke:resolved msg-01MA2R7PVQZH4EQDN36ZJBBQ8K -->")]);
  view = chatView(p);
  expect(more(view, `${READING}#0`)).toBeDefined();
});

it("shows the message a jump went to whole, until the next jump", async () => {
  const { chat } = await import("../chat");
  const { showInChat } = await import("./chatView");
  const { chatView } = await import("./threadTestHelpers");
  chat.threads.set(p.id, [post("a", 1, "First"), post("b", 2, "Second")]);
  chatView(p);
  showInChat(p.id, "a");
  let view = chatView(p);
  expect(more(view, "a#0")).toBeUndefined();
  expect(more(view, "b#0")).toBeDefined();
  // One whose thread is open already, where the jump opens nothing.
  more(view, "b#0")!.click();
  showInChat(p.id, "b#0");
  view = chatView(p);
  expect(more(view, "a#0")).toBeDefined();
  expect(more(view, "b#0")).toBeUndefined();
});

it("shows whole what counts as seen once it is on screen: a mention of the viewer, a warning, or an unmarked question", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const from = (id: string, at: number, text: string, author?: object) => ({ type: "sent", id, at, text, to: p.id, label: "Concierge", ...(author ? { author } : {}) }) as never;
  const priya = { id: "m0", name: "Priya Nair", role: "guest" };
  chat.threads.set(p.id, [
    post("named", 1, "Status.\n\n@all-people have a look."),
    post("urgent", 2, "<!-- yoke:urgent -->\nThe disk is full."),
    from("theirs", 3, "Background.\n\n@all-people thoughts?", priya),
    from("plain", 4, "Background.", priya),
    from("mine", 5, "@all-people thoughts?"),
    post("asks", 6, "Background.\n\nWhich one do you want me to ship?"),
    post("quotes", 7, "They wrote \"which one?\" and `ls ?`."),
    { type: "reply", id: "plain", at: 7, file: "p.md", seq: null, is_final: true, text: "Done. Which one next?" } as never,
    post("quiet", 8, "<!-- yoke:quiet -->\nAll fine. Anything else? No."),
  ]);
  const view = chatView(p);
  expect(["named#0", "urgent#0", "theirs", "plain", "plain#0", "mine", "asks#0", "quotes#0", "quiet#0"].filter((key) => more(view, key))).toEqual(["plain", "plain#0", "mine", "quotes#0", "quiet#0"]);
});

it("never cuts off the card of a Library item a message names", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const sent = (id: string, at: number, text: string) => ({ type: "sent" as const, id, at, text, to: p.id, label: "Concierge" });
  chat.threads.set(p.id, [sent("both", 1, "Use the brief lib-01KY5B8G6Z8D4PPK6TY3TV8QWA for this."), sent("card", 2, "lib-01KY5B8G6Z8D4PPK6TY3TV8QWA")]);
  const view = chatView(p);
  const cards = (key: string) => [...view.querySelectorAll(`[data-msg="${key}"] .attach-strip`)].map((el) => !!el.closest(".clamp"));
  expect([cards("both"), cards("card")]).toEqual([[false], [false]]);
  expect([more(view, "both"), more(view, "card")].map(Boolean)).toEqual([true, false]);
});
