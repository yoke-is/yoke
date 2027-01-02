// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), loadProjects: vi.fn(), select: vi.fn(), setMode: vi.fn(), makingProject: vi.fn(), showNotice: vi.fn(), state: { setup: true as boolean, loaded: true, projects: [] as unknown[], joined: [], selected: null, status: new Map<string, unknown>() } }));
vi.mock("./app", () => app);
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });

const { installAll, refreshSetup, resumeSetup, setupView, startSetup } = await import("./setup");

const steps = (done: Record<string, boolean>) =>
  ["kitchen", "bd", "claude", "tmux", "sign_in"].map((id) => ({ id, done: !!done[id], detail: done[id] ? `/x/${id}` : "not installed" }));

const tools = { kitchen: true, bd: true, claude: true, tmux: true };
/** Every tool there, and a sign-in that couldn't be checked. */
const signInUnknown = () => steps(tools).map((s) => (s.id === "sign_in" ? { ...s, unchecked: true, detail: "couldn't check: /x/claude: timed out after 20s" } : s));
/** What the screen says with every fold closed, and what Details says. */
const plain = () => {
  const view = setupView().cloneNode(true) as HTMLElement;
  view.querySelectorAll("details > :not(summary)").forEach((e) => e.remove());
  return view.textContent!;
};
const reason = () => setupView().querySelector(".first-run-problem details p")?.textContent;

