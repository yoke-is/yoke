// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests read an open row's detail; the closed-row test sets rows.allOpen = false.
const rows = vi.hoisted(() => ({ allOpen: true }));
vi.mock("../agentOpen", async () => {
  const real = await vi.importActual<typeof import("../agentOpen")>("../agentOpen");
  return { ...real, isOpen: (p: string, c: string) => rows.allOpen || real.isOpen(p, c) };
});

const call = vi.fn(async (..._a: unknown[]) => null as unknown);
const app = {
  call,
  render: vi.fn(),
  swarmPreparing: () => false,
  showNotice: vi.fn(),
  refreshProject: vi.fn(async () => {}),
  select: vi.fn(),
  setMode: vi.fn(),
  loadProjects: vi.fn(),
  renameProject: vi.fn(),
  removeProject: vi.fn(),
  forgetMac: vi.fn(),
  selectedProject: () => app.state.projects[0],
  setView: vi.fn(),
  state: { role: "host", projects: [] as unknown[], selected: "p", view: "chat", mode: { kind: "view" } as { kind: string; id?: string }, status: new Map(), loadError: null },
};
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, subtitle: "the app" };
const click = (el: Element | null) => (el as HTMLElement).click();

describe("agents panel", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    app.state.status = new Map([
      ["p", { kitchen_id: "k", agents: [
        { name: "sous", role: "sous", state: "idle", active: null },
        { name: "app", role: "eng", state: "busy", active: "t1", queued: 2, model: "opus", effort: "high" },
        { name: "rev", role: "reviewer", state: "idle", active: null },
        { name: "ops", role: "eng", state: "idle", active: null, blocked: "login" },
      ] }],
    ]);
  });

  async function panel() {
    const { agentsPanel } = await import("./agentsPanel");
    return agentsPanel(p as never);
  }

  it("says on the Concierge's row how long the oldest person's message has waited", async () => {
    const { chat } = await import("../chat");
    const now = Date.now();
    const sent = (id: string, ago: number) => ({ type: "sent" as const, id, at: now - ago * 60_000, text: id, to: "p", label: "Concierge" });
    chat.threads.set("p", [sent("m1", 45), sent("m2", 5)]);
    try {
      const el = await panel();
      const waits = [...el.querySelectorAll(".agent")].filter((r) => r.querySelector(".oldest-wait"));
      expect(waits.map((r) => r.querySelector(".name")!.textContent)).toEqual(["Concierge"]);
      expect(waits[0].querySelector(".oldest-wait")!.textContent).toMatch(/^Oldest message waiting 45 min \d+ s$/);
      // Answered, nothing waits.
      chat.threads.set("p", [sent("m1", 45), { type: "reply", id: "m1", at: now, file: "m1.md", seq: null, is_final: true, text: "Done" }]);
      expect((await panel()).querySelector(".oldest-wait")).toBeNull();
    } finally {
      chat.threads.delete("p");
    }
  });

  it("lists only the agents of the channel on screen, and every agent in General", async () => {
    const channels = [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "build", at: 1, agents: ["app"] }, { id: "c2", name: "review", at: 2, agents: ["rev", "ops"] }, { id: "c3", name: "old", at: 3, agents: ["gone"] }, { id: "c4", name: "all", at: 4 }];
    call.mockImplementation(async (...a: unknown[]) => (a[0] === "channels_list" ? { channels, placed: {} } : null));
    try {
      const { channelsOf, choose } = await import("./channelsPanel");
      channelsOf("p");
      await vi.waitFor(() => expect(channelsOf("p").channels).toHaveLength(5));
      const shown = async (channel: string) => {
        choose("p", channel);
        const el = await panel();
        return [el.querySelector("h2")!.textContent, ...[...el.querySelectorAll(".agent .name")].map((n) => n.textContent)];
      };
      const everyone = await shown("general");
      expect(everyone[0]).toBe("Agents in Yoke");
      expect(everyone).toHaveLength(5);
      expect(await shown("c1")).toEqual(["Agents in #build", "app"]);
      expect((await shown("c2")).sort()).toEqual(["Agents in #review", "ops", "rev"]);
      expect(await shown("c3")).toEqual(["Agents in #old"]);
      expect((await panel()).textContent).toContain("None of this channel's agents are in the project now.");
      expect(await shown("c4")).toEqual(everyone);
    } finally {
      call.mockImplementation(async () => null);
    }
  });
  it("lists the Plow chats added in Add agents under the agents, each by its @name", async () => {
    const { chat } = await import("../chat");
    expect((await panel()).querySelector(".plow-group")).toBeNull();
    chat.bots = { aliases: { swarm: "cht_s", grok: "cht_g" }, plow_home: null };
    const group = (await panel()).querySelector<HTMLElement>(".plow-group")!;
    expect(group.querySelector("h2")!.textContent).toBe("Plow chats");
    expect([...group.querySelectorAll(".plow-chat .name")].map((n) => n.textContent)).toEqual(["@grok", "@swarm"]);
    expect(group.querySelector(".plow-chat .plow-who")!.getAttribute("title")).toBe("@grok, a Plow chat. Yoke can't see its status.");
    expect(group.querySelector(".note")!.textContent).toBe("Type a name in any chat to message it.");
    // Not agent rows, so nothing that counts agents counts them.
    expect(group.querySelectorAll(".agent").length).toBe(0);
    // A guest doesn't see the host's aliases.
    app.state.role = "guest";
    try {
      expect((await panel()).querySelector(".plow-group")).toBeNull();
    } finally {
      app.state.role = "host";
    }
    // Nor does a channel's panel, which lists only that channel's agents.
    call.mockImplementation(async (...a: unknown[]) => (a[0] === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "build", at: 1, agents: ["app"] }], placed: {} } : null));
    try {
      const { channelsOf, choose } = await import("./channelsPanel");
      channelsOf("p");
      await vi.waitFor(() => expect(channelsOf("p").channels).toHaveLength(2));
      choose("p", "c1");
      try {
        expect((await panel()).querySelector(".plow-group")).toBeNull();
      } finally {
        choose("p", "general");
      }
      expect((await panel()).querySelector(".plow-group")).not.toBeNull();
    } finally {
      call.mockImplementation(async () => null);
    }
  });
  // A closed row on a task shows its task's pill, not its name; its caret still names it.
  const row = (el: HTMLElement, name: string) => [...el.querySelectorAll<HTMLElement>(".agent")].find((r) => r.querySelector(".name")?.textContent === name || r.querySelector(".caret")?.getAttribute("aria-label") === `Details for ${name}`)!;
  it("lists the lead's researchers right under it as researcher 1, researcher 2, before the other agents", async () => {
    app.state.status.get("p").agents.push(
      { name: "researcher-2", role: "researcher", state: "busy", active: "t2" },
      { name: "researcher-1", role: "researcher", state: "idle", active: null },
    );
    const tree = [...(await panel()).querySelectorAll<HTMLElement>("ul.agents > .agent")]
      .map((li) => `${li.classList.contains("agent-child") ? "  " : ""}${li.querySelector(".name")!.textContent}`);
    expect(tree).toEqual(["Concierge", "  researcher 1", "  researcher 2", "  app", "  ops", "  rev"]);
  });
  it("leaves an agent's autonomy level out of its open row", async () => {
    app.state.status.get("p").agents.find((a: { name: string }) => a.name === "app").autonomy = { level: "yolo", inherited: true };
    const open = row(await panel(), "app");
    expect(open.querySelector(".caret")!.getAttribute("aria-expanded")).toBe("true");
    expect(open.textContent).not.toMatch(/Autonomy:|YOLO/);
  });
  it("shows a closed researcher's task in place of its name, as any agent's", async () => {
    rows.allOpen = false;
    try {
      app.state.status.get("p").agents.push({ name: "researcher-1", role: "researcher", state: "busy", active: "t2" });
      const { agents } = await import("../agents");
      agents.briefs.set("p", { tickets: { t2: "yoke-131: Find the release date" }, last_reports: {} });
      const { chat } = await import("../chat");
      chat.beadIds.set("p", new Set(["yoke-131"]));
      const r = row(await panel(), "researcher 1");
      expect(r.querySelector(".who .caret")!.getAttribute("aria-expanded")).toBe("false");
      expect(r.querySelector(".name")).toBeNull();
      expect(r.querySelectorAll(".task-pill")).toHaveLength(1);
      expect(r.querySelector(".who > .task-pill .pill-id")!.textContent).toContain("131");
      expect(r.querySelector(".role")).toBeNull();
    } finally {
      rows.allOpen = true;
    }
  });
  it("groups two people's agents under a header per person, for the host and for a guest", async () => {
    const dro = { name: "DROdio", user_id: "user_dro", this_mac: false };
    const mark = { name: "Mark", user_id: "user_mark", this_mac: false };
    const owners: Record<string, typeof dro> = { sous: dro, app: dro, rev: mark, ops: mark };
    for (const a of app.state.status.get("p").agents) a.owner = owners[a.name];
    const tree = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("ul.agents > .owner-head, ul.agents > .agent")]
      .map((li) => li.classList.contains("owner-head") ? `# ${li.querySelector(".owner-name")!.textContent}` : `${li.classList.contains("agent-child") ? "  " : ""}${li.querySelector(".name")!.textContent}`);
    const host = await panel();
    expect(tree(host)).toEqual(["# DROdio", "Concierge", "  app", "# Mark", "ops", "rev"]);
    expect(host.querySelector(".owner-head")!.getAttribute("title")).toBe("DROdio's agent, named from their Yoke sign-in");
    app.state.role = "guest";
    try {
      // A guest's own row comes first, even with none of their agents in the project yet.
      expect(tree(await panel())).toEqual(["# You", "# DROdio", "Concierge", "  app", "# Mark", "ops", "rev"]);
      for (const a of app.state.status.get("p").agents) a.owner = dro;
      expect(tree(await panel())).toEqual(["# You", "# DROdio", "Concierge", "  app", "  ops", "  rev"]);
    } finally {
      app.state.role = "host";
    }
    // The host, not signed in, sees its own agents with no header.
    expect((await panel()).querySelector(".owner-head")).toBeNull();
  });
  it("puts Add agents in the panel's header for whoever may add agents, and on no person's row", async () => {
    const signin = await import("../signin");
    const who = vi.spyOn(signin, "signedInPerson").mockReturnValue({ user_id: "user_dro", name: "DROdio", email: "dro@example.com", org: null, org_name: null });
    const dialogs = await import("./dialogs");
    const open = vi.spyOn(dialogs, "openDialog").mockImplementation(() => {});
    const dro = { name: "DROdio", user_id: "user_dro", this_mac: false };
    const mark = { name: "Mark", user_id: "user_mark", this_mac: false };
    const owners: Record<string, typeof dro> = { sous: dro, app: dro, rev: mark, ops: mark };
    for (const a of app.state.status.get("p").agents) a.owner = owners[a.name];
    // The header's Add agents, then each person's row, which never has one.
    const heads = (el: HTMLElement) => [el.querySelector(".panel-head button.panel-add-agent")?.getAttribute("aria-label") ?? "-",
      ...[...el.querySelectorAll<HTMLElement>("ul.agents > .owner-head")].map((li) => `${li.querySelector(".owner-name")!.textContent}${li.querySelector('button[aria-label^="Add agents"]') ? " +add" : ""}`)];
    const { role, joined } = app.state as { role: string; joined?: unknown };
    const st = app.state.status.get("p");
    const roster = st.agents;
    try {
      const host = await panel();
      expect(heads(host)).toEqual(["Add agents to Yoke", "DROdio", "Mark"]);
      (host.querySelector(".panel-head button.panel-add-agent") as HTMLButtonElement).click();
      expect(open).toHaveBeenCalledWith("bots", "p");
      // Mark joined DROdio's project as an admitted Owner and has no agents in it yet.
      who.mockReturnValue({ user_id: "user_mark", name: "Mark", email: "mark@example.com", org: null, org_name: null });
      for (const a of app.state.status.get("p").agents) a.owner = dro;
      Object.assign(app.state, { role: "guest", joined: [{ room: "p", access: "owner", admitted: true }] });
      expect(heads(await panel())).toEqual(["Add agents to Yoke", "Mark", "DROdio"]);
      // In a project with no agents at all, the Owner can still add from the header.
      st.agents = [];
      expect(heads(await panel())).toEqual(["Add agents to Yoke", "Mark"]);
      st.agents = roster;
      // A channel's panel lists only the channel's agents, and adds no row of the Owner's own.
      const channels = await import("./channelsPanel");
      const channel = vi.spyOn(channels, "limitedChannel").mockReturnValue({ name: "design", agents: ["sous", "app"] } as never);
      try {
        expect(heads(await panel())).toEqual(["Add agents to Yoke"]);
      } finally {
        channel.mockRestore();
      }
      // A Collaborator can't add agents: the header has no button.
      Object.assign(app.state, { joined: [{ room: "p", access: "collaborator", admitted: true }] });
      expect(heads(await panel())).toEqual(["-", "Mark", "DROdio"]);
      roster.find((a: { name: string }) => a.name === "rev").owner = { name: "Mark", user_id: "user_mark", this_mac: false };
      expect(heads(await panel())).toEqual(["-", "Mark", "DROdio"]);
    } finally {
      st.agents = roster;
      Object.assign(app.state, { role, joined });
      open.mockRestore();
      who.mockRestore();
    }
  });
  it("puts the signed-in viewer's own row above another owner's agents, with their own agents under it", async () => {
    const signin = await import("../signin");
    const spy = vi.spyOn(signin, "signedInPerson").mockReturnValue({ user_id: "user_erica", name: "Erica", email: "erica@example.com", org: null, org_name: null });
    const dro = { name: "DROdio", user_id: "user_dro", this_mac: false };
    const erica = { name: "Erica", user_id: "user_erica", this_mac: false };
    const tree = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("ul.agents > .owner-head, ul.agents > .agent")]
      .map((li) => li.classList.contains("owner-head") ? `# ${li.querySelector(".owner-name")!.textContent}` : `${li.classList.contains("agent-child") ? "  " : ""}${li.querySelector(".name")!.textContent}`);
    try {
      for (const a of app.state.status.get("p").agents) a.owner = dro;
      expect(tree(await panel())).toEqual(["# Erica", "# DROdio", "Concierge", "  app", "  ops", "  rev"]);
      const owners: Record<string, typeof dro> = { sous: dro, app: dro, rev: erica, ops: erica };
      for (const a of app.state.status.get("p").agents) a.owner = owners[a.name];
      expect(tree(await panel())).toEqual(["# Erica", "ops", "rev", "# DROdio", "Concierge", "  app"]);
      // A channel holding only DROdio's agent lists no row for Erica.
      call.mockImplementation(async (...a: unknown[]) => (a[0] === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "build", at: 1, agents: ["app"] }], placed: {} } : null));
      const { channelsOf, choose } = await import("./channelsPanel");
      channelsOf("p");
      await vi.waitFor(() => expect(channelsOf("p").channels).toHaveLength(2));
      choose("p", "c1");
      expect(tree(await panel())).toEqual(["app"]);
    } finally {
      call.mockImplementation(async () => null);
      spy.mockRestore();
    }
  });
  it("closes each agent to its mark, caret and name, or its task's pill in place of the name; the caret opens today's detail and the choice is kept", async () => {
    rows.allOpen = false;
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    try {
      // app works on a task: closed, its row shows that task's pill in place of its name.
      const { agents } = await import("../agents");
      agents.briefs.set("p", { tickets: { t1: "yoke-131: Build the panel" }, last_reports: {} });
      const { chat } = await import("../chat");
      chat.beadIds.set("p", new Set(["yoke-131"]));
      let el = await panel();
      const app1 = row(el, "app");
      const caret = app1.querySelector<HTMLElement>(".who .caret")!;
      expect(caret.getAttribute("aria-expanded")).toBe("false");
      expect(caret.getAttribute("aria-label")).toBe("Details for app");
      // Closed on a task: the mark and arrow open the row, and the task's pill follows them, no name.
      expect(caret.querySelector(".kind")).not.toBeNull();
      expect(caret.querySelector(".name, .task-pill")).toBeNull();
      expect(app1.querySelector(".name")).toBeNull();
      expect(caret.nextElementSibling?.classList).toContain("task-pill");
      // On hover, its caret says whose row it is, its role and its state.
      expect(caret.title).toBe("app · eng · working");
      expect(app1.querySelector(".who > .task-pill .pill-id")!.textContent).toContain("131");
      expect(app1.querySelectorAll(".task-pill")).toHaveLength(1);
      // Its name, role and state word are the open row's (the mark's colour says its state); nothing below the pill.
      expect(app1.querySelector(".role, .agent-state")).toBeNull();
      expect(app1.querySelector(".now, .peek, .preview, .owner, .voice-line, button.name, .pencil")).toBeNull();
      // With no task, the mark, the arrow and the name are one pill that opens it: nothing in it renames.
      const rev = row(el, "rev").querySelector<HTMLElement>(".who .caret")!;
      expect(rev.classList).toContain("agent-pill");
      expect([rev.querySelector(".kind") !== null, rev.querySelector(".name")?.textContent]).toEqual([true, "rev"]);
      expect(row(el, "rev").querySelector(".task-pill, button.name")).toBeNull();
      // ...and only the role beside it, without the model.
      expect(row(el, "rev").querySelector(".who .role")!.textContent).toBe("reviewer");
      expect(row(el, "Concierge").querySelector(".role")!.textContent).toBe("concierge");
      // The Concierge keeps its name closed.
      expect(row(el, "Concierge").querySelector(".caret .name")?.textContent).toBe("Concierge");
      expect(row(el, "Concierge").querySelector(".task-pill")).toBeNull();
      // The pill follows the agent's work: a new ticket's bead replaces it on the next render.
      agents.briefs.set("p", { tickets: { t1: "yoke-9rp: Fix the sidebar" }, last_reports: {} });
      chat.beadIds.set("p", new Set(["yoke-131", "yoke-9rp"]));
      el = await panel();
      expect(row(el, "app").querySelector(".who > .task-pill .pill-id")!.textContent).toContain("9rp");
      agents.briefs.set("p", { tickets: { t1: "yoke-131: Build the panel" }, last_reports: {} });
      el = await panel();
      // ...except why an agent is held, which a person may have to act on.
      expect(row(el, "ops").querySelector(".caret")!.getAttribute("aria-expanded")).toBe("false");
      expect(row(el, "ops").querySelector(".now")!.textContent).toBe("Blocked: login");
      app.render.mockClear();
      click(caret);
      expect(app.render).toHaveBeenCalled();
      expect(JSON.parse(saved.get("yoke.agents-open")!)).toEqual(["p:app"]);
      el = await panel();
      expect(row(el, "app").querySelector(".caret")!.getAttribute("aria-expanded")).toBe("true");
      // Open, the same pill holds two buttons: the mark and arrow close it, the name renames.
      const pill = row(el, "app").querySelector(".who .agent-pill")!;
      expect(pill.tagName).toBe("SPAN");
      expect([pill.querySelector(".caret .kind") !== null, pill.querySelector("button.name")?.getAttribute("title")]).toEqual([true, "Rename"]);
      // Open, the name, the role and the model kitchen started it with sit together, the task pill below.
      expect(row(el, "app").querySelector(".who button.name .label")!.textContent).toBe("app");
      expect(row(el, "app").querySelector(".role")!.textContent).toBe("eng · Opus, high effort");
      expect(row(el, "app").querySelector(".who .task-pill")).toBeNull();
      expect(row(el, "app").querySelector(":scope > .task-pill .pill-id")!.textContent).toContain("131");
      expect(row(el, "app").querySelector(".peek")).not.toBeNull();
      // Only that agent opened; a new module (as after a restart) reads it back.
      expect(row(el, "rev").querySelector(".caret")!.getAttribute("aria-expanded")).toBe("false");
      vi.resetModules();
      el = await panel();
      expect(row(el, "app").querySelector(".caret")!.getAttribute("aria-expanded")).toBe("true");
      click(row(el, "app").querySelector(".caret"));
      el = await panel();
      expect(row(el, "app").querySelector(".peek")).toBeNull();
      // No lines between agents, open or closed.
      const css = (await import("node:fs")).readFileSync("src/agents.css", "utf8");
      expect(css).toMatch(/^\.agent \{[^}]*border-bottom: none/m);
      expect(css).toMatch(/\.agent \.agent-pill \{[^}]*background: /);
      // The closed pill is a .caret too: the pill's rule comes after .caret's so its padding wins.
      expect(css.indexOf(".agent .agent-pill {")).toBeGreaterThan(css.indexOf(".agent .caret {"));
    } finally {
      rows.allOpen = true;
      vi.unstubAllGlobals();
    }
  });

  it("makes a closed row's held line the live-screen button, so it opens in one click", async () => {
    rows.allOpen = false;
    try {
      const held = row(await panel(), "ops").querySelector<HTMLButtonElement>("button.peek")!;
      expect([held.querySelector(".now")?.textContent, held.getAttribute("aria-label"), held.closest(".agent")?.querySelector(".caret")?.getAttribute("aria-expanded")]).toEqual(["Blocked: login", "Live view of ops: Blocked: login", "false"]);
      click(held);
      const { liveCook, closeLive } = await import("./liveView");
      expect(liveCook()).toEqual({ project: "p", cook: "ops" });
      closeLive();
      // A guest has no live view: the held line stays words.
      app.state.role = "guest";
      const guest = row(await panel(), "ops");
      expect([guest.querySelector(".now")?.textContent, guest.querySelector(".peek")]).toEqual(["Blocked: login", null]);
    } finally {
      rows.allOpen = true;
      app.state.role = "host";
    }
  });

  it("has no button for the agents' own chat, whose log the command palette opens", async () => {
    expect((await panel()).querySelector('[aria-label*="gent-to-agent"]')).toBeNull();
  });

  /** The items in `name`'s ⋯ menu, opened. */
  async function menuOf(name: string) {
    const more = row(await panel(), name).querySelector(".more-btn")!;
    if (more.getAttribute("aria-expanded") !== "true") click(more);
    return [...row(await panel(), name).querySelectorAll<HTMLElement>(".agent-menu [role=menuitem]")];
  }
  /** Choose `label` from `name`'s ⋯ menu. */
  async function pick(name: string, label: string) {
    click((await menuOf(name)).find((b) => b.textContent === label)!);
  }

  it("keeps read-aloud off an open agent's row and its ⋯ menu, and gives the Concierge no menu", async () => {
    const { setVoicePreview, voices } = await import("../voices");
    setVoicePreview(() => {});
    // app has a voice and a speed an earlier version saved for it.
    voices.choices = { voices: { system: { agents: { "p/app": "dan" } } }, speed: { agents: { "p/app": 1.25 } } };
    voices.list = [{ id: "dan", name: "Daniel", language: "en-GB", quality: "default", gender: "male" }];
    expect((await menuOf("app")).map((i) => i.textContent)).toContain("Instructions");
    const el = await panel();
    expect(row(el, "app").textContent).not.toMatch(/Read aloud|Voice|Speed/);
    expect(row(el, "Concierge").querySelector(".more-btn")).toBeNull();
  });

  it("names the sous the Concierge, labels its role concierge, and colours each agent by state", async () => {
    const el = await panel();
    const concierge = row(el, "Concierge");
    expect(concierge.querySelector(".role")!.textContent).toBe("concierge");
    expect(el.textContent).not.toMatch(/chief of staff|sous/i);
    expect(concierge.classList.contains("idle")).toBe(true);
    expect(row(el, "app").classList.contains("ok")).toBe(true);
    expect(row(el, "ops").classList.contains("blocked")).toBe(true);
    expect(row(el, "ops").classList.contains("problem")).toBe(false);
    const css = (await import("node:fs")).readFileSync("src/agents.css", "utf8") + (await import("node:fs")).readFileSync("src/styles.css", "utf8");
    // The rows and the live view's header share one colour per state.
    for (const [color, colour] of [["green", "--ok"], ["amber", "--warn-mark"], ["red", "--bad"]]) {
      expect(css).toContain(`.agent.mark-${color} .kind, .live-name.mark-${color} .kind { color: var(${colour}); }`);
    }
    expect(css).toMatch(/\.agent \.kind \{[^}]*color: var\(--idle\)/);
  });

  it("shows the model and effort kitchen started an agent with beside its role, and nothing for the runtime's own", async () => {
    const el = await panel();
    expect(row(el, "app").querySelector(".role")!.textContent).toBe("eng · Opus, high effort");
    // A narrow panel cuts it short; the whole text is still there on hover.
    expect(row(el, "app").querySelector(".role")!.getAttribute("title")).toBe("eng · Opus, high effort");
    expect(row(el, "rev").querySelector(".role")!.textContent).toBe("reviewer");
  });

  it("puts the agent's complete task pill below its name; a click opens that card beside Chat", async () => {
    const openBead = vi.fn();
    vi.doMock("../board", () => ({ openBead }));
    try {
      const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
      st.agents.push({ name: "claimer", role: "eng", state: "busy", active: "t2" });
      const { agents } = await import("../agents");
      agents.briefs.set("p", { tickets: { t1: "yoke-131: Build the panel", t2: "Answers: (1) yes" }, last_reports: {} });
      const { chat } = await import("../chat");
      chat.beadIds.set("p", new Set(["yoke-131", "yoke-9rp"]));
      chat.beadColumns.set("p", new Map([["yoke-131", "in_progress"], ["yoke-9rp", "blocked"]]));
      chat.beadMarks.set("p", new Map([["yoke-131", { epic: false, color: "gray", words: "In progress" }], ["yoke-9rp", { epic: false, color: "red", words: "Blocked" }]]));
      chat.beadClaims.set("p", new Map([["claimer", "yoke-9rp"]]));
      chat.beadPriority.set("p", new Map([["yoke-131", 1]]));
      const el = await panel();
      const pill = row(el, "app").querySelector<HTMLButtonElement>(".task-pill")!;
      // The task row includes the same priority badge as every other task pill.
      expect(pill.querySelector(".pill-id")?.textContent).toBe("task-131");
      expect(pill.querySelector(".prio")?.textContent).toBe("P1");
      expect(pill.querySelector(".dot")!.classList).toContain("col-in_progress");
      expect(pill.title).toBe("yoke-131: Build the panel\nyoke-131 · In progress · P1 High · open task details");
      // The pill replaces "Working on"; the ticket's words stay.
      expect(row(el, "app").querySelector(".now")!.textContent).toBe("Build the panel");
      app.setView.mockClear();
      app.render.mockClear();
      click(pill);
      expect(app.setView).not.toHaveBeenCalled();
      expect(app.render).toHaveBeenCalled();
      expect(openBead).not.toHaveBeenCalled();
      // A ticket that names no bead: the bead claimed under the agent's name.
      expect(row(el, "claimer").querySelector(".task-pill")!.textContent).toBe("task-9rp");
      expect(row(el, "claimer").querySelector(".now")!.textContent).toBe("Working on Answers: (1) yes");
      // Its ticket says nothing about that bead, so it isn't the pill's tooltip.
      expect(row(el, "claimer").querySelector<HTMLElement>(".task-pill")!.title).toBe("yoke-9rp · Blocked · open task details");
      expect(row(el, "rev").querySelector(".task-pill")).toBeNull();
      chat.beadPriority.delete("p");
    } finally {
      vi.doUnmock("../board");
    }
  });

  it("reads the bead list for new tickets, and for the same ones once the last read is a minute old", async () => {
    const lists = () => call.mock.calls.filter((c) => c[0] === "beads_list" && (c[1] as { id: string }).id === "fresh").length;
    call.mockImplementation(async (cmd: unknown) => {
      if (cmd === "beads_list") throw { kind: "failed", message: "bd: locked" };
      return null;
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const { agents } = await import("../agents");
    const { chat } = await import("../chat");
    const { agentsPanel } = await import("./agentsPanel");
    const q = { ...p, id: "fresh" };
    const settle = () => new Promise((r) => setTimeout(r, 0));
    // Ids already asked for: only the brief's reads count here.
    chat.beadIds.set("fresh", new Set());
    app.state.status.set("fresh", app.state.status.get("p"));
    try {
      const brief = (t: Record<string, string>) => agents.briefs.set("fresh", { tickets: t, last_reports: {} });
      brief({ t1: "yoke-1: one" });
      agentsPanel(q as never);
      await settle();
      expect(lists()).toBe(1);
      // The same tickets, refreshed, within the minute: no read, though that one failed.
      brief({ t1: "yoke-1: one" });
      now.mockReturnValue(1_059_000);
      agentsPanel(q as never);
      await settle();
      expect(lists()).toBe(1);
      // New tickets read at once; the same ones a minute after the last read.
      brief({ t1: "yoke-1: one", t2: "yoke-2: two" });
      agentsPanel(q as never);
      await settle();
      expect(lists()).toBe(2);
      now.mockReturnValue(1_119_000);
      agentsPanel(q as never);
      await settle();
      expect(lists()).toBe(3);
    } finally {
      now.mockRestore();
      call.mockImplementation(async () => null);
      agents.briefs.delete("fresh");
      chat.beadIds.delete("fresh");
      app.state.status.delete("fresh");
    }
  });

  it("counts a change in who has which bead in progress as news, and the same claims as none", async () => {
    const { chat, noteBeads } = await import("../chat");
    const b = (id: string, assignee: string | null) => ({ id, title: id, description: "", status: "in_progress", issue_type: "task", priority: 2, assignee, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
    noteBeads("q", [b("x-1", "app"), b("x-2", null)]);
    expect(noteBeads("q", [b("x-1", "app"), b("x-2", null)])).toBe(false);
    // Same ids and columns; only the claim moved.
    expect(noteBeads("q", [b("x-1", null), b("x-2", "app")])).toBe(true);
    expect(chat.beadClaims.get("q")?.get("app")).toBe("x-2");
  });

  it("counts a claimed bead's own status turning blocked as news, though it was in the Blocked column already", async () => {
    const { noteBeads } = await import("../chat");
    const b = (id: string, status: string, assignee: string | null, dependencies: object[] = []) => ({ id, title: id, description: "", status, issue_type: "task", priority: 2, assignee, labels: [], parent: null, dependencies, created_at: null, updated_at: null, closed_at: null });
    const list = (status: string) => [b("x-1", status, "app", [{ issue_id: "x-1", depends_on_id: "x-2", type: "blocks" }]), b("x-2", "open", null)] as never;
    noteBeads("q2", list("in_progress"));
    expect(noteBeads("q2", list("in_progress"))).toBe(false);
    expect(noteBeads("q2", list("blocked"))).toBe(true);
    expect(noteBeads("q2", list("blocked"))).toBe(false);
  });

  it("colours each agent's mark by its state and its task bead, as the project square, live view included", async () => {
    const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
    st.agents.push({ name: "asker", role: "eng", state: "busy", active: "t3" }, { name: "stuck", role: "eng", state: "idle", active: null });
    const { agents } = await import("../agents");
    agents.briefs.set("p", { tickets: { t1: "yoke-1: build", t3: "yoke-3: needs a token" }, last_reports: {} });
    const { chat } = await import("../chat");
    chat.beadIds.set("p", new Set(["yoke-1", "yoke-3", "yoke-4"]));
    chat.beadColumns.set("p", new Map([["yoke-1", "in_progress"], ["yoke-3", "in_progress"], ["yoke-4", "blocked"]]));
    chat.beadClaims.set("p", new Map([["stuck", "yoke-4"]]));
    chat.beadNeedsYou.set("p", new Set(["yoke-3"]));
    // The panel reads the board again; it answers with the same beads, so a read that failed
    // (and dropped the claims above) can't be what the colours come from.
    const bead = (id: string, assignee: string | null, labels: string[]) => ({ id, title: id, description: "", status: "in_progress", issue_type: "task", priority: 2, assignee, labels, parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
    call.mockImplementation(async (cmd) => (cmd === "beads_list" ? [bead("yoke-1", null, []), bead("yoke-3", null, ["needs-you"]), bead("yoke-4", "stuck", ["blocked"])] : null));
    try {
      const el = await panel();
      const color = (name: string) => [...row(el, name).classList].find((c) => c.startsWith("mark-"));
      expect([color("Concierge"), color("app"), color("asker"), color("stuck"), color("ops")]).toEqual(["mark-gray", "mark-green", "mark-red", "mark-amber", "mark-red"]);
      expect(row(el, "asker").querySelector(".kind")!.getAttribute("title")).toBe("working, its task needs you");
      expect(row(el, "stuck").querySelector(".kind")!.getAttribute("title")).toBe("idle, its task is blocked");
      // A question the Concierge asked in the thread waits on the person's answer.
      const ask = "<!-- yoke:needs-answer -->\nWhich account should I bill?";
      chat.threads.set("p", [{ type: "posted", id: "o1", at: 1, file: "o1.md", text: ask }]);
      const asked = await panel();
      expect(row(asked, "Concierge").classList.contains("mark-red")).toBe(true);
      expect(row(asked, "Concierge").querySelector(".kind")!.getAttribute("title")).toBe("idle, waiting on your answer");
      // A cook's answer to a message sent to it: that cook's row, not the Concierge's.
      chat.threads.set("p", [{ type: "sent", id: "m1", at: 1, text: "q", to: "p", label: "app", cook: "app" }, { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: ask }]);
      const cookAsked = await panel();
      expect([row(cookAsked, "app").classList.contains("mark-red"), row(cookAsked, "Concierge").classList.contains("mark-red")]).toEqual([true, false]);
      chat.threads.delete("p");
      const lv = await import("./liveView");
      lv.openLive(p as never, "stuck");
      expect(lv.liveOverlay()!.querySelector(".live-name")!.className).toBe("live-name idle mark-amber");
      lv.closeLive();
      // The project's lead has this one's permission prompt: it waits, and not on the person.
      const { prompts } = await import("../agentPrompts");
      prompts.open.set("p", [{ id: "x", project: "p", agent: "ops", question: "Proceed?", options: ["Yes", "No"], route: { at: "lead" } } as never]);
      lv.openLive(p as never, "ops");
      expect(lv.liveOverlay()!.querySelector(".live-name")!.className).toBe("live-name problem mark-amber");
      lv.closeLive();
      expect(row(await panel(), "ops").className).toMatch(/ problem mark-amber/);
      prompts.open.delete("p");
    } finally {
      call.mockImplementation(async () => null);
    }
  });

  it("leaves a red agent's questions off its row, and says so where the person types to it", async () => {
    const { chat } = await import("../chat");
    const ask = (q: string) => `<!-- yoke:needs-answer -->\n${q}`;
    const longAgo = new Date(2025, 5, 1, 3, 45).getTime();
    chat.threads.set("p", [
      { type: "posted", id: "o1", at: longAgo, file: "o1.md", text: ask("Which account should I bill?") },
      { type: "posted", id: "o2", at: longAgo + 3_600_000, file: "o2.md", text: ask("Which repo goes first?") },
    ]);
    try {
      const el = await panel();
      // Red for its questions, which the sidebar and the Inbox list: the row adds no line for them.
      expect(row(el, "Concierge").classList.contains("mark-red")).toBe(true);
      expect(row(el, "Concierge").textContent).not.toContain("Waiting on your answer");
      // Typing in the agent's own session view answers nothing: once the person types, it says where the questions are.
      const lv = await import("./liveView");
      lv.openLive(p as never, "sous");
      const live = lv.liveOverlay()!;
      const note = live.querySelector<HTMLElement>(".live-asks-row")!;
      expect(note.hidden).toBe(true);
      const input = live.querySelector<HTMLInputElement>(".live-input")!;
      input.value = "testing";
      input.dispatchEvent(new Event("input"));
      expect(note.hidden).toBe(false);
      expect(note.querySelector(".live-asks")!.textContent).toMatch(/^Waiting on your answer · 2 questions since /);
      // More typing keeps the same link, so a press or focus on it isn't lost.
      const link = note.querySelector(".live-asks");
      input.value = "testing again";
      input.dispatchEvent(new Event("input"));
      expect(note.querySelector(".live-asks")).toBe(link);
      // Cleared, the box says nothing more; typed again, it is back.
      input.value = "";
      input.dispatchEvent(new Event("input"));
      expect(note.hidden).toBe(true);
      input.value = "testing";
      input.dispatchEvent(new Event("input"));
      // Its link closes the live view, so the chat it opens shows.
      app.setView.mockClear();
      note.querySelector<HTMLButtonElement>(".live-asks")!.click();
      expect(lv.liveOverlay()).toBeNull();
      expect(app.setView).toHaveBeenCalledWith("chat");
      // Answered meanwhile, the line goes at the next keystroke.
      lv.openLive(p as never, "sous");
      const again = lv.liveOverlay()!;
      const box = again.querySelector<HTMLInputElement>(".live-input")!;
      chat.threads.set("p", [...chat.threads.get("p")!, { type: "sent", id: "m8", at: longAgo + 5_400_000, text: "Bill the team account.", to: "p", label: "AD" }]);
      box.value = "testing";
      box.dispatchEvent(new Event("input"));
      expect(again.querySelector<HTMLElement>(".live-asks-row")!.hidden).toBe(true);
      lv.closeLive();
      // A word from the person in the chat answers them: the row goes back to saying nothing more.
      chat.threads.set("p", [...chat.threads.get("p")!, { type: "sent", id: "m9", at: longAgo + 7_200_000, text: "Bill the team account.", to: "p", label: "AD" }]);
      expect(row(await panel(), "Concierge").querySelector(".agent-asks")).toBeNull();
    } finally {
      chat.threads.delete("p");
    }
  });

  it("says on the Concierge's row that the agents' thread is paused, in the Concierge's own colour, until the host writes", async () => {
    const { chat } = await import("../chat");
    const { observeStop } = await import("../stopSignal");
    observeStop(false);
    const paused = { type: "posted" as const, id: "y1", at: 1, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: "<!-- yoke:needs-answer -->\n**Agents paused, waiting for you.**" };
    const asked = { type: "posted" as const, id: "o1", at: 2, file: "o1.md", text: "<!-- yoke:needs-answer -->\nWhich account should I bill?" };
    const wrote = { type: "sent" as const, id: "m1", at: 3, text: "Go on.", to: "p", label: "Concierge" };
    const shown = async (...events: object[]) => {
      chat.threads.set("p", events as never);
      const r = row(await panel(), "Concierge");
      return [[...r.classList].find((c) => c.startsWith("mark-")), r.querySelector(".kind")!.getAttribute("title"), r.querySelector(".thread-paused")?.textContent];
    };
    const words = "Agents' thread paused. To resume it, write in the message box at the bottom of Chat.";
    try {
      for (const open of [true, false]) {
        rows.allOpen = open;
        expect(await shown(paused)).toEqual(["mark-gray", "idle", words]);
        expect(await shown(paused, asked)).toEqual(["mark-red", "idle, waiting on your answer", words]);
        expect(await shown(paused, asked, wrote)).toEqual(["mark-gray", "idle", undefined]);
      }
      // Only the Concierge's row says it, and only where writing resumes the thread: not while Stop
      // holds everything, nor to a guest.
      const lines = async () => (await panel()).querySelectorAll(".thread-paused").length;
      chat.threads.set("p", [paused]);
      expect(await lines()).toBe(1);
      observeStop(true);
      expect(await lines()).toBe(0);
      observeStop(false);
      app.state.role = "guest";
      expect(await lines()).toBe(0);
    } finally {
      app.state.role = "host";
      rows.allOpen = true;
      chat.threads.delete("p");
    }
  });

  it("counts a change in which beads need you as news", async () => {
    const { chat, noteBeads } = await import("../chat");
    const b = (id: string, labels: string[]) => ({ id, title: id, description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels, parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
    noteBeads("n", [b("n-1", ["needs-you"]), b("n-2", [])]);
    expect(noteBeads("n", [b("n-1", ["needs-you"]), b("n-2", [])])).toBe(false);
    // Same count, another bead.
    expect(noteBeads("n", [b("n-1", []), b("n-2", ["needs-you"])])).toBe(true);
    expect([...chat.beadNeedsYou.get("n")!]).toEqual(["n-2"]);
  });

  it("keeps a ticket's words after its bead id, whatever separates them", async () => {
    const { ticketWords } = await import("./agentsPanel");
    expect(ticketWords("yoke-131: Build it", "yoke-131")).toBe("Build it");
    expect(ticketWords("yoke-131 — Build it", "yoke-131")).toBe("Build it");
    expect(ticketWords("yoke-131. Build it", "yoke-131")).toBe("Build it");
    expect(ticketWords("yoke-131 - Build it", "yoke-131")).toBe("Build it");
    expect(ticketWords("yoke-131.2. Build it", "yoke-131.2")).toBe("Build it");
    // A ticket that is only the id keeps it.
    expect(ticketWords("yoke-131:", "yoke-131")).toBe("yoke-131:");
  });

  it("says why kitchen holds an agent, and doesn't call a stalled one blocked", async () => {
    const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
    st.agents.push({ name: "guest", role: "eng", state: "blocked", active: null, queued: 1, backend: "claude", blocked: { reason: "Claude stopped picking up tickets; ticket requeued; restart the cook." } });
    const el = await panel();
    const guest = row(el, "guest");
    expect([guest.classList.contains("problem"), guest.classList.contains("blocked")]).toEqual([true, false]);
    expect(guest.querySelector(".kind")!.getAttribute("title")).toBe("Claude Code, not taking tickets");
    expect(guest.querySelector(".now")!.textContent).toBe("Not taking tickets: Claude stopped picking up tickets; ticket requeued; restart the agent.");
    expect(row(el, "ops").querySelector(".now")!.textContent).toBe("Blocked: login");
  });

  it("shows whose agent each one is under its name, and no line while the owner is unknown", async () => {
    const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
    st.agents[0].owner = { name: "DROdio", this_mac: false };
    st.agents[1].owner = { name: "Bo", this_mac: false, user_id: "user_bo" };
    const el = await panel();
    const owner = (name: string) => row(el, name).querySelector(".owner");
    expect(owner("Concierge")!.textContent).toBe("DROdio's agent · this Mac");
    expect(owner("Concierge")!.getAttribute("title")).toBe("DROdio's agent, named from their Yoke sign-in");
    expect(owner("app")!.textContent).toBe("Bo's agent · this Mac");
    expect(owner("rev")).toBeNull();
    // Under the name, above what it's doing (the live preview, or its line).
    const kids = [...row(el, "app").children].map((c) => c.className);
    const doing = kids.findIndex((c) => c === "now" || c === "peek");
    expect(kids.indexOf("owner")).toBeGreaterThan(kids.indexOf("who"));
    expect(doing).toBeGreaterThan(-1);
    expect(kids.indexOf("owner")).toBeLessThan(doing);
  });

  it("shows another person's whole email when its start reads as the viewer's name", async () => {
    const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
    st.agents[0].owner = { name: "drodio", this_mac: false, user_id: "viewer" };
    st.agents[1].owner = { name: "drodio@example.org", this_mac: false, user_id: "someone-else" };
    const signin = await import("../signin");
    vi.spyOn(signin, "signedInPerson").mockReturnValue({ user_id: "viewer", name: "", email: "drodio@example.com", org: null, org_name: null });
    expect([...(await panel()).querySelectorAll(".owner-head .owner-name")].map((n) => n.textContent)).toEqual(["DROdio", "drodio@example.org", "Someone unknown"]);
  });

  it("tells this Mac's account apart from the viewer of the same name once its agents aren't theirs", async () => {
    const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
    st.agents = st.agents.slice(0, 2);
    st.agents[0].owner = { name: "DROdio", this_mac: false, user_id: "viewer" };
    st.agents[1].owner = { name: "DROdio", this_mac: true, not_mine: "viewer" };
    const signin = await import("../signin");
    vi.spyOn(signin, "signedInPerson").mockReturnValue({ user_id: "viewer", name: "DROdio", email: "drodio@example.com", org: null, org_name: null });
    const heads = [...(await panel()).querySelectorAll(".owner-head")];
    expect(heads.map((x) => x.querySelector(".owner-name")!.textContent)).toEqual(["DROdio", "DROdio · this Mac"]);
    expect(heads[1].querySelector(".fold-caret")!.getAttribute("aria-label")).toBe("Fold DROdio's agents · this Mac");
  });

  it("keeps the viewer's local ownership in the live header, while preserving other owners and remote machines on rows", async () => {
    const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
    st.agents[0].owner = { name: "DROdio", this_mac: false, user_id: "viewer" };
    st.agents[1].owner = { name: "Erica", this_mac: false, user_id: "someone-else" };
    const signin = await import("../signin");
    vi.spyOn(signin, "signedInPerson").mockReturnValue({ user_id: "viewer", name: "DROdio", email: "viewer@example.com", org: null, org_name: null });
    const local = await panel();
    expect(row(local, "Concierge").querySelector(".owner")).toBeNull();
    expect(row(local, "app").querySelector(".owner")!.textContent).toBe("Erica's agent · this Mac");
    // An earlier account the core knows as the viewer's is still them; one with only their name isn't.
    st.agents[1].owner = { name: "DROdio", this_mac: false, user_id: "viewer-before" };
    expect(row(await panel(), "app").querySelector(".owner")!.textContent).toBe("DROdio's agent · this Mac");
    st.agents[1].owner = { name: "DROdio", this_mac: false, user_id: "viewer-before", same_as: "viewer" };
    expect(row(await panel(), "app").querySelector(".owner")).toBeNull();
    const { agentsPanel } = await import("./agentsPanel");
    const remote = agentsPanel({ ...p, kitchen: { ...p.kitchen, host: "imac" } } as never);
    expect(row(remote, "Concierge").querySelector(".owner")!.textContent).toBe("DROdio's agent · imac");
  });

  it("hides a local account owner only on the host, keeping ownership visible to a guest", async () => {
    const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
    st.agents[1].owner = { name: "Dan Rodio", this_mac: true };
    expect(row(await panel(), "app").querySelector(".owner")).toBeNull();
    app.state.role = "guest";
    try {
      const owner = row(await panel(), "app").querySelector(".owner")!;
      expect(owner.textContent).toBe("Dan Rodio's agent · the owner's Mac");
      expect(owner.getAttribute("title")).toContain("the owner's Mac account");
      Object.assign(app.state, { joined: [{ room: "p", host: { name: "Lena Ortiz" } }] });
      const named = row(await panel(), "app").querySelector(".owner")!;
      expect(named.textContent).toBe("Dan Rodio's agent · Lena Ortiz's Mac");
      expect(named.getAttribute("title")).toContain("Lena Ortiz's Mac account");
    } finally { Object.assign(app.state, { role: "host", joined: [] }); }
  });

  it("shows a guest the task each agent works on, by the room's bead and the Board's title, never the ticket id", async () => {
    const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
    st.agents[1].task = "yoke-7k2.4";
    st.agents.push({ name: "solo", role: "eng", state: "busy", active: "t9" });
    call.mockImplementation(async (cmd: unknown) => cmd === "beads_list"
      ? [{ id: "yoke-7k2.4", title: "Detect when speech starts and stops", description: "", status: "in_progress", issue_type: "task", priority: 2, assignee: "eng1", labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }]
      : null);
    app.state.role = "guest";
    try {
      await panel();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("beads_list", expect.objectContaining({ id: "p" })));
      // The host’s brief is never asked for.
      expect(call).not.toHaveBeenCalledWith("agent_brief", expect.anything());
      await vi.waitFor(async () => expect(row(await panel(), "app").querySelector(".task-pill")?.getAttribute("data-bead-id")).toBe("yoke-7k2.4"));
      const app1 = row(await panel(), "app");
      expect(app1.querySelector(".now")!.textContent).toBe("Detect when speech starts and stops");
      expect([...(await panel()).querySelectorAll(".now")].map((n) => n.textContent)).not.toContainEqual(expect.stringContaining("t1"));
      // No task named: busy, without the ticket's id.
      expect(row(await panel(), "solo").querySelector(".now")!.textContent).toBe("Working");
    } finally {
      app.state.role = "host";
      call.mockImplementation(async () => null);
    }
  }, 20_000);

  it("renames any agent to a name kept in Yoke, with kitchen's name in the tooltip", async () => {
    call.mockImplementation(async (cmd: unknown) => (cmd === "set_agent_alias" ? { projects: { p: { app: "Builder" } } } : null));
    const el = await panel();
    expect(row(el, "app").querySelector("button.name")!.getAttribute("title")).toBe("Rename");
    click(row(el, "app").querySelector("button.name"));
    const form = (await panel()).querySelector<HTMLFormElement>("form.agent-rename")!;
    form.querySelector("input")!.value = "Builder";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("set_agent_alias", { id: "p", cook: "app", alias: "Builder" }));
    const after = await panel();
    expect(row(after, "Builder").querySelector("button.name")!.getAttribute("title")).toBe("Rename (Agent name: app)");
    expect(row(after, "Concierge").querySelector("button.name")!.getAttribute("title")).toBe("Rename (Agent name: sous)");
    app.state.role = "guest";
    expect(row(await panel(), "Builder").querySelector("span.name")!.getAttribute("title")).toBe("Agent name: app");
    app.state.role = "host";
    (await import("../agents")).agents.aliases = {};
    call.mockImplementation(async () => null);
  });

  it("keeps the name as it is on hover: the row's actions are in its ⋯ menu, and clicking the name renames", async () => {
    const el = await panel();
    for (const name of ["Concierge", "app", "rev"]) expect(row(el, name).querySelector("button.name svg.pencil")).toBeTruthy();
    const css = (await import("node:fs")).readFileSync("src/agents.css", "utf8");
    expect(css).toMatch(/\.agent button\.name \.pencil \{[^}]*opacity: 0/);
    // The pencil shows over the name itself, never for hovering elsewhere on the row.
    expect(css).toContain(".agent button.name:is(:hover, :focus-visible) .pencil { opacity: 1; }");
    expect(css).not.toContain(".agent:hover button.name");
    // Nothing appears over the name on hover: no hover layer, no Rename in its place.
    expect(el.querySelector(".hover-acts")).toBeNull();
    expect(css).not.toContain("hover-acts");
    expect(row(el, "Concierge").querySelector(".more-btn")).toBeNull();
    expect((await menuOf("rev")).map((b) => b.textContent)).toEqual(["Open live view", "Keep paused on its limit", "Instructions", "Reset instructions", "Autonomy", "Retire"]);
    click(row(await panel(), "rev").querySelector("button.name"));
    expect((await panel()).querySelector<HTMLInputElement>("form.agent-rename input")!.value).toBe("rev");
  });

  it("starts an agent's ⋯ menu with Open live view and its icon, which never closes a view already open", async () => {
    const { liveCook, closeLive } = await import("./liveView");
    // Held with a note on why, which comes after it.
    const st = app.state.status.get("p") as unknown as { agents: { name: string; blocked?: unknown }[] };
    st.agents.find((a) => a.name === "ops")!.blocked = { reason: "Claude blocked, needs approval: Bash" };
    await menuOf("ops");
    const menu = row(await panel(), "ops").querySelector(".agent-menu")!;
    expect(menu.querySelector(".held-details")).not.toBeNull();
    expect([menu.firstElementChild!.textContent, menu.firstElementChild!.querySelector("svg.icon") !== null]).toEqual(["Open live view", true]);
    try {
      for (const _ of ["closed", "already open"]) {
        await pick("ops", "Open live view");
        expect(liveCook()).toEqual({ project: "p", cook: "ops" });
      }
      expect((await panel()).querySelector(".agent-menu")).toBeNull();
    } finally {
      closeLive();
    }
  });

  it("renames the Concierge from its row, as the project's Concierge", async () => {
    app.state.projects = [p];
    call.mockImplementation(async (cmd: unknown) => (cmd === "set_chief" ? { ...p, chief: "AD" } : null));
    const el = await panel();
    click(row(el, "Concierge").querySelector("button.name"));
    const form = (await panel()).querySelector<HTMLFormElement>("form.agent-rename")!;
    form.querySelector("input")!.value = "AD";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("set_chief", { id: "p", chief: "AD" }));
    await vi.waitFor(() => expect((app.state.projects[0] as { chief?: string }).chief).toBe("AD"));
    expect(row((await import("./agentsPanel")).agentsPanel(app.state.projects[0] as never), "AD")).toBeTruthy();
    call.mockImplementation(async () => null);
  });

  it("offers Retire on every agent but the Concierge, and retires an idle one at once", async () => {
    let el = await panel();
    expect(row(el, "Concierge").querySelector(".more-btn")).toBeNull();
    expect(el.querySelectorAll(".agent .trash")).toHaveLength(0);
    expect((await menuOf("app")).map((b) => b.textContent)).toContain("Retire");
    await pick("rev", "Retire");
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("agent_retire", { id: "p", cook: "rev", warned: false }));
    el = await panel();
    expect(row(el, "rev").querySelector(".ask-del")).toBeNull();
  });

  describe("an agent held for a turn that was never seen to end", () => {
    const held = { id: "startup", kind: "startup", reason: "Claude has a turn that was released or interrupted, and kitchen hasn't seen it end, so it doesn't restart by itself." };
    const labels = async (name: string) => (await menuOf(name)).map((b) => b.querySelector(".menu-label")?.textContent ?? b.textContent);
    const hold = (name: string) => {
      const a = app.state.status.get("p").agents.find((x: { name: string }) => x.name === name);
      Object.assign(a, { state: "blocked", blocked: held });
    };
    beforeEach(() => vi.mocked(app.showNotice).mockClear());
    afterEach(() => {
      app.state.role = "host";
      call.mockImplementation(async () => null);
    });

    it("has Restart in its menu, which restarts it alone and says how that failed", async () => {
      expect(await labels("rev")).not.toContain("Restart");
      hold("rev");
      expect(await labels("app")).not.toContain("Restart");
      let answer!: (end: unknown) => void;
      call.mockImplementation((cmd: unknown) => (cmd === "agent_restart" ? new Promise((r) => (answer = r)) : Promise.resolve(null)));
      const press = async () => click((await menuOf("rev")).find((b) => b.querySelector(".menu-label")?.textContent === "Restart")!);
      await press();
      expect(call.mock.calls.filter((c) => c[0] === "agent_restart")).toEqual([["agent_restart", { id: "p", cook: "rev" }]]);
      // Under way, it can't be asked for again.
      expect(await labels("rev")).not.toContain("Restart");
      expect(row(await panel(), "rev").querySelector(".agent-menu")!.textContent).toContain("Restarting…");
      let read!: () => void;
      app.refreshProject.mockImplementationOnce(() => new Promise<void>((r) => (read = r)));
      answer({ state: "down" });
      await vi.waitFor(() => expect(read).toBeTruthy());
      // Nor until its status is read again: the last one still says it is held.
      expect(await labels("rev")).not.toContain("Restart");
      read();
      await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalledWith("rev stopped, but it hasn't started again. Its conversation is kept."));
      expect(await labels("rev")).toContain("Restart");
      call.mockImplementation(async (cmd: unknown) => { if (cmd === "agent_restart") throw { kind: "refused", message: "It has started working again." }; return null; });
      await press();
      await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalledWith("Couldn't restart rev: It has started working again."));
    });

    it("gives a held Concierge a menu with Restart too, and a guest neither", async () => {
      hold("sous");
      expect(await labels("Concierge")).toEqual(["Open live view", "Restart"]);
      app.state.role = "guest";
      expect(row(await panel(), "Concierge").querySelector(".more-btn")).toBeNull();
    });
  });

  it("warns before retiring a working agent what it loses", async () => {
    await pick("app", "Retire");
    const el = await panel();
    // The question takes a line of its own, and the menu is closed.
    expect(el.querySelector(".agent-menu")).toBeNull();
    // While it's asked, the menu offers no second Retire.
    expect((await menuOf("app")).map((b) => b.textContent)).not.toContain("Retire");
    click(row(await panel(), "app").querySelector(".more-btn"));
    expect(row(el, "app").querySelector(".ask-del span")!.textContent).toBe(
      "Retire app before it's done? Its ticket in progress, “t1”, stops unfinished; 2 queued tickets won't run; and its working context ends.",
    );
    click([...row(el, "app").querySelectorAll("button")].find((b) => b.textContent === "Retire")!);
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("agent_retire", { id: "p", cook: "app", warned: true }));
  });

  describe("an idle agent Kitchen won't retire while a turn it was released from still runs", () => {
    let released: string[], runs: Record<string, string>, refusal: { kind: string; message: string }, refusesAnyway: boolean;
    /** Each retire sent: the run the person said yes to, or null for a plain one. */
    const asks = () => call.mock.calls.filter((c) => c[0] === "agent_retire").map((c) => (c[1] as { run?: string }).run ?? null);
    const question = async () => row(await panel(), "rev")?.querySelector<HTMLElement>(".ask-del") ?? null;
    const press = async (label: string) => click([...(await question())!.querySelectorAll("button")].find((b) => b.textContent === label)!);
    const retire = async () => {
      await pick("rev", "Retire");
      await vi.advanceTimersByTimeAsync(0);
    };
    beforeEach(() => {
      vi.useFakeTimers();
      vi.mocked(app.showNotice).mockClear();
      [released, runs, refusal, refusesAnyway] = [["rev"], { rev: "run-1", app: "run-a" }, { kind: "invalid", message: "rev just got work." }, false];
      call.mockImplementation(async (cmd: unknown, args: unknown) => {
        const { run, warned } = args as { run?: string; warned: boolean };
        if (cmd === "agent_retire" && !warned && (!run || refusesAnyway)) throw refusal;
        return cmd === "agent_brief" ? { tickets: {}, last_reports: {}, released, runs } : null;
      });
    });
    afterEach(() => {
      vi.useRealTimers();
      app.state.role = "host";
      call.mockImplementation(async () => null);
    });

    it("asks whether to retire it anyway: yes retires it, no leaves it", async () => {
      await retire();
      expect((await question())!.querySelector("span")!.textContent).toBe("Retire rev anyway? A turn it was released from is still running, so work it is doing may be cut off.");
      expect(app.showNotice).not.toHaveBeenCalled();
      await press("Cancel");
      expect([await question(), asks()]).toEqual([null, [null]]);
      await retire();
      await press("Retire anyway");
      await vi.advanceTimersByTimeAsync(0);
      expect([await question(), asks()]).toEqual([null, [null, null, "run-1"]]);
      expect(app.showNotice).not.toHaveBeenCalled();
    });

    it("warns of work it got since on a yes, and otherwise says why it wasn't retired", async () => {
      refusesAnyway = true;
      await retire();
      refusal = { kind: "invalid", message: "rev has work now." };
      const rev = app.state.status.get("p").agents[2];
      app.refreshProject.mockImplementationOnce(async () => void Object.assign(rev, { state: "busy", active: "t7" }));
      await press("Retire anyway");
      await vi.advanceTimersByTimeAsync(0);
      expect((await question())!.querySelector("span")!.textContent).toBe("Retire rev before it's done? Its ticket in progress, “t7”, stops unfinished and its working context ends.");
      expect(app.showNotice).not.toHaveBeenCalled();
      await press("Cancel");
      Object.assign(rev, { state: "idle", active: null });
      for (const kind of ["unreachable", "invalid", "changed"]) {
        refusal = { kind: "invalid", message: "rev just got work." };
        await retire();
        refusal = { kind, message: `zqxv ${kind}` };
        await press("Retire anyway");
        await vi.advanceTimersByTimeAsync(0);
        expect(await question()).toBeNull();
        expect(app.showNotice).toHaveBeenLastCalledWith(`Couldn't retire rev: zqxv ${kind}`);
      }
    });

    it("takes the question away when another agent has its name, though that one has such a turn too", async () => {
      await retire();
      runs = { rev: "run-2" };
      await vi.advanceTimersByTimeAsync(10_000);
      expect([await question(), asks()]).toEqual([null, [null]]);
    });

    it("sends one request however often it is pressed, until the agents are read again", async () => {
      await panel();
      let read!: () => void;
      app.refreshProject.mockImplementationOnce(() => new Promise<void>((r) => (read = r)));
      await retire();
      await retire();
      expect(asks()).toEqual([null]);
      read();
      await vi.advanceTimersByTimeAsync(0);
      await press("Cancel");
      await vi.advanceTimersByTimeAsync(0);
      expect(await question()).toBeNull();
      await retire();
      app.refreshProject.mockImplementationOnce(() => new Promise<void>((r) => (read = r)));
      await press("Retire anyway");
      await retire();
      expect(asks()).toEqual([null, null, "run-1"]);
      read();
    });

    it("only says why for any other refusal", async () => {
      for (const [kind, runs] of [["unreachable", ["rev"]], ["timeout", ["rev"]], ["failed", ["rev"]], ["invalid", []], ["invalid", ["app"]]] as const) {
        [refusal, released] = [{ kind, message: `zqxv ${kind}` }, [...runs]];
        await retire();
        expect(await question()).toBeNull();
        expect(app.showNotice).toHaveBeenLastCalledWith(`Couldn't retire rev: zqxv ${kind}`);
      }
    });

    it("takes the question away once the turn ends, the agent has work or goes, and never shows a guest one", async () => {
      await retire();
      await vi.advanceTimersByTimeAsync(25_000);
      expect(await question()).not.toBeNull();
      app.state.role = "guest";
      expect(await question()).toBeNull();
      app.state.role = "host";
      const st = app.state.status.get("p"), rev = st.agents[2];
      rev.queued = 1;
      expect(await question()).toBeNull();
      rev.queued = 0;
      st.agents = st.agents.filter((a: unknown) => a !== rev);
      expect(await question()).toBeNull();
      st.agents.push(rev);
      released = [];
      await vi.advanceTimersByTimeAsync(10_000);
      expect([await question(), asks()]).toEqual([null, [null]]);
    });
  });

  it("reads the same drawn again, even when the clock moves on during a draw", async () => {
    const { chat } = await import("../chat");
    const { autoRetire } = await import("../agents");
    const { readsSame } = await import("../arrivalRedraw");
    const start = Date.now();
    chat.threads.set("p", [{ type: "sent", id: "m1", at: start - 60_000, text: "m1", to: "p", label: "Concierge" }]);
    autoRetire.projects = new Set(["p"]);
    autoRetire.idleSince.set("p:rev", { since: start - 60_000, seen: start });
    let step = 0, at = start;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (at += step));
    try {
      await menuOf("rev"); // the countdown is in its open ⋯ menu
      const was = await panel();
      expect(was.querySelector(".agent-menu [data-retires-at]")).not.toBeNull();
      expect(was.querySelector(".oldest-wait [data-since]")).not.toBeNull();
      step = 1;
      expect(readsSame(was, await panel())).toBe(true);
    } finally {
      clock.mockRestore();
      chat.threads.delete("p");
      autoRetire.idleSince.delete("p:rev");
    }
  });

  it("shows no retire countdown on the improver of a project that keeps improving", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    const { autoRetire } = await import("../agents");
    const list = (app.state.status.get("p") as { agents: unknown[] }).agents;
    list.push({ name: "improver", role: "eng", state: "idle", active: null });
    const since = { since: Date.now() - (autoRetire.delayMs - 5.5 * 60_000), seen: Date.now() };
    autoRetire.projects = new Set(["p"]);
    autoRetire.idleSince.set("p:improver", { ...since });
    // With its ⋯ menu open, the only place the countdown shows.
    await menuOf("improver");
    autoRetire.idleSince.set("p:improver", { ...since });
    expect(row(agentsPanel(p as never), "improver").querySelector(".agent-menu [data-retires-at]")!.textContent).toBe("5 min until retired");
    autoRetire.idleSince.set("p:improver", { ...since });
    const improving = agentsPanel({ ...p, improving: true } as never);
    expect(row(improving, "improver").querySelector(".agent-menu")).not.toBeNull();
    expect(row(improving, "improver").querySelector("[data-retires-at]")).toBeNull();
  });

  it("shows the time left in the ⋯ menu only, never on hover; Keep pins the agent", async () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    const { autoRetire } = await import("../agents");
    autoRetire.delayMs = 2 * 3600_000;
    autoRetire.projects = new Set(["p"]);
    // Last read by the sweep long ago: rendering the cached status is no reading, and counts nothing down.
    autoRetire.idleSince.set("p:rev", { since: Date.now() - (autoRetire.delayMs - 5.5 * 60_000), seen: Date.now() - 3 * 3600_000 });
    let el = await panel();
    expect(row(el, "rev").querySelector("[data-retires-at]")).toBeNull();
    expect(autoRetire.idleSince.get("p:rev")!.seen).toBeLessThan(Date.now() - 3600_000);
    autoRetire.idleSince.get("p:rev")!.seen = Date.now();
    el = await panel();
    // Hovering the row shows no countdown: no line under it, no ring or number over its mark.
    expect(row(el, "rev").querySelector(".retire-line, .ring, .mark .count")).toBeNull();
    expect([...row(el, "rev").querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Retire now");
    await menuOf("rev");
    el = await panel();
    expect(row(el, "rev").querySelector(".agent-menu .menu-note")!.textContent).toBe("5 min until retired");
    expect(row(el, "rev").querySelectorAll("[data-retires-at]")).toHaveLength(1);
    const css = (await import("node:fs")).readFileSync("src/agents.css", "utf8");
    expect(css).not.toMatch(/padding-bottom/);
    expect(css).toMatch(/\.agent \.who \{ grid-row: 1; grid-column: 1 \/ 3;/);
    // Kept current each second between renders; seconds in the last minute.
    const { tickClocks } = await import("./threadTestHelpers");
    const time = row(el, "rev").querySelector<HTMLElement>(".agent-menu [data-retires-at]")!;
    document.body.append(el);
    time.dataset.retiresAt = String(Date.now() + 35_200);
    tickClocks();
    expect(time.textContent).toBe("36 sec until retired");
    el.remove();
    // A held request's "held … ago" keeps counting the same way, in Share and the Inbox.
    const since = document.createElement("span");
    since.dataset.heldAt = String(Date.now() - 7 * 60_000);
    since.textContent = "held just now";
    document.body.append(since);
    tickClocks();
    expect(since.textContent).toBe("held 7 min ago");
    since.remove();
    expect(row(el, "Concierge").querySelector("[data-retires-at], .more-btn")).toBeNull();
    // A row showing work shows no countdown, whatever the clock says.
    autoRetire.idleSince.set("p:app", { since: Date.now() - 60_000, seen: Date.now() });
    el = await panel();
    expect(row(el, "app").querySelector("[data-retires-at]")).toBeNull();
    await pick("rev", "Keep");
    el = await panel();
    expect(row(el, "rev").querySelector("[data-retires-at], .now")).toBeNull();
    expect((await menuOf("rev")).map((b) => b.textContent)).toEqual(["Open live view", "Auto-retire", "Keep paused on its limit", "Instructions", "Reset instructions", "Autonomy", "Retire"]);
    expect(JSON.parse(saved.get("yoke.kept")!)).toEqual(["p:rev"]);
    vi.unstubAllGlobals();
  });

  it("offers Keep on an idle agent that automatic staffing added, with no countdown, and Auto-retire once kept", async () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    const { autoRetire } = await import("../agents");
    autoRetire.kept.clear();
    autoRetire.staffed = new Set(["p:rev", "p:app"]);
    autoRetire.idleSince.set("p:rev", { since: Date.now() - 60_000, seen: Date.now() });
    try {
      let el = await panel();
      expect(row(el, "rev").querySelector(".ring, .retire-line, .menu-note")).toBeNull();
      expect((await menuOf("rev")).map((b) => b.textContent)).toEqual(["Open live view", "Keep", "Keep paused on its limit", "Instructions", "Reset instructions", "Autonomy", "Retire"]);
      // A staffed agent at work has nothing to keep it from yet.
      expect((await menuOf("app")).map((b) => b.textContent)).not.toContain("Keep");
      await pick("rev", "Keep");
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("autoscale_kept", { kept: ["p:rev"] }));
      el = await panel();
      expect((await menuOf("rev")).map((b) => b.textContent)).toEqual(["Open live view", "Auto-retire", "Keep paused on its limit", "Instructions", "Reset instructions", "Autonomy", "Retire"]);
      await pick("rev", "Auto-retire");
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("autoscale_kept", { kept: [] }));
      expect((await menuOf("rev")).map((b) => b.textContent)).toContain("Keep");
    } finally {
      autoRetire.staffed = undefined;
      autoRetire.kept.clear();
      vi.unstubAllGlobals();
    }
  });

  it("keeps an open question to its own project when another has a cook of the same name", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    app.state.status.set("q", app.state.status.get("p"));
    click(row(agentsPanel(p as never), "app").querySelector(".more-btn"));
    click([...row(agentsPanel(p as never), "app").querySelectorAll<HTMLElement>("[role=menuitem]")].find((b) => b.textContent === "Retire")!);
    expect(row(agentsPanel({ ...p, id: "q" } as never), "app").querySelector(".ask-del")).toBeNull();
    expect(row(agentsPanel(p as never), "app").querySelector(".ask-del")).not.toBeNull();
  });

  it("has no Front desk setting: the project lead takes the person's chat, as the Concierge", async () => {
    const { agents } = await import("../agents");
    agents.frontDesks = {};
    const el = await panel();
    expect(el.querySelector("select[aria-label='Front desk']")).toBeNull();
    expect(el.textContent).not.toMatch(/Front desk|Project lead/);
    expect(row(el, "Concierge").querySelector(".role")!.textContent).toBe("concierge");
    expect(el.querySelector(".front-desk-saved")).toBeNull();
  });

  it("says where a Front desk an earlier version saved sends the chat, and sends it back to the Concierge", async () => {
    const { agents } = await import("../agents");
    agents.frontDesks = { p: "app" };
    const note = (await panel()).querySelector<HTMLElement>(".front-desk-saved")!;
    expect(note.textContent).toBe("Some messages that name no agent still go to app first. Send them to the Concierge");
    call.mockClear();
    click(note.querySelector(".front-desk-clear"));
    await vi.waitFor(() => expect(agents.frontDesks).toEqual({}));
    expect(call).toHaveBeenCalledWith("set_front_desk", { id: "p", cook: null });
    expect((await panel()).querySelector(".front-desk-saved")).toBeNull();
    // A desk that left the swarm takes no chat (the lead gets it), so nothing is said.
    agents.frontDesks = { p: "gone" };
    expect((await panel()).querySelector(".front-desk-saved")).toBeNull();
  });
});

