// @vitest-environment happy-dom
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

// A project joined from the web app, as its Owner: the host's Mac is another one.
const p = { id: "r1", name: "Arcanist", folder: "", kitchen: { host: "the host's Mac", name: "arcanist" } };
const joined = () => ({ room: "r1", member: "m1", name: "Sam", access: "owner", admitted: true, removed: false, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [] as unknown[], server: undefined as unknown });
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "guest", view: "chat", projects: [p], selected: "r1", status: new Map<string, unknown>(), beads: new Map(), rooms: new Map(), joined: joined() } };
vi.mock("../app", () => app);
beforeAll(async () => {
  await import("./chatView");
  await import("./agentsPanel");
}, 30_000);
beforeEach(async () => {
  app.state.joined = joined();
  app.state.status.clear();
  (await import("../chat")).chat.threads.set("r1", []);
});

it("says a joined project's agents aren't running, not that its Mac needs checking", async () => {
  const { agentsPanel } = await import("./agentsPanel");
  app.state.status.set("r1", { kitchen_id: "", agents: [], closed: true });
  const panel = agentsPanel(p as never);
  expect([...panel.querySelectorAll(".note")].map((n) => n.textContent)).toContain("This project's agents aren't running right now.");
  expect(panel.querySelector(".remote-problem")).toBeNull();
  expect(panel.textContent).not.toMatch(/unavailable|No agents in swarm|Check /);
});

it("says where the chat of someone who joined begins, above its messages, and only there", async () => {
  const { chatView } = await import("./chatView");
  const { chat } = await import("../chat");
  const line = () => chatView(p as never).querySelector<HTMLElement>(".history-start");
  const words = "You see chat from up to a day before you joined. Anything earlier stays with the project's owner.";
  expect(line()?.textContent).toBe(words);
  chat.threads.set("r1", [{ type: "sent", id: "01M9MAJBPEPKKS6V7RJBGMYF46", at: 1, text: "Hello", to: "r1", label: "Concierge" }]);
  const view = chatView(p as never);
  expect(view.querySelector(".history-start")!.compareDocumentPosition(view.querySelector(".msg")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // Not while they wait to be let in, nor in a project on the server, which keeps its whole chat.
  app.state.joined.admitted = false;
  expect(line()).toBeNull();
  app.state.joined = { ...joined(), server: { people: [] } };
  expect(line()).toBeNull();
});
