// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: null, projects: [] as unknown[], selected: "tall", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
vi.mock("../board", () => ({ openBead: vi.fn() }));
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
