// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), select: vi.fn(), showNotice: vi.fn(), state: { role: "host", joined: null, projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
const openLive = vi.fn();
vi.mock("./liveView", () => ({ openLive, liveCook: () => null, liveView: () => null }));
const guest = vi.hoisted(() => ({ on: false }));
vi.mock("../role", async (actual) => {
  const real = await actual<typeof import("../role")>();
  return { ...real, isGuestIn: (id: string) => guest.on || real.isGuestIn(id) };
});

const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const atlas = { name: "Atlas", role: "cook", backend: "claude", state: "busy", active: "t1" };

afterEach(async () => {
  const { chat } = await import("../chat");
  const { closeAgentPanel } = await import("./agentPanel");
  guest.on = false;
  closeAgentPanel();
  app.state.status.clear(); app.state.projects = []; openLive.mockClear();
  chat.threads.delete("p"); chat.beadClaims.delete("p"); chat.beadIds.delete("p");
});

async function setUp() {
  const { chat } = await import("../chat");
  app.state.projects = [project];
  app.state.status.set("p", { kitchen_id: "k", agents: [atlas] });
  chat.beadIds.set("p", new Set(["yoke-42"]));
  chat.beadClaims.set("p", new Map([["Atlas", "yoke-42"]]));
  chat.threads.set("p", [
    { type: "sent", id: "m", at: 1, text: "Ask Atlas", to: "p", label: "AD" },
    { type: "agent_chat", id: "t", at: 2, from: { name: "sous", project: "p" }, to: { name: "Atlas", project: "p" }, text: "Build the pill panel", activity: "ticket" },
  ] as never);
}

it("pressing an agent's pill opens its panel with its claimed task and recent lines, and again closes it", async () => {
  await setUp();
  const { chatView } = await import("./chatView");
  const { agentPanel } = await import("./agentPanel");
  const pill = chatView(project as never).querySelector<HTMLButtonElement>('[data-msg="m"] .agent-pill')!;
  expect(pill.getAttribute("aria-label")).toMatch(/^Details for Atlas: /);
  expect(agentPanel(project as never)).toBeNull();
  pill.click();
  expect(openLive).not.toHaveBeenCalled();
  const panel = agentPanel(project as never)!;
  expect(panel.querySelector("h3")?.textContent).toBe("Atlas");
  expect(panel.querySelector('.agent-panel-work [data-bead-id="yoke-42"]')).not.toBeNull();
  expect(panel.querySelector(".agent-panel-activity li")?.textContent).toContain("From sous");
  expect(panel.querySelector(".agent-panel-activity li")?.textContent).toContain("Build the pill panel");
  pill.click();
  expect(agentPanel(project as never)).toBeNull();
});

