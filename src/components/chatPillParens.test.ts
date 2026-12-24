// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { Bead } from "../boardLogic";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: { name: "Sam", outbox: [] }, projects: [] as unknown[], selected: "parens", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
vi.mock("../board", () => ({ openBead: vi.fn() }));
const p = { id: "parens", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
afterEach(async () => { const { chat } = await import("../chat"); chat.threads.delete(p.id); });

/** A paragraph's text with each pill reduced to a marker, so its own label and badges don't count. */
function prose(el: Element): string {
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll(".bead-pill, .msg-pill, .mem-pill").forEach((pill) => pill.replaceWith("[pill]"));
  return copy.textContent ?? "";
}

it("shows a typed id pill in a chat message without the parentheses around it", async () => {
  const { chat, noteBeads } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  app.state.projects = [p];
  noteBeads(p.id, [{ id: "yoke-kvgl.5", issue_type: "task", title: "Speed", status: "open", priority: 1, labels: [], parent: null, assignee: null, dependencies: [], description: "", created_at: null, updated_at: null, closed_at: null } as Bead]);
  const msg = "01M9SK8ZYHBNEZHJ5F7ZG83GXG";
  chat.threads.set(p.id, [
    { type: "sent", id: "ask", at: 1, text: "Why slow (task-kvgl.5)?", to: p.id, label: "Concierge" },
    { type: "reply", id: "ask", at: 2, file: "ask.md", seq: null, is_final: true, text: `It is about speed (task-kvgl.5).\n\nAsked in (msg-${msg}) today.\n\nKept (as noted) for task-kvgl.5.` },
  ]);
  const view = chatView(p);
  expect(prose(view.querySelector('[data-msg="ask"] .bubble p')!)).toBe("Why slow [pill]?");
  const paras = [...view.querySelectorAll('[data-msg="ask#0"] > .reply-body .clamp-words > p')].map(prose);
  expect(paras).toEqual(["It is about speed [pill].", "Asked in [pill] today.", "Kept (as noted) for [pill]."]);
});
