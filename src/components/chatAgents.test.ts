// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: { name: "Sam", outbox: [] }, projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
const openLive = vi.fn();
vi.mock("./liveView", () => ({ openLive, liveCook: () => null, liveView: () => null }));
afterEach(async () => {
 app.state.status.clear(); app.state.projects = []; openLive.mockClear();
 const { chat } = await import("../chat"); chat.threads.delete("p");
 chat.beadClaims.delete("p"); chat.beadColumns.delete("p"); chat.beadNeedsYou.delete("p");
});
const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
it("renders agent references in sent and reply prose and rechecks the current project's roster on redraw", async () => {
 const { chat } = await import("../chat");
 const { chatView } = await import("./threadTestHelpers");
 app.state.projects = [project];
 app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "cx-g", role: "cook", backend: "codex", state: "idle", active: null }] });
 app.state.status.set("other", { kitchen_id: "other", agents: [{ name: "AP", role: "cook", backend: "claude", state: "idle", active: null }] });
 chat.threads.set("p", [{ type: "sent", id: "ask-agents", at: 1, text: "Ask **cx-g** and AP", to: "p", label: "AD" }, { type: "reply", id: "ask-agents", at: 2, file: "ask-agents.md", seq: null, is_final: true, text: "- cx-g replied\n- AP is elsewhere" }] as never);
 const view = chatView(project);
 const sent = view.querySelector<HTMLButtonElement>('[data-msg="ask-agents"] strong .agent-pill');
 const reply = view.querySelector<HTMLButtonElement>('[data-msg="ask-agents#0"] li .agent-pill');
 expect(sent?.textContent).toBe("cx-g"); expect(reply?.textContent).toBe("cx-g");
 expect(view.querySelectorAll(".agent-pill")).toHaveLength(2);
 reply!.click(); expect(openLive).not.toHaveBeenCalled(); expect((await import("./agentPanel")).agentPanelFor("p")).toEqual({ project: "p", cook: "cx-g" });
 app.state.status.set("p", { kitchen_id: "k", agents: [] });
 expect(chatView(project).querySelector(".agent-pill")).toBeNull();
 app.state.status.delete("p");
 expect(chatView(project).querySelector(".agent-pill")).toBeNull();
 app.state.status.set("p", { kind: "unreachable", message: "Offline" });
 expect(chatView(project).querySelector(".agent-pill")).toBeNull();
});

it("refreshes pill status colors from the same task and live state as the agents panel", async () => {
 const { chat } = await import("../chat");
 const { chatView } = await import("./threadTestHelpers");
 const { markColor } = await import("./agentColor");
 const agent = { name: "cx-g", role: "cook" as const, backend: "codex", state: "busy" as const, active: null };
 app.state.projects = [project];
 app.state.status.set("p", { kitchen_id: "k", agents: [agent] });
 chat.threads.set("p", [{ type: "sent", id: "status", at: 1, text: "cx-g", to: "p", label: "AD" }] as never);
 const color = () => {
  const pill = chatView(project).querySelector<HTMLButtonElement>(".agent-pill")!;
  const live = app.state.status.get("p").agents[0];
  expect(pill.title).toBe(markColor(project as never, live).why);
  expect(pill.title).not.toBe("");
  expect(pill.getAttribute("aria-label")).toBe(`Details for cx-g: ${pill.title}`);
  return pill.className;
 };
 expect(markColor(project as never, agent).color).toBe("green");
 expect(color()).toContain("mark-green");
 chat.beadClaims.set("p", new Map([["cx-g", "yoke-work"]]));
 chat.beadColumns.set("p", new Map([["yoke-work", "blocked"]]));
 expect(markColor(project as never, agent).color).toBe("amber");
 expect(color()).toContain("mark-amber");
 chat.beadColumns.set("p", new Map([["yoke-work", "in_progress"]]));
 chat.beadNeedsYou.set("p", new Set(["yoke-work"]));
 expect(markColor(project as never, agent).color).toBe("red");
 expect(color()).toContain("mark-red");
 chat.beadClaims.delete("p"); chat.beadColumns.delete("p"); chat.beadNeedsYou.delete("p");
 app.state.status.set("p", { kitchen_id: "k", agents: [{ ...agent, state: "idle" }] });
 expect(color()).toContain("mark-gray");
});

it("colours a remote row's mark by the task it borrows from the panel's board", async () => {
  const { chat } = await import("../chat");
  const { markColor } = await import("./agentColor");
  const remote = { ...project, id: "imac" };
  const agent = { name: "app", role: "cook" as const, backend: "codex", state: "busy" as const, active: null };
  chat.beadColumns.set("p", new Map([["yoke-7k2.5", "blocked"]]));
  try {
    expect(markColor(remote as never, agent).color).toBe("green");
    expect(markColor(remote as never, agent, { bead: "yoke-7k2.5", project: "p" }).color).toBe("amber");
  } finally {
    chat.beadColumns.delete("p");
  }
});
