// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: [] as unknown[], projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
const change = vi.fn();
vi.mock("./composer", () => ({ composer: () => document.createElement("div"), dropRecordings: vi.fn(), writeDecisionChange: change, referTo: vi.fn() }));
const p = { id: "p", name: "Project", folder: "/p", kitchen: { host: "local", name: "project" } };
afterEach(async () => { const { chat } = await import("../chat"); chat.threads.delete("p"); app.state.role = "host"; change.mockClear(); });
it("lets the host draft a correction from the Concierge's proactive decision post", async () => {
  const { chat } = await import("../chat"); const { chatView } = await import("./chatView");
  app.state.projects = [p];
  const text = "Unblocked task-abcd: I decided to use blue.\nIt is easy to change.";
  chat.threads.set("p", [{ type: "posted", id: "decision", at: 1, file: "decision.md", text }]);
  const button = chatView(p).querySelector<HTMLButtonElement>(".decision-change")!;
  expect(button).not.toBeNull(); expect(change).not.toHaveBeenCalled(); button.click();
  expect(change).toHaveBeenCalledWith(p, "decision#0", text.split("\n")[0]);
  app.state.role = "guest";
  expect(chatView(p).querySelector(".decision-change")).toBeNull();
});