it("keeps the live view one press away for the host", async () => {
  await setUp();
  const { agentPanel, openAgentPanel } = await import("./agentPanel");
  openAgentPanel(project as never, "Atlas");
  const live = [...agentPanel(project as never)!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Open live view")!;
  live.click();
  expect(openLive).toHaveBeenCalledWith(project, "Atlas");
});

it("says an agent held only at an optional tip is at a tip, as the Agents panel does, not that it needs you", async () => {
  await setUp();
  app.state.status.set("p", { kitchen_id: "k", agents: [{ ...atlas, blocked: { reason: "Claude blocked, needs approval: Bash" } }] });
  const { prompts } = await import("../agentPrompts");
  prompts.open.set("p", [{ id: "t1", project: "p", agent: "Atlas", optional: true } as never]);
  const { agentPanel, openAgentPanel } = await import("./agentPanel");
  openAgentPanel(project as never, "Atlas");
  try {
    expect(agentPanel(project as never)!.querySelector(".agent-panel-held")?.textContent).toBe("At an optional tip");
  } finally {
    prompts.open.delete("p");
  }
});

it("says so when the agent has left the roster", async () => {
  await setUp();
  const { agentPanel, openAgentPanel } = await import("./agentPanel");
  openAgentPanel(project as never, "Atlas");
  app.state.status.set("p", { kitchen_id: "k", agents: [] });
  expect(agentPanel(project as never)!.textContent).toContain("Atlas isn't among Yoke's agents now.");
});

it("shows an invited person the task, but not the screen or the agents' thread, which rooms never send them", async () => {
  await setUp();
  guest.on = true;
  const { agentPanel, openAgentPanel } = await import("./agentPanel");
  openAgentPanel(project as never, "Atlas");
  const panel = agentPanel(project as never)!;
  expect(panel.querySelector('.agent-panel-work [data-bead-id="yoke-42"]')).not.toBeNull();
  expect(panel.querySelector(".agent-panel-screen")).toBeNull();
  expect(panel.querySelector(".agent-panel-activity")).toBeNull();
  expect(panel.textContent).not.toContain("No lines from or to");
  expect([...panel.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Agent-to-agent chat log");
});

it("closes when another project is on screen, whichever panel shows there, so coming back doesn't reopen it", async () => {
  await setUp();
  const { agentPanel, keepAgentPanelFor, openAgentPanel } = await import("./agentPanel");
  openAgentPanel(project as never, "Atlas");
  keepAgentPanelFor("p");
  expect(agentPanel(project as never)).not.toBeNull();
  // Another project's draw (its log may hold the column, so agentPanel isn't asked), then back.
  keepAgentPanelFor("q");
  keepAgentPanelFor("p");
  expect(agentPanel(project as never)).toBeNull();
});

it("takes the column from the agents' log and a conversation, and gives it to either opened later for good", async () => {
  await setUp();
  const { agentPanel, keepAgentPanelFor, openAgentPanel } = await import("./agentPanel");
  const { agentChatLogOpen, hideAgentChatLog, openAgentChatLog } = await import("./agentChatLogPanel");
  const { closeDm, dmOpen, openDm } = await import("../dm");
  // What main.ts's draw does: settle the agent panel, then the log wins over it, and it over a conversation.
  const drawn = () => { keepAgentPanelFor("p"); return agentChatLogOpen("p") ? "log" : agentPanel(project as never) ? "agent" : dmOpen("p") ? "dm" : null; };
  openAgentChatLog("p");
  openAgentPanel(project as never, "Atlas");
  expect(drawn()).toBe("agent");
  openAgentChatLog("p");
  expect(drawn()).toBe("log");
  hideAgentChatLog();
  expect(drawn()).toBeNull();
  openDm("p", "m1");
  openAgentPanel(project as never, "Atlas");
  expect(drawn()).toBe("agent");
  openDm("p", "m1");
  expect(drawn()).toBe("dm");
  closeDm();
  expect(drawn()).toBeNull();
});

it("takes the column from a person's panel, and gives it to one opened later for good", async () => {
  await setUp();
  const { agentPanel, keepAgentPanelFor, openAgentPanel } = await import("./agentPanel");
  const { closePersonPanel, personPanelShown, togglePersonPanel } = await import("./personPanel");
  // What main.ts's draw does: settle the agent panel, then a person's panel wins over it.
  const drawn = () => { keepAgentPanelFor("p"); return personPanelShown("p") ? "person" : agentPanel(project as never) ? "agent" : null; };
  const mark = { id: "m1", name: "Mark", role: "guest" } as const;
  togglePersonPanel(project as never, mark);
  openAgentPanel(project as never, "Atlas");
  expect(drawn()).toBe("agent");
  togglePersonPanel(project as never, mark);
  expect(drawn()).toBe("person");
  closePersonPanel();
  expect(drawn()).toBeNull();
});

it("gives the column to the task its Working on pill opens in Chat, until that task closes or the agent's pill is pressed again", async () => {
  await setUp();
  const st = app.state as Record<string, unknown>;
  st.mode = { kind: "view" }; st.view = "chat";
  const { agentPanel, keepAgentPanelFor, openAgentPanel } = await import("./agentPanel");
  const { chatTask, clearChatTask } = await import("./chatTaskPanel");
  try {
    openAgentPanel(project as never, "Atlas");
    agentPanel(project as never)!.querySelector<HTMLElement>('.agent-panel-work [data-bead-id="yoke-42"]')!.click();
    keepAgentPanelFor("p");
    expect(chatTask("p")).toBe("yoke-42");
    expect(agentPanel(project as never)).toBeNull();
    clearChatTask();
    keepAgentPanelFor("p");
    expect(agentPanel(project as never)?.querySelector("h3")?.textContent).toBe("Atlas");
    // Pressing the agent's pill while a task covers its panel shows the panel again, not closes it.
    agentPanel(project as never)!.querySelector<HTMLElement>('.agent-panel-work [data-bead-id="yoke-42"]')!.click();
    expect(agentPanel(project as never)).toBeNull();
    openAgentPanel(project as never, "Atlas");
    keepAgentPanelFor("p");
    expect(agentPanel(project as never)?.querySelector("h3")?.textContent).toBe("Atlas");
  } finally {
    clearChatTask(); delete st.mode; delete st.view;
  }
});

it("marks a recent line only the host sees", async () => {
  await setUp();
  const { chat } = await import("../chat");
  const line = (id: string, about: string) => ({ type: "agent_chat", id, at: 3, from: { name: "Atlas", project: "p" }, to: { name: "you", project: "p" }, text: `About ${about}`, reply_to: about });
  chat.threads.set("p", [
    { type: "sent", id: "i1", at: 1, text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook it', to: "p", label: "AD" }, line("a1", "i1"), line("a2", "m"),
  ] as never);
  const { agentPanel, openAgentPanel } = await import("./agentPanel");
  openAgentPanel(project as never, "Atlas");
  const rows = [...agentPanel(project as never)!.querySelectorAll<HTMLElement>(".agent-panel-line")];
  expect(rows.filter((r) => "hostOnly" in r.dataset).map((r) => r.lastChild!.textContent)).toEqual(["About i1"]);
  expect(rows).toHaveLength(2);
});
