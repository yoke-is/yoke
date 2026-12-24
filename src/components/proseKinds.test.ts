// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { Bead } from "../boardLogic";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", view: "chat", mode: { kind: "view" }, joined: { name: "Sam", outbox: [] }, projects: [] as unknown[], selected: "kinds", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
const openBead = vi.fn();
vi.mock("../board", () => ({ openBead }));
const p = { id: "kinds", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
afterEach(async () => {
  const { chat } = await import("../chat");
  const { clearChatTask } = await import("./chatTaskPanel");
  chat.threads.delete(p.id); chat.filedFor.delete(p.id); clearChatTask();
});
it("renders kind aliases as clickable task pills in bold and lists without duplicating Filed as", async () => {
  const { chat, noteBeads } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const { chatTask } = await import("./chatTaskPanel");
  app.state.projects = [p];
  const kinds = ["bug", "feature", "chore"];
  noteBeads(p.id, kinds.map((issue_type, i) => ({ id: `yoke-xzzf.${i + 10}`, issue_type, title: issue_type, status: "open", priority: 1, labels: ["size:S"], parent: null, assignee: null, dependencies: [], description: "", created_at: null, updated_at: null, closed_at: null } as Bead)));
  chat.threads.set(p.id, [{ type: "sent", id: "kinds", at: 1, text: "Track the work", to: p.id, label: "Concierge" }, { type: "reply", id: "kinds", at: 2, file: "kinds.md", seq: null, is_final: true, text: "- **bug-xzzf.10**\n- feature-xzzf.11\n- chore-xzzf.12\n\nUnknown bug-missing. `bug-xzzf.10`" }]);
  chat.filedFor.set(p.id, new Map([["kinds", ["yoke-xzzf.10", "yoke-xzzf.11", "yoke-xzzf.12"]]]));
  const view = chatView(p);
  const pills = [...view.querySelectorAll<HTMLButtonElement>('[data-msg="kinds#0"] li .bead-pill')];
  expect(pills.map(pill => pill.textContent?.match(/task-[\w.]+/)?.[0])).toEqual(["task-xzzf.10", "task-xzzf.11", "task-xzzf.12"]);
  expect(view.querySelector("strong .bead-pill")).not.toBeNull();
  // The one alone in backticks is a pill too.
  expect(view.querySelector("code:not(.project-id)")).toBeNull();
  expect(view.querySelectorAll('[data-msg="kinds#0"] p .bead-pill')).toHaveLength(1);
  expect(view.textContent).toContain("Unknown bug-missing");
  expect(pills.map(pill => { pill.click(); return chatTask(p.id); })).toEqual(["yoke-xzzf.10", "yoke-xzzf.11", "yoke-xzzf.12"]);
  expect(openBead).not.toHaveBeenCalled();
  expect(view.querySelector(".filed")).toBeNull();
});