describe("remote agents", () => {
  const ph = { id: "ph", name: "Pool House iMac", folder: "/Users/drodio/Plow/agents/arcanist-pool-house-imac", kitchen: { host: "imac", name: "arcanist-pool-house-imac" }, chief: "AP" };
  const repo = { id: "site", name: "Site", folder: "/Users/me/code/site", kitchen: { host: "imac", name: "site" } };
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    app.state.role = "host";
    app.state.projects = [p, ph, repo];
    app.state.status = new Map([
      ["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }] }],
      ["ph", { kitchen_id: "k2", agents: [{ name: "sous", role: "sous", state: "busy", active: null, backend: "claude" }] }],
    ]) as never;
  });

  it("shows an unreachable remote with a disconnected mark, confirmed last seen, and one manual action", async () => {
    const { rememberRemote } = await import("../remoteStatus");
    const at = Date.now() - 30 * 60_000;
    rememberRemote(ph as never, at);
    app.state.status.set("ph", { kind: "unreachable", message: "ssh: No route to host" });
    const { agentsPanel } = await import("./agentsPanel");
    const row = agentsPanel(p as never).querySelector(".remote-mac")!;
    expect(row.classList.contains("idle")).toBe(false);
    expect(row.querySelector(".kind svg")).not.toBeNull();
    expect(row.querySelector(".remote-problem")?.textContent).toContain("Mac unreachable");
    expect(row.querySelector("time")?.getAttribute("datetime")).toBe(new Date(at).toISOString());
    expect(row.querySelectorAll(".remote-action")).toHaveLength(1);
    expect(row.textContent).toContain("Check that Pool House iMac is awake and online.");
    expect(agentsPanel(ph as never).querySelector(".remote-problem")?.textContent).toContain("Mac unreachable");
  });

  it("says a joined project's agents haven't come yet, not that its Mac has a problem", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    app.state.role = "guest";
    app.state.status.set("ph", { kind: "not_ready", message: "This project hasn't sent its list of agents to this browser yet." });
    const panel = agentsPanel(ph as never);
    expect(panel.querySelector(".remote-problem")).toBeNull();
    expect(panel.querySelector(".note")?.textContent).toBe("This project hasn't sent its list of agents to this browser yet.");
    expect(panel.textContent).not.toMatch(/unavailable|Not seen yet|Check Yoke/);
  });

  it("names the chat to write in when another Mac's agents' thread is paused", async () => {
    const { chat } = await import("../chat");
    (await import("../stopSignal")).observeStop(false);
    chat.threads.set("ph", [{ type: "posted", id: "y1", at: 1, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: "<!-- yoke:needs-answer -->\n**Agents paused, waiting for you.**" }]);
    const { agentsPanel } = await import("./agentsPanel");
    const ap = agentsPanel(p as never).querySelector('.remote-cook[data-cook="sous"]')!;
    expect(ap.classList.contains("mark-green")).toBe(true);
    expect(ap.querySelector(".thread-paused")?.textContent).toBe("Agents' thread paused. To resume it, write in the message box at the bottom of Pool House iMac's Chat.");
  });

  it("shows a down swarm and clears the problem when a fresh healthy response arrives", async () => {
    app.state.status.set("ph", { kind: "failed", message: "kitchen daemon is not running" });
    const { agentsPanel } = await import("./agentsPanel");
    const row = agentsPanel(p as never).querySelector(".remote-mac")!;
    expect(row.textContent).toContain("Swarm unavailable");
    expect(row.textContent).toContain("Check the swarm on Pool House iMac.");
    expect(row.querySelectorAll(".remote-action")).toHaveLength(1);
    app.state.status.set("ph", { kitchen_id: "k2", agents: [{ name: "sous", role: "sous", state: "busy", active: null }] });
    expect(agentsPanel(p as never).querySelector(".remote-mac .remote-problem")).toBeNull();
  });

  it("keeps a reachable empty swarm separate from a disconnected Mac and preserves the normal list", async () => {
    app.state.status.set("ph", { kitchen_id: "k2", agents: [] });
    const { agentsPanel } = await import("./agentsPanel");
    const row = agentsPanel(p as never).querySelector(".remote-mac")!;
    expect(row.classList.contains("disconnected")).toBe(false);
    expect(row.textContent).toContain("No agents in swarm");
    const own = agentsPanel(ph as never);
    expect(own.querySelector(".remote-problem.connected")).not.toBeNull();
    expect(own.querySelector("ul.agents")).not.toBeNull();
    app.state.status.set("ph", { kitchen_id: "k2", agents: [{ name: "eng", role: "eng", state: "busy", active: "t" }] });
    const noChief = agentsPanel(p as never).querySelector(".remote-mac")!;
    expect(noChief.classList.contains("checking")).toBe(false);
    expect(noChief.textContent).toContain("No Concierge in swarm");
    // No lead, so no live screen: its name is plain, and its chat is still in the menu.
    expect([noChief.querySelector("button.name"), noChief.querySelector(".who .name")?.textContent]).toEqual([null, "Pool House iMac"]);
    click(noChief.querySelector(".more-btn"));
    const chatItem = agentsPanel(p as never).querySelector(".remote-mac [role=menuitem]")!;
    expect([chatItem.getAttribute("aria-label"), chatItem.getAttribute("aria-description")]).toEqual(["Open its chat", "Open the chat with Pool House iMac"]);
    expect(noChief.querySelector(".kind")?.getAttribute("title")).not.toContain("checking connection");
  });

  it("says another Mac's agents are starting again, with no alarm and no word of a missing Concierge", async () => {
    app.state.status.set("ph", { kind: "restarting", message: "This project's agents are starting again." });
    const { agentsPanel } = await import("./agentsPanel");
    const panel = agentsPanel(p as never);
    const note = panel.querySelector(".remote-cooks .restart-note")!;
    expect([note.textContent, note.getAttribute("role")]).toEqual(["Agents on imac are starting again.", "status"]);
    const row = panel.querySelector(".remote-mac")!;
    expect([row.classList.contains("problem"), row.classList.contains("mark-gray")]).toEqual([false, true]);
    expect(row.querySelector(".kind")!.getAttribute("title")).toBe("imac, its agents are starting again");
    expect(panel.textContent).not.toMatch(/No Concierge in swarm|Couldn't read agents/);
  });

  it("says another Mac's agents couldn't start again, with a mark, the details and nothing that starts them", async () => {
    app.state.status.set("ph", { kind: "restart_failed", message: "command failed: kitchen open on imac: Claude is not logged in" });
    const { agentsPanel } = await import("./agentsPanel");
    const panel = agentsPanel(p as never);
    const note = panel.querySelector(".remote-cooks .restart-failed")!;
    expect(note.querySelector("p")!.textContent).toBe("Yoke couldn't start the agents on imac again.");
    expect(note.querySelector(".restart-details p")!.textContent).toBe("command failed: kitchen open on imac: Claude is not logged in");
    const row = panel.querySelector(".remote-mac")!;
    expect([row.classList.contains("problem"), row.classList.contains("mark-amber")]).toEqual([true, true]);
    expect(row.querySelector(".kind")!.getAttribute("title")).toBe("imac, its agents couldn't start again");
    expect(panel.textContent).not.toMatch(/No Concierge in swarm|Couldn't read agents/);
    // On that Mac's own page the words are about its project, as for any other.
    expect(agentsPanel(ph as never).querySelector(".restart-failed p")!.textContent).toBe("Yoke couldn't start this project's agents again.");
    expect([...note.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Try again");
  });

  it.each([
    { whose: "a project's own", id: "p", at: "", says: "This project's agents aren't running." },
    { whose: "another Mac's", id: "ph", at: ".remote-cooks ", says: "Agents on imac aren't running." },
  ])("says $whose agents aren't running in plain words, with Kitchen's own under Details and nothing that starts them", async ({ id, at, says }) => {
    const { observeStop } = await import("../stopSignal");
    const { agentsPanel } = await import("./agentsPanel");
    app.state.status.set(id, { kind: "not_running", message: "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume" });
    observeStop(false);
    // That Mac's Kitchen has no safe start; nothing is claimed until it has said so.
    await vi.waitFor(() => expect(agentsPanel(p as never).querySelector(`${at}.restart-unsafe`)).not.toBeNull());
    for (const stopped of [false, true, false]) {
      observeStop(stopped);
      const panel = agentsPanel(p as never);
      const note = panel.querySelector<HTMLElement>(`${at}.restart-off`)!;
      const details = note.querySelector<HTMLDetailsElement>("details")!;
      expect([details.open, details.querySelector("p")!.textContent]).toEqual([false, "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume"]);
      details.remove();
      // Stopped, Resume is what brings them back.
      expect(note.textContent).toBe(stopped ? says : `${says}Their Mac can't restart them safely from here yet. File a ticket for help bringing them back.File a ticketTroubleshoot in Claude Code`);
      expect(panel.textContent).not.toMatch(/ERR_KITCHEN|No Concierge in swarm|Couldn't read agents/);
      expect([...panel.querySelectorAll("button")].map((b) => b.textContent).filter((t) => /^(Start|Try again)/.test(t!))).toEqual([]);
    }
  });

  it.each([
    { id: "p", kind: "not_running", at: ".restart-off", says: "My project's agents aren't running," },
    { id: "p", kind: "restart_failed", at: ".restart-failed", says: "Yoke couldn't start my project's agents again," },
    { id: "ph", kind: "restart_failed", at: ".remote-cooks .restart-failed", says: "Yoke couldn't start my project's agents on this Mac again," },
  ])("Troubleshoot in Claude Code says what is wrong: $id $kind", async ({ id, kind, at, says }) => {
    const { observeStop } = await import("../stopSignal");
    const { agentsPanel } = await import("./agentsPanel");
    observeStop(false);
    app.state.status.set(id, { kind, message: "down" });
    const open = [...agentsPanel(p as never).querySelectorAll<HTMLButtonElement>(`${at} button`)].find((b) => b.textContent === "Troubleshoot in Claude Code")!;
    // By command: the panel's own reads call too, whenever they get to it.
    const was = app.call.getMockImplementation()!;
    app.call.mockImplementation((async (cmd: string, ...rest: never[]) => (cmd === "report_preview" ? { diagnostics: "Yoke 0.1.3" } : (was as (...a: unknown[]) => unknown)(cmd, ...rest))) as never);
    try {
      open.click();
      const dialog = document.querySelector<HTMLElement>(".troubleshoot")!;
      await vi.waitFor(() => expect(dialog.querySelector("pre")!.textContent).toContain(says));
      dialog.querySelector<HTMLButtonElement>(".dialog-x")!.click();
    } finally {
      app.call.mockImplementation(was);
    }
  });

  it("offers no restart for a closed kitchen, which has no agents to bring back", async () => {
    const { observeStop } = await import("../stopSignal");
    const { agentsPanel } = await import("./agentsPanel");
    observeStop(false);
    app.state.status.set("p", { kind: "kitchen_closed", message: "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open" });
    const note = agentsPanel(p as never).querySelector(".restart-off")!;
    expect([...note.children].map((x) => x.tagName)).toEqual(["P", "DETAILS"]);
    expect(note.querySelectorAll("button")).toHaveLength(0);
  });

  it("keeps any other Kitchen error under Details, for this Mac's agents and another's", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    const raw = "command failed: kitchen status on imac: ERR_KITCHEN supervisor unavailable: os error 35";
    const { kitchenWorded } = await import("../kitchenWords");
    for (const id of ["p", "ph"]) app.state.status.set(id, kitchenWorded({ kind: "failed", message: raw }));
    for (const q of [p, ph]) {
      const panel = agentsPanel(q as never);
      const details = [...panel.querySelectorAll("details.restart-details")];
      expect(details.some((d) => d.textContent!.includes("ERR_KITCHEN"))).toBe(true);
      details.forEach((d) => d.remove());
      expect(panel.textContent).not.toContain("ERR_KITCHEN");
      expect(panel.textContent).toContain(q === p ? "Yoke couldn't read this project's agents." : "Swarm unavailable");
    }
  });

  it("says a Concierge that exited while its agents still run isn't running, only while nothing is stopped", async () => {
    const { observeStop } = await import("../stopSignal");
    const { agentsPanel } = await import("./agentsPanel");
    const marked = (state: string) => {
      app.state.status.set("p", { agents: [{ name: "sous", role: "sous", state, active: null }, { name: "fern", role: "eng", state: "exited", active: null }] });
      return agentsPanel(p as never).querySelectorAll(".agent .not-running").length;
    };
    observeStop(false);
    expect(["exited", "idle", "busy", "starting", "stopped"].map(marked)).toEqual([1, 0, 0, 0, 0]);
    observeStop(true);
    expect(marked("exited")).toBe(0);
    observeStop(false);
    // Folded away, the panel's button is marked as for anything else that waits for the person.
    const { agentsPanelOpener } = await import("./agentsPanel");
    app.state.status.delete("ph");
    marked("exited");
    const folded = agentsPanelOpener(p as never);
    expect(folded.querySelector(".agents-unread-mark")).not.toBeNull();
    expect(folded.getAttribute("aria-label")).toMatch(/; Concierge isn't running$/);
    marked("idle");
    app.state.status.set("ph", { agents: [{ name: "sous", role: "sous", state: "exited", active: null }] });
    const other = agentsPanelOpener(p as never);
    expect([other.querySelector(".agents-unread-mark") !== null, other.getAttribute("aria-label")!.split("; ").at(-1)]).toEqual([true, "AP on imac isn't running"]);
    app.state.status.delete("ph");
    marked("idle");
    expect(agentsPanelOpener(p as never).querySelector(".agents-unread-mark")).toBeNull();
  });

  it.each(["p", "ph"])("offers the work that %s's running agents wait for", async (id) => {
    (await import("../stopSignal")).observeStop(false);
    const { agentsPanel } = await import("./agentsPanel");
    app.state.status.set(id, { agents: [{ name: "sous", role: "sous", state: "idle", active: null }], awaiting_release: true });
    const offered = agentsPanel(p as never).querySelectorAll(".restart-held button");
    expect([...offered].map((b) => b.textContent)).toEqual(["Hand it out"]);
  });

  describe.each([
    { whose: "a project's own", id: "p", says: "Yoke couldn't start this project's agents again." },
    { whose: "another Mac's", id: "ph", says: "Yoke couldn't start the agents on imac again." },
  ])("a failed restart of $whose agents, redrawn", ({ id, says }) => {
    const failed = (message = "exit 1") => app.state.status.set(id, { kind: "restart_failed", message });
    /** Draws the panel in the page, as the window does on every poll: a new one in place of the last. */
    const draw = async () => {
      const { agentsPanel } = await import("./agentsPanel");
      const { announceRestarts } = await import("./kitchenRestart");
      const { keepingFocus } = await import("../dom");
      const root = document.querySelector("#root")!;
      keepingFocus(() => root.replaceChildren(agentsPanel(p as never)));
      announceRestarts(root);
    };
    const details = () => document.querySelector<HTMLDetailsElement>("#root .restart-details")!;
    const region = () => document.querySelector(".restart-live")!;
    /** What a screen reader hears: each text put in the region, and each alert drawn anew. */
    const heard = () => {
      const said: string[] = [];
      const hear = (records: MutationRecord[]) => {
        for (const m of records) for (const n of m.addedNodes) {
          if (m.target === region()) said.push(n.textContent!);
          else if (n instanceof HTMLElement) said.push(...[...n.querySelectorAll("[role=alert] > p")].map((x) => x.textContent!));
        }
      };
      const seen = new MutationObserver(hear);
      seen.observe(document.body, { childList: true, subtree: true });
      return () => { hear(seen.takeRecords()); return said; };
    };
    beforeEach(async () => {
      document.body.innerHTML = '<div id="root"></div>';
      app.refreshProject.mockClear();
      await draw();
    });

    it("is announced once while the panel is folded away, and not again when it is opened", async () => {
      const { foldedRestarts } = await import("./agentsPanel");
      const { announceRestarts } = await import("./kitchenRestart");
      const root = document.querySelector("#root")!;
      const folded = () => { root.replaceChildren(...foldedRestarts(p as never)); announceRestarts(root); };
      folded();
      const said = heard();
      failed();
      folded();
      folded();
      expect(said()).toEqual([says]);
      expect([...root.children].every((x) => x.hasAttribute("hidden")), "nothing of it shows").toBe(true);
      await draw();
      expect(said(), "the panel opened again").toEqual([says]);
    });

    it("is announced once, and again when it is new", async () => {
      const said = heard();
      failed();
      await draw();
      expect(said()).toEqual([says]);
      await draw();
      await draw();
      expect(said(), "the same failure drawn again").toEqual([says]);
      app.state.status.set(id, { kind: "restarting", message: "" });
      await draw();
      expect(region().textContent).toBe("");
      failed();
      await draw();
      expect(said(), "it failed again").toEqual([says, says]);
    });

    it("isn't announced again when the panel goes and comes back", async () => {
      failed();
      await draw();
      const said = heard();
      const { announceRestarts } = await import("./kitchenRestart");
      const root = document.querySelector("#root")!;
      root.replaceChildren();
      announceRestarts(root);
      await draw();
      expect(said()).toEqual([]);
      // Over while the panel was away, it is new the next time.
      root.replaceChildren();
      app.state.status.set(id, { kitchen_id: "k", agents: [] });
      announceRestarts(root);
      expect(region().textContent).toBe("");
      failed();
      await draw();
      expect(said()).toEqual([says]);
    });

    it("keeps Details as the person left it, with the keyboard on it", async () => {
      failed();
      await draw();
      expect(details().open).toBe(false);
      details().open = true;
      details().dispatchEvent(new Event("toggle"));
      details().querySelector("summary")!.tabIndex = 0;
      details().querySelector("summary")!.focus();
      await draw();
      expect(details().open).toBe(true);
      expect(document.activeElement).toBe(details().querySelector("summary"));
      details().open = false;
      details().dispatchEvent(new Event("toggle"));
      await draw();
      expect(details().open).toBe(false);
      details().open = true;
      details().dispatchEvent(new Event("toggle"));
      failed("exit 2");
      await draw();
      expect(details().open, "another failure starts closed").toBe(false);
    });
  });

  it("folded, another Mac's row keeps a failed restart in view and not one under way", async () => {
    const { macRows } = await import("./remoteAgents");
    const fold = { caret: () => document.createElement("button"), shut: () => true, keep: () => false, personShut: true };
    const rows = (kind: string) => {
      app.state.status.set("ph", { kind, message: "exit 1" });
      return macRows(p as never, () => document.createElement("li"), undefined, fold).map((x) => x.textContent).join("|");
    };
    expect(rows("restart_failed")).toContain("Yoke couldn't start the agents on imac again.");
    expect(rows("restarting")).toBe("");
  });

  it("lists another Mac's Plow agent as one of the person's Macs in the agents panel, not in Projects", async () => {
    const { setProjectMenu, sidebar } = await import("./sidebar");
    setProjectMenu(true);
    expect([...sidebar().querySelectorAll(".proj .name")].map((n) => n.textContent)).toEqual(["Yoke", "Site"]);
    const { agentsPanel } = await import("./agentsPanel");
    app.state.status.get("p")!.agents[0].owner = { name: "DROdio", this_mac: true };
    const panel = agentsPanel(p as never);
    // No Remote section: the Mac follows this Mac's agents under the person's own header.
    expect([...panel.querySelectorAll("h2")].map((x) => x.textContent)).not.toContain("Remote");
    const lines = [...panel.querySelectorAll<HTMLElement>(".owner-head, .mac-head, .agent")].map((li) =>
      li.classList.contains("owner-head") ? `# ${li.querySelector(".owner-name")!.textContent}` : li.classList.contains("mac-head") ? `@ ${li.querySelector(".name")!.textContent}` : `${li.classList.contains("agent-child") ? "  " : ""}${li.querySelector(".name")!.textContent}`);
    expect(lines).toEqual(["# DROdio", "@ This Mac", "Concierge", "@ Pool House iMac", "AP"]);
    const r = panel.querySelector(".remote-mac")!;
    expect([r.querySelector(".badge"), r.querySelector(".kind")!.getAttribute("title")]).toEqual([null, "imac, AP leads it"]);
    // Both leads are drawn alike: the kind's mark, coloured by the lead's own state.
    const ap = panel.querySelector('.remote-cook[data-cook="sous"]')!;
    const own = [...panel.querySelectorAll(".agent")].find((x) => x.querySelector(".name")?.textContent === "Concierge")!;
    expect([ap.classList.contains("mark-green"), ap.querySelector(".caret, .agent-pill") !== null, own.querySelector(".caret, .agent-pill") !== null]).toEqual([true, true, true]);
    // Its name shows AP's live screen over this project's chat, and the window stays in this project.
    Object.assign(app.state, { selected: "p", view: "chat", mode: { kind: "view" } });
    expect(r.querySelector("button.name")!.getAttribute("title")).toBe("Show AP's live screen");
    click(r.querySelector("button.name"));
    const lv = await import("./liveView");
    expect([lv.liveCook(), app.select.mock.calls.length, lv.liveOverlay()?.getAttribute("aria-label")]).toEqual([{ project: "ph", cook: "sous" }, 0, "Live view of AP"]);
    // Not over a project this Mac only joined, whose panel doesn't list the Mac.
    Object.assign(app.state, { joined: [{ room: "p" }] });
    expect([lv.liveOverlay(), lv.liveCook()]).toEqual([null, null]);
    Object.assign(app.state, { joined: [] });
    // Nor once the Mac is forgotten.
    lv.openLive(ph as never, "sous");
    app.state.projects = [p, repo];
    expect([lv.liveOverlay(), lv.liveCook()]).toEqual([null, null]);
    app.state.projects = [p, ph, repo];
    // Its chat is one menu item away: that does open it.
    click(r.querySelector(".more-btn"));
    const chat = [...agentsPanel(p as never).querySelectorAll<HTMLElement>(".remote-mac .agent-menu [role=menuitem]")].find((i) => i.getAttribute("aria-label") === "Open its chat");
    click(chat!);
    expect(app.select).toHaveBeenCalledWith("ph");
    // Its own panel doesn't list it again, nor does that of a project this Mac only joined.
    expect(agentsPanel(ph as never).querySelector(".remote-mac")).toBeNull();
    Object.assign(app.state, { joined: [{ room: "p" }] });
    expect(agentsPanel(p as never).querySelector(".remote-mac")).toBeNull();
    Object.assign(app.state, { joined: [] });
  });

  it("counts working and idle agents on each Mac's row, and all of them in the panel's header, as their rows are drawn", async () => {
    app.state.status.set("p", { kitchen_id: "k", agents: [
      { name: "sous", role: "sous", state: "busy", active: null, owner: { name: "DROdio", this_mac: true } },
      { name: "eng1", role: "eng", state: "idle", active: null, owner: { name: "DROdio", this_mac: true } },
      { name: "eng2", role: "eng", state: "idle", active: null, owner: { name: "DROdio", this_mac: true } },
    ] } as never);
    app.state.status.set("ph", { kitchen_id: "k2", agents: [
      { name: "sous", role: "sous", state: "busy", active: null },
      { name: "ph-1", role: "eng", state: "busy", active: null },
    ] } as never);
    const { agentsPanel } = await import("./agentsPanel");
    const counts = (el: Element | null) => [...(el?.querySelectorAll(".agent-counts > .agent-count") ?? [])].map((c) => `${c.className.replace("agent-count count-", "")} ${c.textContent}`);
    const panel = agentsPanel(p as never);
    const here = [...panel.querySelectorAll(".mac-head:not(.agent)")].find((x) => x.textContent?.startsWith("This Mac"))!;
    expect(counts(here)).toEqual(["green 1", "gray 2"]);
    expect(counts(panel.querySelector(".remote-mac"))).toEqual(["green 2", "gray 0"]);
    expect(counts(panel.querySelector(".panel-head"))).toEqual(["green 3", "gray 2"]);
    expect(panel.querySelector(".panel-head .agent-counts")!.getAttribute("aria-label")).toBe("3 working, 2 idle");
    // With one person listed, their row doesn't repeat the header's total.
    expect(panel.querySelector(".owner-head .agent-counts")).toBeNull();
    // The counts are the rows' own squares: as many as the rows drawn in each colour.
    const marked = (color: string) => panel.querySelectorAll(`li.agent.mark-${color}:not(.remote-mac)`).length;
    expect([marked("green"), marked("gray")]).toEqual([3, 2]);
    // A blocked agent shows red and is counted as needing the person, never as working.
    app.state.status.get("ph")!.agents[1].blocked = "Waiting for you";
    const again = agentsPanel(p as never);
    expect(counts(again.querySelector(".remote-mac"))).toEqual(["green 1", "gray 0", "red 1"]);
    expect(counts(again.querySelector(".panel-head"))).toEqual(["green 2", "gray 2", "red 1"]);
    // After a Stop every agent is gray, and the counts say stopped, not idle.
    for (const id of ["p", "ph"]) for (const a of app.state.status.get(id)!.agents) Object.assign(a, { state: "stopped", blocked: null });
    expect(agentsPanel(p as never).querySelector(".panel-head .agent-counts")!.getAttribute("aria-label")).toBe("0 working, 5 stopped");
  });

  it("folds a project on the server's agents panel away from its header too", async () => {
    const { joined } = app.state as { joined?: unknown };
    Object.assign(app.state, { joined: [{ room: "p", server: "https://yoke.is" }] });
    try {
      const { agentsPanel } = await import("./agentsPanel");
      const panel = agentsPanel(p as never);
      expect([panel.querySelector(".server-agents, .note") !== null, panel.querySelector(".panel-head button.agents-collapse")?.getAttribute("aria-label")]).toEqual([true, "Collapse the agents panel"]);
    } finally {
      Object.assign(app.state, { joined });
    }
  });

  it("opens a folded agents panel from a button that keeps its total, and says when a Mac's agents can't be read", async () => {
    app.state.status.set("p", { kitchen_id: "k", agents: [
      { name: "sous", role: "sous", state: "busy", active: null, owner: { name: "DROdio", this_mac: true } },
      { name: "eng1", role: "eng", state: "idle", active: null, owner: { name: "DROdio", this_mac: true }, blocked: "Waiting for you" },
    ] } as never);
    app.state.status.set("ph", { kitchen_id: "k2", agents: [{ name: "ph-1", role: "eng", state: "busy", active: null }] } as never);
    const { agentsPanel, agentsPanelOpener } = await import("./agentsPanel");
    const panes = await import("./panes");
    const counts = (el: Element | null) => [...(el?.querySelectorAll(".agent-counts > .agent-count") ?? [])].map((c) => `${c.className.replace("agent-count count-", "")} ${c.textContent}`);
    // The header's total and the button's are one count: this Mac's two and the other Mac's one.
    expect(counts(agentsPanel(p as never).querySelector(".panel-head"))).toEqual(["green 2", "gray 0", "red 1"]);
    panes.setAgentsPanelCollapsed(true);
    const button = agentsPanelOpener(p as never);
    expect([button.getAttribute("aria-label"), counts(button), button.querySelector(".agents-unread-mark")]).toEqual(["Open the agents panel: 2 working, 0 idle, 1 needs you", ["green 2", "gray 0", "red 1"], null]);
    // A Mac whose agents can't be read is named, with a mark, while its agents go uncounted.
    app.state.status.set("ph", { kind: "unreachable", message: "ssh: connect to host imac: timed out" } as never);
    const unread = agentsPanelOpener(p as never);
    expect([unread.getAttribute("aria-label"), !!unread.querySelector(".agents-unread-mark")]).toEqual(["Open the agents panel: 1 working, 0 idle, 1 needs you; another Mac's agents can't be read", true]);
    // Why each Mac's agents aren't listed, as it is: starting again needs nothing from the person,
    // so it has no mark; a failed restart does.
    const label = () => { const b = agentsPanelOpener(p as never); return [b.getAttribute("aria-label"), !!b.querySelector(".agents-unread-mark")]; };
    app.state.status.set("ph", { kind: "restarting", message: "" } as never);
    expect(label()).toEqual(["Open the agents panel: 1 working, 0 idle, 1 needs you; another Mac's agents starting again", false]);
    app.state.status.set("ph", { kind: "restart_failed", message: "kitchen: exit 1" } as never);
    expect(label()).toEqual(["Open the agents panel: 1 working, 0 idle, 1 needs you; another Mac's agents couldn't start again", true]);
    const roster = app.state.status.get("p");
    app.state.status.set("ph", { kitchen_id: "k2", agents: [] } as never);
    app.state.status.set("p", { kind: "restarting", message: "" } as never);
    expect(label()).toEqual(["Open the agents panel: this project's agents starting again", false]);
    app.state.status.set("p", { kind: "restart_failed", message: "kitchen: exit 1" } as never);
    expect(label()).toEqual(["Open the agents panel: this project's agents couldn't start again", true]);
    app.state.status.set("p", { kind: "unreachable", message: "ssh: timed out" } as never);
    expect(label()).toEqual(["Open the agents panel: this project's agents can't be read", true]);
    // Both at once: each said, and another Mac's problem keeps the mark while this one only restarts.
    app.state.status.set("p", { kind: "restarting", message: "" } as never);
    app.state.status.set("ph", { kind: "unreachable", message: "ssh: timed out" } as never);
    expect(label()).toEqual(["Open the agents panel: this project's agents starting again; another Mac's agents can't be read", true]);
    // Other Macs are grouped by why, and counted.
    const studio = { id: "st", name: "Studio", folder: "/Users/me/Plow/agents/studio", kitchen: { host: "studio", name: "studio" } };
    const mini = { id: "mi", name: "Mini", folder: "/Users/me/Plow/agents/mini", kitchen: { host: "mini", name: "mini" } };
    const projects = app.state.projects;
    app.state.projects = [...projects, studio, mini];
    app.state.status.set("st", { kind: "unreachable", message: "ssh: timed out" } as never);
    app.state.status.set("mi", { kind: "restarting", message: "" } as never);
    app.state.status.set("p", roster);
    expect(label()).toEqual(["Open the agents panel: 1 working, 0 idle, 1 needs you; 2 other Macs' agents can't be read; another Mac's agents starting again", true]);
    app.state.projects = projects;
    app.state.status.delete("st");
    app.state.status.delete("mi");
    app.state.status.set("ph", { kitchen_id: "k2", agents: [] } as never);
    app.render.mockClear();
    unread.click();
    expect(panes.agentsPanelCollapsed()).toBe(false);
    expect(app.render).toHaveBeenCalledTimes(1);
  });

  it("reads each Mac's tickets for the folded panel's count, and this project's bead ids again as they change, since a row is red for its ticket's task", async () => {
    app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "busy", active: null }] } as never);
    app.state.status.set("ph", { kitchen_id: "k2", agents: [{ name: "ph-1", role: "eng", state: "busy", active: null }] } as never);
    const agentsMod = await import("../agents");
    const chatMod = await import("../chat");
    const brief = vi.spyOn(agentsMod, "ensureBrief").mockImplementation(() => {});
    const beads = vi.spyOn(chatMod, "ensureBeadIds").mockImplementation(() => {});
    const reread = vi.spyOn(chatMod, "loadBeadIds").mockImplementation(async () => {});
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const { agentsPanelOpener } = await import("./agentsPanel");
      agentsPanelOpener(p as never);
      expect([brief.mock.calls.map((c) => c[0]), beads.mock.calls.map((c) => c[0])]).toEqual([["p", "ph"], ["p", "ph"]]);
      // Folded as open, a ticket that names a bead filed since the last read reads the ids again,
      // as the panel would: the same tickets don't.
      agentsMod.agents.briefs.set("p", { tickets: { sous: "Fix yoke-ab1" } } as never);
      agentsPanelOpener(p as never);
      agentsPanelOpener(p as never);
      expect(reread.mock.calls.map((c) => c[0])).toEqual(["p"]);
      agentsMod.agents.briefs.set("p", { tickets: { sous: "Fix yoke-ab2" } } as never);
      agentsPanelOpener(p as never);
      expect(reread.mock.calls.map((c) => c[0])).toEqual(["p", "p"]);
      // A guest's window reads neither: the host's tickets stay the host's. It reads the room's
      // bead ids once a minute instead.
      brief.mockClear();
      beads.mockClear();
      reread.mockClear();
      now.mockReturnValue(1_000_000 + 60_000);
      const { joined } = app.state as { joined?: unknown };
      Object.assign(app.state, { joined: [{ room: "p" }] });
      try {
        agentsPanelOpener(p as never);
        agentsPanelOpener(p as never);
      } finally {
        Object.assign(app.state, { joined });
      }
      expect([brief.mock.calls.length, beads.mock.calls.length, reread.mock.calls.map((c) => c[0])]).toEqual([0, 0, ["p"]]);
    } finally {
      agentsMod.agents.briefs.delete("p");
      brief.mockRestore();
      beads.mockRestore();
      reread.mockRestore();
      now.mockRestore();
    }
  });

  it("lists the person once over all their Macs when their agents were recorded under two sign-ins", async () => {
    const signin = await import("../signin");
    vi.spyOn(signin, "signedInPerson").mockReturnValue({ user_id: "user_now", name: "DROdio", email: "drodio@example.com", org: null, org_name: null });
    // The core marks an earlier account of theirs, whichever name its agents were recorded under.
    const by = (user_id: string, name: string) => ({ name, user_id, this_mac: false, ...(user_id === "user_before" && { same_as: "user_now" }) });
    app.state.status.set("p", { kitchen_id: "k", agents: [
      { name: "sous", role: "sous", state: "busy", active: null, owner: by("user_now", "drodio@example.com") },
      { name: "researcher-1", role: "researcher", state: "idle", active: null, owner: by("user_before", "drodio@example.com") },
      { name: "eng1", role: "eng", state: "idle", active: null, owner: by("user_before", "DROdio") },
      { name: "eng2", role: "eng", state: "idle", active: null, owner: { name: "DROdio", this_mac: true } },
    ] } as never);
    app.state.status.set("ph", { kitchen_id: "k2", agents: [
      { name: "sous", role: "sous", state: "busy", active: null, owner: by("user_before", "drodio@example.com") },
    ] } as never);
    const { agentsPanel } = await import("./agentsPanel");
    const panel = agentsPanel(p as never);
    expect([...panel.querySelectorAll(".owner-head .owner-name")].map((n) => n.textContent)).toEqual(["DROdio"]);
    expect([...panel.querySelectorAll(".mac-head .name")].map((n) => n.textContent)).toEqual(["This Mac", "Pool House iMac"]);
    expect(panel.querySelectorAll(".agent.on-mac")).toHaveLength(4);
  });

  it("lists the person and their Macs in the same places while a project's own agents can't be listed, their note under This Mac", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    const { setFolded } = await import("../agentOpen");
    const places = (panel: HTMLElement) => [...panel.querySelectorAll<HTMLElement>("ul.agents:not(.remote-cook-list) > li:not(.agent:not(.mac-head))")].map((li) =>
      li.classList.contains("mac-head") ? `@ ${li.querySelector(".name")!.textContent}` : li.classList.contains("owner-head") ? "# person" : li.className);
    app.state.status.set("ph", { kitchen_id: "k2", agents: [{ name: "sous", role: "sous", state: "busy", active: null }] } as never);
    app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "busy", active: null, owner: { name: "DROdio", this_mac: true } }] } as never);
    const running = places(agentsPanel(p as never));
    expect(running).toEqual(["# person", "@ This Mac", "@ Pool House iMac", "remote-cooks"]);
    const down = [
      { st: { kind: "not_running", message: "ERR_KITCHEN" }, says: "This project's agents aren't running.", waits: false },
      { st: { kind: "restart_failed", message: "exit 1" }, says: "Yoke couldn't start this project's agents again.", waits: false },
      { st: { kind: "failed", message: "x", details: "exit 1" }, says: "Yoke couldn't read this project's agents.", waits: false },
      { st: { kind: "restarting", message: "" }, says: "This project's agents are starting again.", waits: true },
      { st: "loading", says: "Checking…", waits: true },
    ];
    for (const { st, says, waits } of down) {
      app.state.status.set("p", st as never);
      const panel = agentsPanel(p as never);
      expect(places(panel).filter((x) => x !== "mac-note"), says).toEqual(running);
      const note = panel.querySelector(".mac-note")!;
      expect([note.previousElementSibling!.querySelector(".name")!.textContent, note.textContent!.startsWith(says)]).toEqual(["This Mac", true]);
      // Folded, by the Mac or by the person, only a note that needs the person stays.
      for (const group of ["mac:this", "person:you"]) {
        setFolded("p", group, true);
        const shut = places(agentsPanel(p as never));
        expect(shut.includes("mac-note"), `${says} ${group}`).toBe(!waits);
        expect(shut.includes("@ This Mac"), `${says} ${group}`).toBe(group === "mac:this" || !waits);
        setFolded("p", group, false);
      }
    }
    // With no other Mac, a running project lists its agents with no headings, so the note has none either.
    app.state.projects = [p, repo];
    app.state.status.set("p", { kind: "not_running", message: "ERR_KITCHEN" } as never);
    const alone = agentsPanel(p as never);
    expect([alone.querySelectorAll(".owner-head, .mac-head, .mac-note").length, !!alone.querySelector(".restart-off")]).toEqual([0, true]);
    app.state.projects = [p, ph, repo];
  });

  it("folds the person's row and each Mac's from its caret, keeping its counts, and the rows that need them under the person alone, and keeps the choice", async () => {
    app.state.status.set("p", { kitchen_id: "k", agents: [
      { name: "sous", role: "sous", state: "busy", active: null, owner: { name: "DROdio", this_mac: true } },
      { name: "eng1", role: "eng", state: "idle", active: null, owner: { name: "DROdio", this_mac: true } },
      { name: "eng2", role: "eng", state: "idle", active: null, owner: { name: "DROdio", this_mac: true } },
    ] } as never);
    app.state.status.set("ph", { kitchen_id: "k2", agents: [
      { name: "sous", role: "sous", state: "busy", active: null },
      { name: "ph-1", role: "eng", state: "busy", active: null },
    ] } as never);
    const { agentsPanel } = await import("./agentsPanel");
    const lines = (panel: HTMLElement) => [...panel.querySelectorAll<HTMLElement>(".owner-head, .mac-head, .agent")].map((li) =>
      li.classList.contains("owner-head") ? `# ${li.querySelector(".owner-name")!.textContent}` : li.classList.contains("mac-head") ? `@ ${li.querySelector(".name")!.textContent}` : `${li.classList.contains("agent-child") ? "  " : ""}${li.querySelector(".name")!.textContent}`);
    const caret = (panel: HTMLElement, head: string) => [...panel.querySelectorAll<HTMLElement>(".owner-head, .mac-head")]
      .find((x) => (x.querySelector(".owner-name, .name")!.textContent) === head)!.querySelector<HTMLButtonElement>(".fold-caret")!;
    const counts = (el: Element | null) => [...(el?.querySelectorAll(".agent-counts > .agent-count") ?? [])].map((c) => `${c.className.replace("agent-count count-", "")} ${c.textContent}`);
    let panel = agentsPanel(p as never);
    expect(lines(panel)).toEqual(["# DROdio", "@ This Mac", "Concierge", "  eng1", "  eng2", "@ Pool House iMac", "AP", "  ph-1"]);
    // Each level starts shown, with a caret to fold it.
    expect(["DROdio", "This Mac", "Pool House iMac"].map((x) => [caret(panel, x).getAttribute("aria-expanded"), caret(panel, x).getAttribute("aria-label")])).toEqual([
      ["true", "Fold your agents"], ["true", "Fold the agents on this Mac"], ["true", "Fold the agents on Pool House iMac"]]);
    // Folding this Mac hides its agents; its row keeps their counts.
    click(caret(panel, "This Mac"));
    panel = agentsPanel(p as never);
    expect(lines(panel)).toEqual(["# DROdio", "@ This Mac", "@ Pool House iMac", "AP", "  ph-1"]);
    expect([caret(panel, "This Mac").getAttribute("aria-expanded"), caret(panel, "This Mac").getAttribute("aria-label")]).toEqual(["false", "Show the agents on this Mac"]);
    const here = [...panel.querySelectorAll(".mac-head:not(.agent)")].find((x) => x.textContent?.startsWith("This Mac"))!;
    expect(counts(here)).toEqual(["green 1", "gray 2"]);
    // Its lead and an agent that needs the person fold with it: only the Mac's red count says so.
    app.state.status.get("p")!.agents[0].blocked = "Waiting for you";
    app.state.status.get("p")!.agents[1].blocked = "Waiting for you";
    panel = agentsPanel(p as never);
    expect(lines(panel)).toEqual(["# DROdio", "@ This Mac", "@ Pool House iMac", "AP", "  ph-1"]);
    expect(counts([...panel.querySelectorAll(".mac-head:not(.agent)")][0])).toContain("red 2");
    delete app.state.status.get("p")!.agents[0].blocked;
    // The other Mac folds the same way.
    click(caret(agentsPanel(p as never), "Pool House iMac"));
    panel = agentsPanel(p as never);
    expect(lines(panel)).toEqual(["# DROdio", "@ This Mac", "@ Pool House iMac"]);
    expect(counts(panel.querySelector(".remote-mac"))).toEqual(["green 2", "gray 0"]);
    app.state.status.get("ph")!.agents[0].blocked = "Waiting for you";
    expect(lines(agentsPanel(p as never))).toEqual(["# DROdio", "@ This Mac", "@ Pool House iMac"]);
    delete app.state.status.get("ph")!.agents[0].blocked;
    // Under a folded person too, a folded Mac's agents stay hidden, and the count is red. With one
    // person listed, their total is the panel header's, so their own row has none.
    click(caret(agentsPanel(p as never), "DROdio"));
    panel = agentsPanel(p as never);
    expect(lines(panel)).toEqual(["# DROdio"]);
    expect(counts(panel.querySelector(".owner-head"))).toEqual([]);
    expect(counts(panel.querySelector(".panel-head"))).toContain("red 1");
    click(caret(panel, "DROdio"));
    // Folding the person leaves their row and counts, and only what needs them under it.
    click(caret(agentsPanel(p as never), "Pool House iMac"));
    click(caret(agentsPanel(p as never), "This Mac"));
    click(caret(agentsPanel(p as never), "DROdio"));
    panel = agentsPanel(p as never);
    expect(lines(panel)).toEqual(["# DROdio", "@ This Mac", "eng1"]);
    expect(counts(panel.querySelector(".panel-head"))).toEqual(["green 3", "gray 1", "red 1"]);
    // A Mac still being read shows nothing under the folded person.
    app.state.status.set("ph", "loading" as never);
    expect(lines(agentsPanel(p as never))).toEqual(["# DROdio", "@ This Mac", "eng1"]);
    // A Mac whose connection has a problem keeps its row while the person is folded.
    app.state.status.set("ph", { kind: "unreachable", message: "ssh: connect to host imac: timed out" } as never);
    expect(lines(agentsPanel(p as never))).toEqual(["# DROdio", "@ This Mac", "eng1", "@ Pool House iMac"]);
    // A Concierge that exited needs the person, so it stays too.
    (await import("../stopSignal")).observeStop(false);
    const running = app.state.status.get("p") as { agents: { role: string }[] };
    app.state.status.set("p", { ...running, agents: running.agents.map((a) => (a.role === "sous" ? { ...a, state: "exited" } : a)) });
    panel = agentsPanel(p as never);
    expect(lines(panel).slice(0, 4)).toEqual(["# DROdio", "@ This Mac", "Concierge", "  eng1"]);
    expect(panel.querySelector(".not-running")?.textContent).toBe("Not running");
    app.state.status.set("p", running);
    // The choice is kept, as after a restart.
    const { isFolded, reloadOpen } = await import("../agentOpen");
    reloadOpen();
    expect([isFolded("p", "person:you"), isFolded("p", "mac:this"), isFolded("p", "mac:ph")]).toEqual([true, false, false]);
    // Under the folded person a Mac reads folded, and showing it shows the person again.
    panel = agentsPanel(p as never);
    expect([caret(panel, "This Mac").getAttribute("aria-expanded"), caret(panel, "This Mac").getAttribute("aria-label")]).toEqual(["false", "Show the agents on this Mac"]);
    click(caret(panel, "This Mac"));
    expect([isFolded("p", "person:you"), isFolded("p", "mac:this")]).toEqual([false, false]);
    expect(lines(agentsPanel(p as never))).toEqual(["# DROdio", "@ This Mac", "Concierge", "  eng1", "  eng2", "@ Pool House iMac"]);
  });

  it("orders the Agents header, and shows no way into the agents' own chat on it, the bar or another Mac's row", async () => {
    const chat = await import("../chat");
    const { agentsPanel } = await import("./agentsPanel");
    // The other Mac's agents have talked, so its log has lines.
    vi.spyOn(chat, "savedThread").mockReturnValue([{ type: "agent_chat", id: "x", at: 1, from: { name: "AP", project: "ph" }, to: { name: "ph-1", project: "ph" }, text: "Build it" }]);
    const panel = agentsPanel(p as never);
    expect([panel.classList.contains("help-ask-host"), panel.querySelector(".panel-head h2 > button.help-ask")?.getAttribute("aria-label")], "the heading's ? asks about the whole panel").toEqual([true, "Ask about the agents list"]);
    // The header reads, in order: fold it away, its name, Latest pictures, Add agents, then the total.
    const head = panel.querySelector(".panel-head")!;
    expect([...head.children].flatMap((c) => (c.classList.contains("panel-title") ? [...c.children] : [c])).map((c) => c.getAttribute("aria-label") ?? c.tagName)).toEqual(["Collapse the agents panel", "H2", "Latest pictures from the agents", "Add agents to Yoke", "1 working, 1 idle"]);
    expect(panel.querySelector(".remote-mac")).not.toBeNull();
    const { toolbar } = await import("./toolbar");
    for (const el of [panel, toolbar()]) expect(el.querySelector('[title^="Agent-to-agent"], [aria-label^="Agent-to-agent"]')).toBeNull();
  });

  it("never offers to turn a project into a Mac or a Mac into a project", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    for (const shown of [repo, ph, p]) {
      const panel = agentsPanel(shown as never);
      expect(panel.querySelector(".remote-switch")).toBeNull();
      expect(panel.textContent).not.toContain("rather than a repo");
      expect(panel.textContent).not.toContain("Add to Projects list");
    }
    app.state.role = "guest";
    expect(agentsPanel(p as never).querySelector(".remote-mac .more-btn")).toBeNull();
  });

  it("says in its ⋯ menu what each action on a remote agent does", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    click(agentsPanel(p as never).querySelector(".remote-mac .more-btn"));
    const items = [...agentsPanel(p as never).querySelectorAll(".remote-mac [role=menuitem]")];
    expect(items.map((i) => [i.querySelector(".menu-label")?.textContent, i.querySelector(".menu-hint")?.textContent])).toEqual([
      ["Open its chat", "Message AP on imac"],
      ["Rename", "Change its name in Yoke"],
      ["Forget this Mac", "Remove it from Yoke; imac keeps its agents"],
    ]);
    expect(items.map((i) => i.getAttribute("aria-label"))).toEqual(["Open its chat", "Rename", "Forget this Mac"]);
  });

  it("forgets a remote agent from its Mac's row, after asking", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    click(agentsPanel(p as never).querySelector(".remote-mac .more-btn"));
    click([...agentsPanel(p as never).querySelectorAll(".remote-mac [role=menuitem]")].find((b) => b.getAttribute("aria-label") === "Forget this Mac")!);
    const ask = agentsPanel(p as never).querySelector(".remote-mac .ask-del")!;
    expect(ask.textContent).toContain("Forget Pool House iMac? Its Library and past sketches kept here are deleted. Links you shared from it stop working.");
    click([...ask.querySelectorAll("button")].find((b) => b.textContent === "Forget")!);
    await vi.waitFor(() => expect(app.forgetMac).toHaveBeenCalledWith(ph));
  });

  it("renames a remote agent from its Mac's row", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    // Its name opens the chat, so Rename is in the ⋯ menu.
    click(agentsPanel(p as never).querySelector(".remote-mac .more-btn"));
    click([...agentsPanel(p as never).querySelectorAll(".remote-mac [role=menuitem]")].find((b) => b.getAttribute("aria-label") === "Rename")!);
    expect(app.setMode).toHaveBeenCalledWith({ kind: "rename", id: "ph" });
    app.state.mode = { kind: "rename", id: "ph" };
    try {
      const form = agentsPanel(p as never).querySelector<HTMLFormElement>(".remote-mac form.rename")!;
      const [input, ...rest] = [...form.querySelectorAll("input")];
      expect([input.value, rest.length]).toEqual(["Pool House iMac", 0]);
      input.value = "  Pool House  ";
      form.requestSubmit();
      expect(app.renameProject).toHaveBeenCalledWith("ph", "Pool House", "");

      // A subtitle the row doesn't show is kept; Escape renames nothing.
      vi.mocked(app.renameProject).mockClear();
      app.state.projects = [p, { ...ph, subtitle: "the iMac" }, repo];
      const { dropForms } = await import("./forms");
      dropForms();
      const again = agentsPanel(p as never).querySelector<HTMLFormElement>(".remote-mac form.rename")!;
      again.querySelector("input")!.value = "Pool";
      again.requestSubmit();
      expect(app.renameProject).toHaveBeenCalledWith("ph", "Pool", "the iMac");
      vi.mocked(app.renameProject).mockClear();
      dropForms();
      const cancel = agentsPanel(p as never).querySelector<HTMLFormElement>(".remote-mac form.rename")!;
      vi.mocked(app.setMode).mockClear();
      cancel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(app.setMode).toHaveBeenLastCalledWith({ kind: "view" });
      expect(app.renameProject).not.toHaveBeenCalled();
    } finally {
      app.state.mode = { kind: "view" };
      app.state.projects = [p, ph, repo];
      (await import("./forms")).dropForms();
    }
  });

  it("keeps the person's other Macs while this project's own agents can't be listed", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    for (const st of [undefined, "loading", { kind: "failed", message: "kitchen daemon is not running" }, { kind: "unreachable", message: "ssh: timed out" }]) {
      if (st === undefined) app.state.status.delete("p"); else app.state.status.set("p", st as never);
      const panel = agentsPanel(p as never);
      expect([panel.querySelector(".remote-mac .name")?.textContent, panel.querySelector('.remote-cook[data-cook="sous"] .name')?.textContent]).toEqual(["Pool House iMac", "AP"]);
    }
  });

  it("names the viewer's header by the email's first part, never the whole address", async () => {
    app.state.status.get("p")!.agents[0].owner = { name: "drodio@gmail.com", this_mac: true };
    const { agentsPanel } = await import("./agentsPanel");
    expect(agentsPanel(p as never).querySelector(".owner-head .owner-name")!.textContent).toBe("DROdio");
    // Only an email is shortened; a name with an @ in it is shown as recorded.
    app.state.status.get("p")!.agents[0].owner = { name: "Sam @ Work", this_mac: true };
    expect(agentsPanel(p as never).querySelector(".owner-head .owner-name")!.textContent).toBe("Sam @ Work");
  });

  it("offers a remote agent's own panel the way back to the project it was opened from", async () => {
    const { agentsPanel } = await import("./agentsPanel");
    expect(agentsPanel(ph as never).querySelector(".remote-switch .back")).toBeNull();
    click(agentsPanel(p as never).querySelector(".remote-mac .more-btn"));
    click([...agentsPanel(p as never).querySelectorAll(".remote-mac [role=menuitem]")].find((b) => b.getAttribute("aria-label") === "Open its chat")!);
    app.state.selected = "ph";
    // Another project's panel drawn meanwhile doesn't take it away.
    agentsPanel(p as never);
    const back = agentsPanel(ph as never).querySelector<HTMLElement>(".remote-switch .back")!;
    expect(back.textContent).toBe("Back to Yoke");
    click(back);
    expect(app.select).toHaveBeenLastCalledWith("p");
    // Once something else is selected, reaching that Mac another way later offers no stale way back.
    app.state.selected = "p";
    agentsPanel(p as never);
    app.state.selected = "ph";
    expect(agentsPanel(ph as never).querySelector(".remote-switch .back")).toBeNull();
    // With no way back, the Mac's panel carries no note at all.
    expect(agentsPanel(ph as never).querySelector(".remote-switch")).toBeNull();
  });
});

