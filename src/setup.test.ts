// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), loadProjects: vi.fn(), recheckAgentless: vi.fn(), select: vi.fn(), setMode: vi.fn(), state: { setup: true as boolean, projects: [] as unknown[], status: new Map<string, unknown>() } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });

const { installAll, resumeSetup, setupView, startSetup } = await import("./setup");

const steps = (done: Record<string, boolean>) =>
  ["kitchen", "bd", "claude", "tmux", "sign_in"].map((id) => ({ id, done: !!done[id], detail: done[id] ? `/x/${id}` : "not installed" }));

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
    expect(setupView().textContent).toContain("Swarm engine: SHA256SUMS isn't signed");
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
    expect(setupView().textContent).toContain("Couldn't check the steps: timed out");
    app.call.mockResolvedValue(steps({}));
    [...setupView().querySelectorAll("button")].find((b) => b.textContent === "Check again")!.click();
    await vi.waitFor(() => expect(setupView().textContent).not.toContain("Couldn't check"));
  });

  const press = (name: string) => [...setupView().querySelectorAll("button")].find((b) => b.textContent === name)!.click();

  it("says a project needs no agents, and makes one without installing or signing in to anything", async () => {
    app.call.mockReset().mockResolvedValue(steps({}));
    await startSetup();
    const text = setupView().textContent;
    expect(text).toContain("You don't need agents to make a project.");
    for (const kind of ["Claude leads", "Codex joins after that", "Grok can't be added yet"]) expect(text).toContain(kind);
    press("Make a project");
    expect(app.setMode).toHaveBeenCalledWith({ kind: "add" });
    expect(app.state.setup).toBe(false);
    expect(stored.has("yoke.setupPending")).toBe(false);
    expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["setup_status"]);
  });

  it("starts agents in the projects made without them once this Mac has what they need", async () => {
    const garden = { id: "g", name: "Garden", folder: "/garden", kitchen: { host: "local", name: "" } };
    Object.assign(app.state, { projects: [garden], status: new Map([["g", { kitchen_id: "", agents: [] }]]) });
    app.call.mockResolvedValue(steps({}));
    await startSetup();
    expect(setupView().textContent).not.toContain("Start agents in Garden");
    app.call.mockResolvedValue(steps({ kitchen: true, bd: true, claude: true, tmux: true, sign_in: true }));
    await startSetup();
    app.loadProjects.mockClear();
    app.recheckAgentless.mockClear();
    press("Start agents in Garden");
    expect(app.recheckAgentless).toHaveBeenCalledBefore(app.loadProjects);
    expect(app.loadProjects).toHaveBeenCalledOnce();
    Object.assign(app.state, { projects: [], status: new Map() });
  });
});
