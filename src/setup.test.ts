// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), loadProjects: vi.fn(), select: vi.fn(), state: { setup: true as boolean } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });

const { installAll, refreshSetup, resumeSetup, setupView, startSetup } = await import("./setup");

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

  it("says in plain words what each part is for, whether it is ready, and what adds it", async () => {
    app.call.mockResolvedValue(steps({ kitchen: true, bd: true }));
    await startSetup();
    const view = setupView();
    expect(view.querySelector(".first-run-say")!.textContent).toBe("Five parts, each with one job. Two are already on this Mac.");
    const rows = [...view.querySelectorAll("li")].map((li) => [li.querySelector("h2")!.textContent, li.querySelector("p")!.textContent, li.lastElementChild!.getAttribute("aria-label") ?? li.lastElementChild!.textContent]);
    expect(rows).toEqual([
      ["Your agents", "The ones who do the work: they read, write and run things in your folder.", "Install Claude Code"],
      ["The engine", "Starts your agents, and lets many of them work at once.", "Ready"],
      ["The task list", "One list your agents share, so each knows what to do next.", "Ready"],
      ["A place to work", "Keeps each agent running in the background, out of your way.", "Use Yoke's tmux"],
      ["Your Claude account", "Lets your agents work, under your own Claude account.", "Sign in…"],
    ]);
  });

  it("says a sign-in couldn't be checked, and shows no file paths", async () => {
    app.call.mockResolvedValue(steps({ bd: true }).map((s) => (s.id === "sign_in" ? { ...s, detail: "couldn't check: /x/claude: timed out after 20s" } : s)));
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
    await vi.waitFor(() => expect(document.querySelector(".first-run-card > .error")?.textContent).toBe("tmux: offline"));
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
});