describe("sidebar", () => {
  beforeEach(() => {
    vi.resetModules();
    app.state.projects = [p];
    app.state.mode = { kind: "view" };
    app.state.role = "host";
    vi.clearAllMocks();
  });

  /** The sidebar with its project dropdown open. */
  async function side() {
    const { setProjectMenu, sidebar } = await import("./sidebar");
    setProjectMenu(true);
    return sidebar();
  }

  it("has no Rename/Remove menu; a double-click edits name and subtitle in place", async () => {
    const { toolbar } = await import("./toolbar");
    app.state.projects = [p];
    expect(toolbar().textContent).not.toMatch(/Rename|Remove/);
    const el = await side();
    expect(el.querySelector(".proj .sub")!.textContent).toBe("Hosted on this Mac · the app");
    el.querySelector(".proj")!.dispatchEvent(new MouseEvent("dblclick"));
    expect(app.setMode).toHaveBeenCalledWith({ kind: "rename", id: "p" });
    app.setMode.mockClear();
    el.querySelector(".proj")!.dispatchEvent(new KeyboardEvent("keydown", { key: "F2" }));
    expect(app.setMode).toHaveBeenCalledWith({ kind: "rename", id: "p" });
    app.state.mode = { kind: "rename", id: "p" };
    const form = (await side()).querySelector<HTMLFormElement>("form.rename")!;
    const [name, sub] = form.querySelectorAll("input");
    name.value = "Yoke app";
    sub.value = "Mac client";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(app.renameProject).toHaveBeenCalledWith("p", "Yoke app", "Mac client");
  });

  it("gives a guest no trash cans, rename or live view (D9)", async () => {
    app.state.role = "guest";
    app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }, { name: "rev", role: "reviewer", state: "idle", active: null }] }]]);
    const el = await side();
    expect(el.querySelector(".trash")).toBeNull();
    el.querySelector(".proj")!.dispatchEvent(new MouseEvent("dblclick"));
    el.querySelector(".proj")!.dispatchEvent(new KeyboardEvent("keydown", { key: "F2" }));
    expect(app.setMode).not.toHaveBeenCalled();
    const { agentsPanel } = await import("./agentsPanel");
    const panel = agentsPanel(p as never);
    expect(panel.querySelectorAll(".agent")).toHaveLength(2);
    expect(panel.querySelectorAll(".trash, .retire, .peek, .preview, button.name")).toHaveLength(0);
  });

  it("removes a project from the trash can only after a confirmation in a centered dialog", async () => {
    const el = await side();
    const row = el.querySelector(".trash")!.parentElement!.innerHTML;
    click(el.querySelector(".trash"));
    expect(app.removeProject).not.toHaveBeenCalled();
    expect(el.querySelector(".ask-del")).toBeNull();
    expect(el.querySelector(".trash")!.parentElement!.innerHTML).toBe(row);
    const ask = document.querySelector("dialog.confirm-dialog")!;
    expect(ask.textContent).toContain("Forget Yoke?");
    expect(ask.textContent).toContain("Its folder stays, and its Library and past sketches are deleted.");
    expect(ask.textContent).toContain("Links you shared from it stop working.");
    expect(ask.textContent).toContain("takes down any previews with the account that deployed them");
    expect(ask.textContent).toContain("retries on launch or sign-in");
    click([...ask.querySelectorAll("button")].find((b) => b.textContent === "Forget")!);
    expect(app.removeProject).toHaveBeenCalledWith(p);
    expect(document.querySelector("dialog.confirm-dialog")).toBeNull();
  });

  it("doesn't show the preview warning for a project on another Mac", async () => {
    const project = { ...p, kitchen: { ...p.kitchen, host: "other-mac" } };
    app.state.projects = [project];
    click((await side()).querySelector(".trash"));
    const ask = document.querySelector("dialog.confirm-dialog")!;
    expect(ask.textContent).not.toContain("takes down");
    expect(app.removeProject).not.toHaveBeenCalled();
    click([...ask.querySelectorAll("button")].find((b) => b.textContent === "Forget")!);
    expect(app.removeProject).toHaveBeenCalledWith(project);
  });
});

describe("chat", () => {
  it("never shows the room-conversation marker in an answer", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { ROOM_MARKER } = await import("../thread");
    app.state.projects = [p];
    Object.assign(app.state, { beads: new Map(), rooms: new Map() });
    chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: "ok so the meeting is at three", to: "p", label: "Concierge" },
      { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: `${ROOM_MARKER}\nThat sounded like room conversation, so I've left it.` },
    ]);
    const el = chatView(p as never);
    expect(el.textContent).toContain("That sounded like room conversation, so I've left it.");
    expect(el.textContent).not.toContain("yoke:room-conversation");
    expect(el.innerHTML).not.toContain("yoke:room-conversation");
  });
});
