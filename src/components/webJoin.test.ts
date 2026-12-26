// @vitest-environment happy-dom
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

// A project joined from the web app, as its Owner: the host's Mac is another one.
const p = { id: "r1", name: "Arcanist", folder: "", kitchen: { host: "the host's Mac", name: "arcanist" } };
const joined = () => ({ room: "r1", member: "m1", name: "Sam", access: "owner", admitted: true, removed: false, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [] as unknown[], server: undefined as unknown });
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "guest", view: "chat", projects: [p], selected: "r1", status: new Map<string, unknown>(), beads: new Map(), rooms: new Map(), joined: [joined()] } };
vi.mock("../app", () => app);
/** What both backends answer `kitchen_status` with while the host says no agents are running. */
const CLOSED = { kind: "agents_closed", message: "This project's agents aren't running right now." };
beforeAll(async () => {
  await import("./chatView");
  await import("./agentsPanel");
}, 30_000);
beforeEach(async () => {
  app.state.joined = [joined()];
  app.state.status.clear();
  (await import("../chat")).chat.threads.set("r1", []);
});

it("says a joined project's agents aren't running, not that its Mac needs checking", async () => {
  const { agentsPanel } = await import("./agentsPanel");
  app.state.status.set("r1", CLOSED);
  const panel = agentsPanel(p as never);
  expect([...panel.querySelectorAll(".note")].map((n) => n.textContent)).toContain("This project's agents aren't running right now.");
  expect(panel.querySelector(".remote-problem")).toBeNull();
  expect(panel.textContent).not.toMatch(/unavailable|No agents in swarm|Check /);
  // Folded away, its button says so too, and marks nothing: only the owner can start them.
  const folded = (await import("./agentsPanel")).agentsPanelOpener(p as never);
  expect(folded.getAttribute("aria-label")).toBe("Open the agents panel: this project's agents aren't running");
  expect(folded.querySelector(".agents-unread-mark")).toBeNull();
  // Owners' own agents run on their Macs, so they stay listed.
  app.state.status.set("r1", { ...CLOSED, owner_agents: [{ member: "m2", owner: "Mary", name: "fern", runtime: "codex" }] });
  expect(agentsPanel(p as never).querySelector(".owner-agents-group")?.textContent).toContain("fern");
});

it("says where the chat of someone who joined begins, above its messages, and only there", async () => {
  const { chatView } = await import("./chatView");
  const { chat } = await import("../chat");
  const line = () => chatView(p as never).querySelector<HTMLElement>(".history-start");
  const words = "Chat here starts at most a day before this device first connected. Anything earlier stays with the owner.";
  expect(line()?.textContent).toBe(words);
  app.state.joined = [{ ...joined(), host: { name: "Mary Poe" } }] as never;
  expect(line()?.textContent).toMatch(/ Anything earlier stays with Mary Poe\.$/);
  app.state.joined = [joined()];
  chat.threads.set("r1", [{ type: "sent", id: "01M9MAJBPEPKKS6V7RJBGMYF46", at: 1, text: "Hello", to: "r1", label: "Concierge" }]);
  const view = chatView(p as never);
  expect(view.querySelector(".history-start")!.compareDocumentPosition(view.querySelector(".msg")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // Not while they wait to be let in, nor in a project on the server, which keeps its whole chat.
  // Being let into another project says nothing about this one.
  app.state.joined = [{ ...joined(), admitted: false }, { ...joined(), room: "r2" }];
  expect(line()).toBeNull();
  app.state.joined = [{ ...joined(), server: { people: [] } }];
  expect(line()).toBeNull();
});

it("shows no working light and says no agent left a channel while none are running", async () => {
  const { lightOf } = await import("../statusLights");
  const { chat, projectCooks } = await import("../chat");
  chat.inProgress.set("r1", 2);
  app.state.status.set("r1", CLOSED);
  expect(lightOf(p as never)?.color).not.toBe("green");
  expect(projectCooks(p as never)).toEqual([]);
  const channels = { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "build", at: 1, agents: ["eng1"] }], placed: {}, names: {} };
  app.state.joined = [{ ...joined(), channels }] as never;
  const { channelsPanel } = await import("./channelsPanel");
  const panel = () => channelsPanel(p as never, [], new Set());
  expect(panel().textContent).toContain("build");
  expect(panel().querySelector(".channel-gone")).toBeNull();
  // The same channel, once the host's list comes without its agent.
  app.state.status.set("r1", { kitchen_id: "k", agents: [] });
  expect(panel().querySelector(".channel-gone")?.textContent).toContain("eng1");
});
