// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const jobs = {
  jobs: {
    marketing: { on: true, lead: "rev", workers: ["ops", "app"], version: 2, rules: [{ id: "r1", text: "Only copywriters write copy." }] },
    engineering: { on: false, version: 0 },
  },
  changes: {},
};
const status = { marketing: { version: 2, blocked: 1, to_review: 1, flag: "Copy goes to a copywriter", rules: [{ id: "r1", verdict: "exception", breaks: [{ bead: "yoke-7", title: "Rewrite the headline", assignee: "ops" }] }] } };
const answers: Record<string, unknown> = {};
const call = vi.fn(async (cmd: string, ..._a: unknown[]) => answers[cmd] ?? null);
const app = {
  call,
  render: vi.fn(),
  showNotice: vi.fn(),
  refreshProject: vi.fn(async () => {}),
  select: vi.fn(),
  setMode: vi.fn(),
  loadProjects: vi.fn(),
  renameProject: vi.fn(),
  removeProject: vi.fn(),
  selectedProject: () => app.state.projects[0],
  setView: vi.fn(),
  state: { role: "host", projects: [] as unknown[], selected: "p", view: "chat", mode: { kind: "view" } as { kind: string; id?: string }, status: new Map(), loadError: null },
};
vi.mock("../app", () => app);
const guest = vi.hoisted(() => ({ on: false }));
vi.mock("../role", async () => ({ ...(await vi.importActual<typeof import("../role")>("../role")), isGuestIn: () => guest.on }));
const openProjectTask = vi.hoisted(() => vi.fn());
vi.mock("./chatTaskPanel", async () => ({ ...(await vi.importActual<typeof import("./chatTaskPanel")>("./chatTaskPanel")), openProjectTask }));
// The first test imports the whole panel, which a loaded machine can take seconds over.
vi.setConfig({ testTimeout: 30_000 });

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, subtitle: "the app" };
const names = (el: HTMLElement) => [...el.querySelectorAll(".agent .name")].map((n) => n.textContent);

