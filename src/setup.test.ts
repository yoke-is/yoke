// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), loadProjects: vi.fn(), select: vi.fn(), showNotice: vi.fn(), state: { setup: true as boolean } }));
vi.mock("./app", () => app);
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });

const { installAll, resumeSetup, setupView, startSetup } = await import("./setup");

const steps = (done: Record<string, boolean>) =>
  ["kitchen", "bd", "claude", "tmux", "sign_in"].map((id) => ({ id, done: !!done[id], detail: done[id] ? `/x/${id}` : "not installed" }));

/** What the screen says with Details closed. */
const plain = () => {
  const view = setupView().cloneNode(true) as HTMLElement;
  view.querySelector("details")?.remove();
  return view.textContent!;
};
const main = () => [...setupView().querySelectorAll(".btn")].map((b) => b.textContent);
const press = (label: string) => [...setupView().querySelectorAll("button")].find((b) => b.textContent === label)!.click();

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
    expect(plain()).toContain("Try again. If it stops again, open Details to see why and what it needs.");
    expect(plain()).not.toContain("SHA256SUMS");
    expect(setupView().querySelector("details")!.textContent).toContain("Swarm engine: SHA256SUMS isn't signed");
    expect(main()).toEqual(["Try again"]);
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
    expect(setupView().querySelector("details")!.textContent).toContain("timed out");
    expect(main()).toEqual(["Check again"]);
    app.call.mockResolvedValue(steps({}));
    [...setupView().querySelectorAll("button")].find((b) => b.textContent === "Check again")!.click();
    await vi.waitFor(() => expect(setupView().textContent).not.toContain("couldn't check"));
  });

  it("shows one sentence, one main button and the progress; tools, paths and storage are only under Details", async () => {
    const shown = async (done: Record<string, boolean>) => {
      app.call.mockResolvedValue(steps(done));
      await startSetup();
      expect(plain()).not.toMatch(/swarm runtime|tmux|bd|beads|\/x\/|~\/|not installed|Claude Code|Postgres/i);
      const view = setupView();
      const outside = [...view.querySelectorAll("select, .setup-steps")].filter((e) => !e.closest("details"));
      expect(outside).toEqual([]);
      expect(view.querySelector("details")!.open).toBe(false);
      // Before main() draws again: the storage choices are one element, which each redraw moves.
      const pickers = view.querySelectorAll("details select").length;
      return { say: view.querySelector(".setup-say")!.textContent, main: main(), count: view.querySelector(".setup-progress")?.textContent, fold: view.querySelector("summary")!.textContent, pickers };
    };
    expect(await shown({})).toEqual({ say: "Yoke adds everything its agents need to this Mac, with nothing for you to choose.", main: ["Set up this Mac"], count: "0 of 5 steps done", fold: "Details", pickers: 0 });
    const tools = { kitchen: true, bd: true, claude: true, tmux: true };
    expect(await shown(tools)).toEqual({ say: "Almost there: sign in to Claude.", main: ["Sign in to Claude"], count: "4 of 5 steps done", fold: "Details", pickers: 0 });
    expect(await shown({ ...tools, sign_in: true })).toEqual({ say: "This Mac is ready. Choose the folder for your first project.", main: ["Choose a folder and open its lead agent…"], count: undefined, fold: "I'm technical, let me decide", pickers: 4 });
  });

  it("says it couldn't check the sign-in, not that there is none, and lets someone who is signed in go on", async () => {
    const tools = { kitchen: true, bd: true, claude: true, tmux: true };
    app.call.mockResolvedValue(steps(tools).map((s) => (s.id === "sign_in" ? { ...s, unchecked: true, detail: "couldn't check: timed out" } : s)));
    await startSetup();
    expect(setupView().querySelector(".setup-say")!.textContent).toBe("Yoke couldn't check whether you're signed in to Claude. If you are, choose the folder for your first project.");
    expect(main()).toEqual(["Choose a folder and open its lead agent…"]);
    expect([...setupView().querySelectorAll(".actions .link")].map((b) => b.textContent)).toEqual(["Check again", "Sign in to Claude", "Skip"]);
    expect(plain()).not.toContain("timed out");
    expect(setupView().querySelector("details")!.textContent).toContain("couldn't check: timed out");
    expect(setupView().querySelector("summary")!.textContent).toBe("I'm technical, let me decide");
    app.call.mockClear();
    app.call.mockRejectedValueOnce({ kind: "failed", message: "no Terminal" });
    press("Sign in to Claude");
    expect(app.call).toHaveBeenCalledWith("setup_install", { step: "sign_in" });
    await vi.waitFor(() => expect(setupView().querySelector<HTMLButtonElement>(".btn")!.disabled).toBe(false));
    expect(plain()).toContain("open Details to see why");
    expect(setupView().querySelector("summary")!.textContent).toBe("Details");
    expect(setupView().querySelector("details")!.textContent).toContain("no Terminal");
  });

  it("keeps Details open across a redraw, and opens the project with the storage nobody changed", async () => {
    app.call.mockImplementation(async (cmd: string) => (cmd === "setup_status" ? steps({ kitchen: true, bd: true, claude: true, tmux: true, sign_in: true }) : { id: "p1" }));
    await startSetup();
    const fold = setupView().querySelector("details")!;
    fold.open = true;
    fold.dispatchEvent(new Event("toggle"));
    expect(setupView().querySelector("details")!.open).toBe(true);
    dialog.open.mockResolvedValue("/x/shop");
    press("Choose a folder and open its lead agent…");
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("setup_open", { folder: "/x/shop", storage: { tasks: "beads", memories: "beads", chat: "jsonl", credentials: {} } }));
    await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("p1"));
    app.state.setup = true;
    expect(setupView().querySelector("details")!.open).toBe(false);
  });

  it("opens Details when a storage choice in it still needs something", async () => {
    app.call.mockResolvedValue(steps({ kitchen: true, bd: true, claude: true, tmux: true, sign_in: true }));
    await startSetup();
    const tasks = setupView().querySelector<HTMLSelectElement>("select[name=tasks]")!;
    tasks.value = "postgres";
    tasks.dispatchEvent(new Event("change", { bubbles: true }));
    press("Choose a folder and open its lead agent…");
    expect(plain()).toContain("Enter a Postgres connection URL.");
    expect(setupView().querySelector("details")!.open).toBe(true);
  });

  describe("how much agents may do without asking", () => {
    const LEVELS = { low: "Copy", medium: "Features", high: "Data", very_high: "Loss", ask_before_merging_at: "medium" };
    const OPEN = "Choose a folder and open its lead agent…";
    /** A Mac with every step done; `on` answers a command its own way. */
    async function ready(on: Record<string, () => unknown> = {}, done: Record<string, boolean> = { kitchen: true, bd: true, claude: true, tmux: true, sign_in: true }) {
      press("Skip"); // What an earlier test left on the form.
      stored.clear();
      vi.clearAllMocks();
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

    it("saves nothing when the default is kept, and no update asks again", async () => {
      await ready();
      press(OPEN);
      await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("p1"));
      expect(saves()).toEqual([]);
      expect(stored.has("yoke.autonomy-review.shown")).toBe(true);
    });

    it.each([
      ["intern", "low", "low"],
      ["senior", "high", "very-high"],
    ])("saves %s with that level's own thresholds, once the first project is open", async (level, merge, act) => {
      await ready();
      choose(level);
      press(OPEN);
      await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("p1"));
      expect(saves()).toEqual([{ ...LEVELS, autonomy: level, ask_before_merging_at: merge, ask_before_acting_at: act, automatic_deploys: false }]);
      const order = app.call.mock.calls.map(([cmd]) => cmd);
      expect(order.indexOf("set_risk_levels")).toBeGreaterThan(order.indexOf("setup_open"));
    });

    it("saves nothing on Skip, whatever was picked", async () => {
      await ready();
      choose("senior");
      press("Skip");
      expect(saves()).toEqual([]);
      expect(stored.has("yoke.autonomy-review.shown")).toBe(false);
    });

    it.each(["setup_open", "get_settings"])("saves nothing on Skip while %s is under way", async (held) => {
      await ready();
      choose("senior");
      let go!: () => void;
      const answered = new Promise<void>((r) => (go = r));
      const was = app.call.getMockImplementation()!;
      app.call.mockImplementation(async (cmd: string) => {
        if (cmd === held) await answered;
        return was(cmd);
      });
      press(OPEN);
      await vi.waitFor(() => expect(app.call.mock.calls.filter(([cmd]) => cmd === held)).toHaveLength(held === "get_settings" ? 2 : 1));
      expect(setupView().querySelector<HTMLFieldSetElement>(".setup-autonomy")!.disabled).toBe(true);
      press("Skip");
      go();
      await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("p1"));
      expect(saves()).toEqual([]);
      expect(stored.has("yoke.autonomy-review.shown")).toBe(false);
    });

    it("saves nothing when the project couldn't be opened, and keeps the pick for the next try", async () => {
      await ready({ setup_open: () => { throw { kind: "failed", message: "no such folder" }; } });
      choose("senior");
      press(OPEN);
      await vi.waitFor(() => expect(plain()).toContain("no such folder"));
      expect(saves()).toEqual([]);
      expect(radios().filter((r) => r.checked).map((r) => r.value)).toEqual(["senior"]);
    });

    it("says so when the answer couldn't be saved, with the project open", async () => {
      await ready({ set_risk_levels: () => { throw { kind: "failed", message: "disk full" }; } });
      choose("intern");
      press(OPEN);
      await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalledWith("Yoke didn't save how much your agents may do without asking, so the setting stays as it was. Change it in Settings, under Autonomy. (disk full)"));
      expect(app.select).toHaveBeenCalledWith("p1");
      expect(stored.has("yoke.autonomy-review.shown")).toBe(false);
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
      await vi.waitFor(() => expect(app.showNotice).toHaveBeenCalledWith(expect.stringContaining("the setting stays as it was. Change it in Settings, under Autonomy. (A level was chosen there since setup asked.)")));
      expect(saves()).toEqual([]);
    });
  });
});