describe("host setup", () => {
  it("installs only what's missing, in order, and leaves the sign-in to the host", async () => {
    const installed: string[] = [];
    app.call.mockImplementation(async (cmd: string, args?: { step: string }) => {
      if (cmd === "setup_install") installed.push(args!.step);
      return cmd === "setup_status" ? steps({ bd: true }) : null;
    });
    await startSetup();
    await installAll();
    expect(installed).toEqual(["kitchen", "claude", "tmux"]);
  });

  it("stops at the first failure and says which step failed", async () => {
    const installed: string[] = [];
    app.call.mockImplementation(async (cmd: string, args?: { step: string }) => {
      if (cmd === "setup_install") {
        installed.push(args!.step);
        if (args!.step === "kitchen") throw { kind: "failed", message: "SHA256SUMS isn't signed" };
      }
      return cmd === "setup_status" ? steps({}) : null;
    });
    await startSetup();
    await installAll();
    expect(installed).toEqual(["kitchen"]);
    expect(plain()).toContain("Yoke couldn't add Swarm engine. Try again, and use Report a problem if it keeps happening.");
    expect(plain()).not.toContain("SHA256SUMS");
    expect(reason()).toBe("SHA256SUMS isn't signed");
  });

  it("is pending from the moment hosting is chosen, before the check returns", async () => {
    stored.clear();
    let answer!: (v: unknown) => void;
    app.call.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const started = startSetup();
    expect(stored.get("yoke.setupPending")).toBe("1");
    expect(setupView().textContent).toContain("Checking this Mac…");
    answer(steps({ kitchen: true, bd: true, claude: true, tmux: true, sign_in: true }));
    await started;
    // Every tool there: still shown, to open a first folder.
    expect(setupView().textContent).toContain("Choose a folder and open its lead agent");
  });

  it("comes back at launch only while unfinished, until a folder is opened or it is skipped", async () => {
    app.call.mockResolvedValue(steps({ kitchen: true, bd: true, claude: true, tmux: true, sign_in: true }));
    stored.clear();
    app.state.setup = false;
    await resumeSetup();
    expect(app.state.setup).toBe(false); // a host that never started setup isn't shown it
    stored.set("yoke.setupPending", "1");
    await resumeSetup();
    expect(app.state.setup).toBe(true);
    [...setupView().querySelectorAll("button")].find((b) => b.textContent === "Skip")!.click();
    app.state.setup = false;
    await resumeSetup();
    expect(app.state.setup).toBe(false);
  });

  it("clears a failed check once a later one works", async () => {
    app.call.mockRejectedValueOnce({ kind: "failed", message: "timed out" });
    await startSetup();
    expect(plain()).toContain("Yoke couldn't check what this Mac still needs.");
    expect(plain()).not.toContain("timed out");
    expect(reason()).toBe("timed out");
    app.call.mockResolvedValue(steps({}));
    [...setupView().querySelectorAll("button")].find((b) => b.textContent === "Check again")!.click();
    await vi.waitFor(() => expect(setupView().textContent).not.toContain("couldn't check"));
  });

  it("says in plain words what each part is for, whether it is ready, and what adds it", async () => {
    app.call.mockResolvedValue(steps({ kitchen: true, bd: true }));
    await startSetup();
    const view = setupView();
    expect(view.querySelector(".first-run-tally")!.textContent).toBe("Five parts, each with one job. Two are already on this Mac.");
    const rows = [...view.querySelectorAll(".first-run-parts li")].map((li) => [li.querySelector("h3")!.textContent, li.querySelector("p")!.textContent, li.lastElementChild!.getAttribute("aria-label") ?? li.lastElementChild!.textContent]);
    expect(rows).toEqual([
      ["Your agents", "The ones who do the work: they read, write and run things in your folder.", "Install Claude Code"],
      ["The engine", "Starts your agents, and lets many of them work at once.", "Ready"],
      ["The task list", "One list your agents share, so each knows what to do next.", "Ready"],
      ["A place to work", "Keeps each agent running in the background, out of your way.", "Use Yoke's tmux"],
      ["Your Claude account", "Lets your agents work, under your own Claude account.", "Sign in…"],
    ]);
  });

  it("says a sign-in couldn't be checked, and shows no file paths", async () => {
    app.call.mockReset().mockResolvedValue(signInUnknown());
    await startSetup();
    expect(setupView().querySelector("li .error")!.textContent).toContain("Yoke couldn't check whether you're signed in.");
    expect(setupView().textContent).not.toContain("/x/");
    expect(setupView().querySelector("li .error")!.outerHTML).not.toContain("/x/");
    await refreshSetup();
    // Logged once, not at each look back at the window.
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "log_ui")).toEqual([["log_ui", { line: "setup sign_in: couldn't check: /x/claude: timed out after 20s" }]]);
  });

  it("gives the keyboard back to a part's button when adding it failed", async () => {
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "setup_install") throw { kind: "failed", message: "offline" };
      return steps({});
    });
    app.render.mockImplementation(() => document.body.replaceChildren(setupView()));
    await startSetup();
    const tmux = () => document.querySelector<HTMLButtonElement>("[data-focus-key=setup-tmux]")!;
    tmux().focus();
    tmux().click();
    await vi.waitFor(() => expect(document.querySelector(".first-run-problem details p")?.textContent).toBe("offline"));
    await vi.waitFor(() => expect(document.activeElement).toBe(tmux()));
    app.render.mockReset();
    document.body.replaceChildren();
  });

  it("offers something to read while it installs, and says so only then", async () => {
    let installed!: (v: unknown) => void;
    app.call.mockImplementation((cmd: string) => (cmd === "setup_install" ? new Promise((r) => (installed = r)) : Promise.resolve(steps({ bd: true, claude: true, tmux: true }))));
    const heading = () => setupView().querySelector("aside h2")!.textContent;
    await startSetup();
    expect(heading()).toBe("How people and agents swarm together");
    const adding = installAll();
    expect(heading()).toBe("While it installs");
    installed(null);
    await adding;
    expect(heading()).toBe("How people and agents swarm together");
  });

  const press = (name: string) => [...setupView().querySelectorAll("button")].find((b) => b.textContent === name)!.click();

  it("says a project needs no agents, and makes one without installing or signing in to anything", async () => {
    app.call.mockReset().mockResolvedValue(steps({}));
    await startSetup();
    const text = setupView().textContent;
    expect(text).toContain("You don't need agents to make a project.");
    for (const kind of ["Claude leads", "Codex joins after that", "Grok can't be added yet"]) expect(text).toContain(kind);
    press("Make a project without agents");
    expect(app.setMode).toHaveBeenCalledWith({ kind: "add", withoutAgents: true });
    expect(app.state.setup).toBe(false);
    expect(stored.has("yoke.setupPending")).toBe(false);
    expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["setup_status", "get_settings"]);
  });

  const ready = () => steps({ kitchen: true, bd: true, claude: true, tmux: true, sign_in: true });
  const garden = { id: "g", name: "Garden", folder: "/garden", kitchen: { host: "local", name: "no-swarm:g" } };
  const shed = { id: "s", name: "Shed", folder: "/shed", kitchen: { host: "local", name: "no-swarm:s" } };

  it("offers a project without agents on a Mac that already has every tool", async () => {
    app.call.mockReset().mockResolvedValue(ready());
    await startSetup();
    press("Make a project without agents");
    expect(app.setMode).toHaveBeenLastCalledWith({ kind: "add", withoutAgents: true });
  });

  it("starts agents only in the project asked for, and none on Skip", async () => {
    Object.assign(app.state, { projects: [garden, shed] });
    app.call.mockReset().mockResolvedValue(steps({}));
    await startSetup();
    expect(setupView().textContent).not.toContain("Start agents in");
    app.call.mockResolvedValue(ready());
    await startSetup();
    app.loadProjects.mockClear();
    app.call.mockClear();
    press("Skip");
    expect(app.call).not.toHaveBeenCalled();
    expect(app.loadProjects).not.toHaveBeenCalled();
    await startSetup();
    app.call.mockClear();
    press("Start agents in Shed");
    await vi.waitFor(() => expect(app.loadProjects).toHaveBeenCalledOnce());
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "give_own_team")).toEqual([["give_own_team", { id: "s" }]]);
    expect(app.state.setup).toBe(false);
    Object.assign(app.state, { projects: [] });
  });

  it("lets someone whose sign-in couldn't be checked go on, check again or sign in", async () => {
    app.call.mockReset().mockResolvedValue(signInUnknown());
    Object.assign(app.state, { projects: [garden] });
    await startSetup();
    expect(setupView().textContent).toContain("Start agents in Garden");
    Object.assign(app.state, { projects: [] });
    expect(setupView().querySelector(".first-run-tally")!.textContent).toBe("Five parts, each with one job. Four are already on this Mac.");
    expect(setupView().textContent).toContain("Choose a folder and open its lead agent…");
    expect(setupView().textContent).not.toContain("Install what's missing");
    press("Sign in…");
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("setup_install", { step: "sign_in" }));
    await vi.waitFor(() => expect(setupView().querySelector<HTMLButtonElement>("[data-focus-key=setup-next]")!.disabled).toBe(false));
    expect([...setupView().querySelectorAll("button")].filter((b) => b.textContent === "Check again")).toHaveLength(1);
    app.call.mockResolvedValue(ready());
    press("Check again");
    await vi.waitFor(() => expect(setupView().textContent).not.toContain("couldn't check"));
    expect(setupView().textContent).toContain("All of them are ready.");
  });

  it("holds setup up for someone it knows is signed out", async () => {
    app.call.mockReset().mockResolvedValue(steps(tools));
    await startSetup();
    expect(setupView().textContent).not.toContain("Choose a folder and open its lead agent");
  });

  it("says plainly that a folder didn't open, and keeps Details open as it was", async () => {
    app.call.mockReset().mockImplementation(async (cmd: string) => (cmd === "setup_status" ? ready() : null));
    app.makingProject.mockRejectedValueOnce({ kind: "failed", message: "Permission denied (os error 13)" });
    dialog.open.mockResolvedValue("/x/shop");
    await startSetup();
    press("Choose a folder and open its lead agent…");
    await vi.waitFor(() => expect(plain()).toContain("Yoke couldn't open that folder. Try again, "));
    expect(plain()).not.toContain("os error");
    expect(reason()).toBe("Permission denied (os error 13)");
    const fold = () => setupView().querySelector<HTMLDetailsElement>(".first-run-problem details")!;
    const shown = fold();
    expect(shown.open).toBe(false);
    shown.open = true;
    shown.dispatchEvent(new Event("toggle"));
    expect(fold().open).toBe(true);
  });

  it("shows Yoke's own words as they are, with no Details that only repeat them", async () => {
    const said = async (e: object) => {
      app.call.mockReset().mockImplementation(async (cmd: string) => {
        if (cmd === "setup_install") throw e;
        return steps({});
      });
      await startSetup();
      press("Sign in…");
      await vi.waitFor(() => expect(plain()).toContain("Yoke couldn't open the sign-in to Claude: "));
      return [setupView().querySelector(".first-run-card > .error")!.textContent!.trim(), reason()];
    };
    expect(await said({ kind: "refused", message: "Install Claude Code first." })).toEqual(["Yoke couldn't open the sign-in to Claude: Install Claude Code first.", undefined]);
    const swarm = "Could not prepare this project's swarm. Try again.";
    expect(await said({ kind: "failed", message: `command failed: ${swarm}` })).toEqual([`Yoke couldn't open the sign-in to Claude: ${swarm}`, undefined]);
  });

  it("drops a step's failure once that step is done some other way", async () => {
    app.call.mockReset().mockImplementation(async (cmd: string) => {
      if (cmd === "setup_install") throw { kind: "refused", message: "Install it with Homebrew." };
      return steps({});
    });
    await startSetup();
    press("Use Yoke's");
    await vi.waitFor(() => expect(plain()).toContain("Install it with Homebrew."));
    app.call.mockResolvedValue(steps({ bd: true }));
    await refreshSetup();
    expect(plain()).toContain("Install it with Homebrew.");
    app.call.mockResolvedValue(steps({ tmux: true }));
    await refreshSetup();
    expect(plain()).not.toContain("Install it with Homebrew.");
  });

  it("folds the storage choices away, and opens them when one still needs something", async () => {
    app.call.mockReset().mockResolvedValue(ready());
    await startSetup();
    const fold = () => setupView().querySelector<HTMLDetailsElement>(".project-storage-fold")!;
    expect(fold().open).toBe(false);
    const tasks = fold().querySelector<HTMLSelectElement>("select[name=tasks]")!;
    tasks.value = "postgres";
    tasks.dispatchEvent(new Event("change", { bubbles: true }));
    press("Choose a folder and open its lead agent…");
    expect(plain()).toContain("Enter a Postgres connection URL.");
    expect(fold().open).toBe(true);
  });

  it("says that starting agents trusts the folder, only where they can be started", async () => {
    const trusts = "Starting a project's agents tells Claude to trust its folder";
    Object.assign(app.state, { projects: [garden] });
    app.call.mockReset().mockResolvedValue(steps({}));
    await startSetup();
    expect(setupView().textContent).not.toContain(trusts);
    app.call.mockResolvedValue(ready());
    await startSetup();
    expect(setupView().textContent).toContain(trusts);
    expect(setupView().textContent).toContain("Start agents in Garden");
    Object.assign(app.state, { projects: [{ ...garden, kitchen: { host: "local", name: "garden" } }] });
    expect(setupView().textContent).not.toContain(trusts);
    Object.assign(app.state, { projects: [], setup: false });
  });

  it("shows the start with its Undo at once in a chat already on screen", async () => {
    Object.assign(app.state, { projects: [garden], role: "host" });
    let log: object = { id: "A1", at: 1, project: "g", kind: "added", summary: "Added Garden", before: garden.kitchen, after: garden.kitchen, undone: false };
    app.call.mockReset().mockImplementation(async (cmd: string) => {
      if (cmd === "give_own_team") log = { ...log, id: "A2", kind: "own_team", summary: "Prepared Garden's own swarm.", after: { host: "local", name: "garden" } };
      return cmd === "setup_status" ? ready() : cmd === "last_project_action" ? log : null;
    });
    const { teamLine } = await import("./components/team");
    teamLine(garden as never);
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("last_project_action", { id: "g" }));
    await startSetup();
    expect(teamLine(garden as never)).toBeNull();
    press("Start agents in Garden");
    await vi.waitFor(() => expect(teamLine(garden as never)?.textContent).toContain("Prepared Garden's own swarm."));
    expect([...teamLine(garden as never)!.querySelectorAll("button")].map((b) => b.textContent)).toContain("Undo");
    Object.assign(app.state, { projects: [], setup: false });
  });

  it("says why agents didn't start, on the screen they were asked from or after Skip closed it", async () => {
    Object.assign(app.state, { projects: [garden], notice: null });
    for (const skipped of [false, true]) {
      app.call.mockReset().mockResolvedValue(ready());
      await startSetup();
      let fail: (e: unknown) => void = () => {};
      app.call.mockImplementationOnce(() => new Promise((_, no) => (fail = no)));
      press("Start agents in Garden");
      if (skipped) press("Skip");
      fail({ kind: "failed", message: "no room" });
      if (skipped) await vi.waitFor(() => expect((app.state as { notice?: string | null }).notice).toBe("Agents didn't start in Garden. Try again, and use Report a problem if it keeps happening."));
      else {
        await vi.waitFor(() => expect(plain()).toContain("Agents didn't start in Garden. Try again, "));
        expect(plain()).not.toContain("no room");
        expect(reason()).toBe("no room");
      }
      expect(app.state.setup).toBe(!skipped);
    }
    Object.assign(app.state, { projects: [], notice: null, setup: false });
  });

  describe("how much agents may do without asking", () => {
    const LEVELS = { low: "Copy", medium: "Features", high: "Data", very_high: "Loss", ask_before_merging_at: "medium" };
    const OPEN = "Choose a folder and open its lead agent…";
    /** A Mac with every step done; `on` answers a command its own way. */
    async function ready(on: Record<string, () => unknown> = {}, done: Record<string, boolean> = { kitchen: true, bd: true, claude: true, tmux: true, sign_in: true }) {
      stored.clear();
      vi.clearAllMocks();
      Object.assign(app.state, { projects: [], notice: null });
      app.makingProject.mockReset().mockImplementation((add: () => unknown) => add());
      app.state.setup = true;
      dialog.open.mockResolvedValue("/x/shop");
      app.call.mockImplementation(async (cmd: string) => (cmd in on ? on[cmd]() : cmd === "setup_status" ? steps(done) : cmd === "get_settings" ? { risk_levels: LEVELS } : cmd === "setup_open" ? { id: "p1" } : null));
      await startSetup();
    }
    const radios = () => [...setupView().querySelectorAll<HTMLInputElement>("input[type=radio]")];
    const choose = (level: string) => {
      const radio = radios().find((r) => r.value === level)!;
      radio.checked = true;
      radio.dispatchEvent(new Event("change"));
    };
    const saves = () => app.call.mock.calls.filter(([cmd]) => cmd === "set_risk_levels").map(([, a]) => a.definitions);

    it("asks once in plain words, with today's level chosen, and says where to change it", async () => {
      await ready();
      expect(plain()).toContain("How much may your agents do without asking you?");
      expect(radios().map((r) => [r.value, r.checked])).toEqual([["intern", false], ["teammate", true], ["senior", false]]);
      expect(plain()).toContain("You can change this any time in Settings, under Autonomy, where this choice is called Teammate.");
      choose("senior");
      expect(plain()).toContain("where this choice is called Senior.");
      // A redraw keeps the pick.
      expect(radios().filter((r) => r.checked).map((r) => r.value)).toEqual(["senior"]);
      expect(saves()).toEqual([]);
    });

    it("waits until the Mac is ready to ask", async () => {
      await ready({}, { kitchen: true });
      expect(radios()).toEqual([]);
    });

    it.each([
      ["intern", "low"],
      ["teammate", "medium"],
      ["senior", "high"],
    ])("saves %s with its merge threshold and nothing that would hold an agent's own level down, once the first project is open", async (level, merge) => {
      await ready();
      choose(level);
      press(OPEN);
      await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("p1"));
      expect(saves()).toEqual([{ ...LEVELS, autonomy: level, ask_before_merging_at: merge }]);
      const order = app.call.mock.calls.map(([cmd]) => cmd);
      expect(order.indexOf("set_risk_levels")).toBeGreaterThan(order.indexOf("setup_open"));
    });

    it("saves the default when it is kept, so a later default doesn't move it", async () => {
      await ready();
      press(OPEN);
      await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("p1"));
      expect(saves()).toEqual([{ ...LEVELS, autonomy: "teammate", ask_before_merging_at: "medium" }]);
    });

    it("saves nothing on Skip, whatever was picked", async () => {
      await ready();
      choose("senior");
      press("Skip");
      expect(saves()).toEqual([]);
    });

    it("asks where agents are started in a project made before them, and saves once they have", async () => {
      await ready();
      Object.assign(app.state, { projects: [garden] });
      choose("intern");
      press("Start agents in Garden");
      await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("g"));
      expect(saves()).toEqual([{ ...LEVELS, autonomy: "intern", ask_before_merging_at: "low" }]);
      const order = app.call.mock.calls.map(([cmd]) => cmd);
      expect(order.indexOf("set_risk_levels")).toBeGreaterThan(order.indexOf("give_own_team"));
    });

    const shop = { id: "o", name: "Shop", folder: "/shop", kitchen: { host: "local", name: "shop" } };

    it.each([["intern", "low"], ["teammate", "medium"]])("keeps %s, once chosen, when a project that has its agents is opened instead", async (level, merge) => {
      await ready();
      Object.assign(app.state, { projects: [shop, garden] });
      radios().find((r) => r.value === level)!.click();
      press("Open Shop");
      await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("o"));
      expect(saves()).toEqual([{ ...LEVELS, autonomy: level, ask_before_merging_at: merge }]);
    });

    it("takes no answer from opening a project with the question untouched, and asks again", async () => {
      await ready();
      Object.assign(app.state, { projects: [garden] });
      press("Open Garden");
      await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("g"));
      expect(saves()).toEqual([]);
      await startSetup();
      expect(radios()).toHaveLength(3);
    });

    it("holds the other buttons while opening saves the answer, and says so when that fails", async () => {
      let fail!: (e: unknown) => void;
      await ready({ set_risk_levels: () => new Promise((_, no) => (fail = no)) });
      Object.assign(app.state, { projects: [shop, garden] });
      choose("intern");
      press("Open Shop");
      await vi.waitFor(() => expect(saves()).toHaveLength(1));
      const off = [...setupView().querySelectorAll<HTMLButtonElement>(".actions button")].map((b) => [b.textContent, b.disabled]);
      expect(off).toEqual([["Open Shop", true], ["Start agents in Garden", true], ["Skip", true]]);
      fail({ kind: "failed", message: "disk full" });
      await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalledWith(expect.stringContaining("Yoke didn't save how much your agents may do without asking.")));
      expect(app.select).toHaveBeenCalledWith("o");
    });

    it("doesn't ask where no agents are left to start", async () => {
      await ready();
      Object.assign(app.state, { projects: [{ ...garden, kitchen: { host: "local", name: "garden" } }] });
      expect(radios()).toEqual([]);
    });

    it.each([["give_own_team", false], ["get_settings", false], ["get_settings", true]])("saves and says nothing on Skip while %s is under way, failing: %s", async (held, fails) => {
      await ready();
      Object.assign(app.state, { projects: [garden] });
      choose("senior");
      let go!: () => void;
      const answered = new Promise<void>((r) => (go = r));
      const was = app.call.getMockImplementation()!;
      app.call.mockClear().mockImplementation(async (cmd: string) => {
        if (cmd === held) await answered;
        if (cmd === held && fails) throw { kind: "failed", message: "unreadable" };
        return was(cmd);
      });
      press("Start agents in Garden");
      await vi.waitFor(() => expect(app.call.mock.calls.filter(([cmd]) => cmd === held)).toHaveLength(1));
      expect(setupView().querySelector<HTMLFieldSetElement>(".setup-autonomy")!.disabled).toBe(true);
      press("Skip");
      go();
      await vi.waitFor(() => expect(app.loadProjects).toHaveBeenCalled());
      expect(saves()).toEqual([]);
      expect(app.showNotice).not.toHaveBeenCalled();
    });

    it("saves nothing when the project couldn't be opened, and keeps the pick for the next try", async () => {
      await ready({ setup_open: () => { throw { kind: "failed", message: "no such folder" }; } });
      choose("senior");
      press(OPEN);
      await vi.waitFor(() => expect(plain()).toContain("Yoke couldn't open that folder."));
      expect(saves()).toEqual([]);
      expect(radios().filter((r) => r.checked).map((r) => r.value)).toEqual(["senior"]);
    });

    it("says so when the answer couldn't be saved, with the project open", async () => {
      await ready({ set_risk_levels: () => { throw { kind: "failed", message: "disk full" }; } });
      choose("intern");
      press(OPEN);
      await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalledWith("Yoke didn't save how much your agents may do without asking. Try again, and use Report a problem if it keeps happening. The setting stays as it was: change it in Settings, under Autonomy."));
      expect(app.select).toHaveBeenCalledWith("p1");
    });

    it.each([
      ["a level was already chosen", { risk_levels: { ...LEVELS, autonomy: "yolo", ask_before_merging_at: "very-high" } }],
      ["the saved levels can't be read", { risk_levels: LEVELS, risk_levels_error: "unreadable" }],
    ])("doesn't ask when %s", async (_, settings) => {
      await ready({ get_settings: () => settings });
      expect(radios()).toEqual([]);
      press(OPEN);
      await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("p1"));
      expect(saves()).toEqual([]);
    });

    it.each(["senior", "teammate"])("leaves a level chosen elsewhere since it asked, and says so when %s is picked", async (level) => {
      let saved: object = LEVELS;
      await ready({ get_settings: () => ({ risk_levels: saved }) });
      choose(level);
      saved = { ...LEVELS, autonomy: "yolo", ask_before_merging_at: "very-high" };
      press(OPEN);
      await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalledWith(expect.stringContaining("Yoke didn't save how much your agents may do without asking: A level was chosen in Settings since setup asked. The setting stays as it was")));
      expect(saves()).toEqual([]);
    });
  });
});