describe("leads view", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    openProjectTask.mockClear();
    guest.on = false;
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k) });
    app.state.status = new Map([
      ["p", { kitchen_id: "k", agents: [
        { name: "sous", role: "sous", state: "idle", active: null },
        { name: "app", role: "eng", state: "busy", active: null },
        { name: "rev", role: "reviewer", state: "idle", active: null },
        { name: "ops", role: "eng", state: "idle", active: null, blocked: { reason: "permission prompt" } },
        { name: "elm", role: "eng", state: "idle", active: null },
      ] }],
    ]);
  });

  async function panel(after?: (m: typeof import("./leadsView")) => Promise<void>, of: { kitchen: unknown } = p) {
    const view = await import("./leadsView");
    await view.readLeads("p");
    await after?.(view);
    const { agentsPanel } = await import("./agentsPanel");
    return agentsPanel(of as never);
  }

  it("lists the project's own Mac to the host with the others' Macs", async () => {
    answers.jobs_list = jobs;
    answers.jobs_status = status;
    const none = { working: 0, idle: 0, blocked: 0, other: 0 };
    app.state.status = new Map([["p", { kitchen_id: "k", agents: [], macs: [{ name: "Studio", here: true, role: "ci", agents: none }, { name: "Bravo", by_hand: true }] }]]);
    const el = await panel();
    expect([...el.querySelectorAll(".mac-head")].map((r) => r.textContent)).toEqual(["This MacRuns CINo agents", "BravoYoke can't see its agents"]);
  });

  it("gives the project's own Mac no second row, and none while no other Mac is listed", async () => {
    answers.jobs_list = jobs;
    answers.jobs_status = status;
    const macs = [{ name: "Studio", here: true }];
    app.state.status = new Map([["p", { kitchen_id: "k", agents: [], macs }], ["attic", { kitchen_id: "a", agents: [] }]]);
    expect((await panel()).querySelectorAll(".mac-head")).toHaveLength(0);
    const there = { ...p, kitchen: { host: "attic.local", name: "yoke" } };
    app.state.status.set("p", { kitchen_id: "k", agents: [], macs: [{ name: "Studio" }, { name: "Attic", here: true }] });
    app.state.projects = [there, { id: "attic", name: "Attic", folder: "/a", kitchen: { host: "attic.local", name: "a" }, remote_agent: true }];
    const rows = [...(await panel(undefined, there)).querySelectorAll(".mac-head .name")].map((n) => n.textContent);
    app.state.projects = [];
    expect(rows).toEqual(["Attic", "Studio"]);
  });

  it("lists the agents as before, without the control, in a project with no job on", async () => {
    answers.jobs_list = { jobs: { marketing: { on: false, version: 0 } }, changes: {} };
    answers.jobs_status = {};
    const el = await panel();
    expect(el.querySelector(".agents-view")).toBeNull();
    expect(names(el)).toHaveLength(5);
  });

  it("groups by job with every agent once, keeps a held line on the closed row, and opens the ticket", async () => {
    answers.jobs_list = jobs;
    answers.jobs_status = status;
    let el = await panel();
    expect([...el.querySelectorAll(".agents-view button")].map((b) => b.textContent)).toEqual(["Leads", "All agents"]);
    const job = el.querySelector<HTMLElement>(".job")!;
    expect(job.querySelector(".job-name")!.textContent).toBe("Marketing");
    expect(job.querySelector(".job-badge")!.textContent).toBe("1 blocked");
    // Closed, ops's held line shows rather than the rule's flag.
    expect(job.querySelector(".job-line.urgent")?.textContent).toMatch(/permission/i);
    expect(job.querySelector(".job-body")).toBeNull();
    // Both rows open: Marketing, and Other agents with elm.
    for (const caret of el.querySelectorAll<HTMLElement>(".job-head .caret")) caret.click();
    el = await panel();
    expect(names(el).sort()).toEqual(["Concierge", "app", "elm", "ops", "rev"]);
    const card = el.querySelector<HTMLElement>(".job-card")!;
    expect(card.textContent).toContain("Rewrite the headline");
    expect(card.textContent).toContain("rule v2: Only copywriters write copy.");
    [...card.querySelectorAll("button")].find((b) => b.textContent === "Open ticket")!.click();
    expect(openProjectTask).toHaveBeenCalledWith("p", "yoke-7", null);
    [...card.querySelectorAll("button")].find((b) => b.textContent === "Accept exception")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("jobs_accept", { id: "p", job: "marketing", rule: "r1", bead: "yoke-7", undo: false }));
  });

  it("asks again a minute after a read that fails, not on every redraw", async () => {
    const failing = vi.fn(async () => { throw { kind: "failed", message: "no" }; });
    call.mockImplementation(async (cmd: string) => (cmd === "jobs_list" ? failing() : null));
    try {
      const el = await panel();
      const { agentsPanel } = await import("./agentsPanel");
      for (let i = 0; i < 3; i++) agentsPanel(p as never);
      expect(failing).toHaveBeenCalledTimes(1);
      expect(el.querySelector(".agents-view")).toBeNull();
      expect(names(el)).toHaveLength(5);
    } finally {
      call.mockImplementation(async (cmd: string) => answers[cmd] ?? null);
    }
  });

  it("passes over an agent that restarts by itself for one that needs you, unless its prompt waits on you", async () => {
    answers.jobs_list = jobs;
    answers.jobs_status = status;
    const st = app.state.status.get("p") as { agents: { name: string; state: string; blocked?: unknown }[] };
    const held = (name: string, blocked: unknown) => Object.assign(st.agents.find((a) => a.name === name)!, { state: "blocked", blocked });
    held("rev", { kind: "startup", reason: "rev's Claude is still in a turn. Kitchen restarts it on the delivery mod, with its conversation, when the turn ends." });
    held("ops", { kind: "approval", reason: "Claude blocked, needs approval: Bash" });
    const urgent = async () => (await panel()).querySelector(".job .job-line.urgent")?.textContent;
    expect(await urgent()).toBe("Needs your OK: Bash");
    // Stopping everything changes only the state.
    held("rev", st.agents.find((a) => a.name === "rev")!.blocked).state = "stopped";
    expect(await urgent()).toBe("Needs your OK: Bash");
    held("rev", st.agents.find((a) => a.name === "rev")!.blocked);
    const { prompts } = await import("../agentPrompts");
    prompts.open.set("p", [{ id: "q", project: "p", agent: "rev", question: "Do you want to proceed?", options: ["Yes", "No"] }]);
    expect(await urgent()).toBe("Waits on your answer");
    held("rev", st.agents.find((a) => a.name === "rev")!.blocked).state = "exited";
    expect(await urgent()).toContain("Needs a restart");
  });

  it("shows on the closed row a task that needs you, assigned under the name the person gave the agent", async () => {
    answers.jobs_list = jobs;
    answers.jobs_status = status;
    const { agents } = await import("../agents");
    agents.aliases.p = { app: "Vale" };
    const { chat } = await import("../chat");
    chat.beadNeedsYou.set("p", new Set(["yoke-9"]));
    chat.beadOwners.set("p", new Map([["yoke-9", "Vale"]]));
    // ops is held, which would come first: here only app's task needs anyone.
    const st = app.state.status.get("p") as { agents: { name: string; blocked?: unknown }[] };
    for (const a of st.agents) delete a.blocked;
    const el = await panel();
    expect(el.querySelector(".job .job-line.urgent")?.textContent).toBe("task-9 needs you");
  });

  it("doesn't list an agent held only at an optional tip as needing you", async () => {
    answers.jobs_list = jobs;
    answers.jobs_status = status;
    const st = app.state.status.get("p") as { agents: { name: string; blocked?: unknown }[] };
    st.agents.find((a) => a.name === "ops")!.blocked = { reason: "Claude blocked, needs approval: Bash" };
    const { prompts } = await import("../agentPrompts");
    prompts.open.set("p", [{ id: "t1", project: "p", agent: "ops", optional: true } as never]);
    const el = await panel();
    const job = el.querySelector<HTMLElement>(".job")!;
    expect(job.querySelector(".job-line.urgent")).toBeNull();
    expect(job.textContent).not.toContain("Needs your OK");
  });

  it("still lists an agent that stopped taking tickets while it is at an optional tip", async () => {
    answers.jobs_list = jobs;
    answers.jobs_status = status;
    const st = app.state.status.get("p") as { agents: { name: string; blocked?: unknown }[] };
    st.agents.find((a) => a.name === "ops")!.blocked = { reason: "Claude stopped picking up tickets; ticket requeued; restart the cook." };
    const { prompts } = await import("../agentPrompts");
    prompts.open.set("p", [{ id: "t1", project: "p", agent: "ops", optional: true } as never]);
    const el = await panel();
    expect(el.querySelector(".job .job-line.urgent")?.textContent).toContain("Not taking tickets");
  });

  it("gives a guest no Accept exception", async () => {
    guest.on = true;
    answers.jobs_list = jobs;
    answers.jobs_status = status;
    const el = await panel(async () => {
      const { setOpen } = await import("../agentOpen");
      setOpen("p", "job:marketing", true);
    });
    const card = el.querySelector<HTMLElement>(".job-card")!;
    expect([...card.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Accept exception");
    expect(card.textContent).toContain("Open ticket");
  });

  it("keeps All agents picked for the project", async () => {
    answers.jobs_list = jobs;
    answers.jobs_status = status;
    let el = await panel();
    [...el.querySelectorAll<HTMLElement>(".agents-view button")].find((b) => b.textContent === "All agents")!.click();
    el = await panel();
    expect(el.querySelector(".job")).toBeNull();
    expect(names(el)).toHaveLength(5);
    expect(JSON.parse(localStorage.getItem("yoke.agents-view")!)).toEqual({ p: "all" });
  });

  it("shows the person's other Macs in both views, and heads All agents with each person", async () => {
    answers.jobs_list = jobs;
    answers.jobs_status = status;
    app.state.projects = [p, { id: "ph", name: "Pool House", folder: "", kitchen: { host: "pool.local", name: "ph" }, remote_agent: true }];
    app.state.status.set("ph", { kitchen_id: "k2", agents: [{ name: "ph-1", role: "eng", state: "idle", active: null }] });
    try {
      let el = await panel();
      const last = [...el.querySelector(".agents.leads")!.children].slice(-3);
      expect(last.map((li) => li.className.split(" ")[0])).toEqual(["job", "agent", "remote-cooks"]);
      expect(last[1].textContent).toContain("Pool House");
      expect(names(el)).toContain("ph-1");
      [...el.querySelectorAll<HTMLElement>(".agents-view button")].find((b) => b.textContent === "All agents")!.click();
      el = await panel();
      expect(el.querySelector(".job")).toBeNull();
      expect(el.querySelectorAll(".owner-head").length).toBeGreaterThan(0);
      expect(names(el)).toContain("ph-1");
    } finally {
      app.state.projects = [];
    }
  });
});
