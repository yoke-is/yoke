// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), loadProjects: vi.fn(), select: vi.fn(), state: { setup: true as boolean } }));
vi.mock("./app", () => app);
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });

const { installAll, refreshSetup, resumeSetup, setupView, startSetup } = await import("./setup");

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
    expect(await shown(tools)).toEqual({ say: "Yoke's agents run on your own Claude plan, so sign in to Claude: a Terminal window opens, then Claude's sign-in page in your browser.", main: ["Sign in to Claude"], count: "4 of 5 steps done", fold: "Details", pickers: 0 });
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

  describe("the Claude sign-in", () => {
    const tools = { kitchen: true, bd: true, claude: true, tmux: true };
    let answers: (string | Error)[] = [], signedIn = false;
    const asked = () => app.call.mock.calls.filter(([c]) => c === "setup_sign_in_state").length;
    const say = () => setupView().querySelector(".setup-say")!.textContent;
    const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    beforeEach(async () => {
      vi.useFakeTimers();
      answers = [];
      signedIn = false;
      app.call.mockReset();
      app.call.mockImplementation(async (cmd: string) => {
        if (cmd === "setup_status") return steps({ ...tools, sign_in: signedIn });
        if (cmd !== "setup_sign_in_state") return null;
        const answer = answers.shift() ?? "waiting";
        if (answer instanceof Error) throw answer;
        signedIn = answer === "signed_in";
        return answer;
      });
      app.state.setup = true;
      await startSetup();
      press("Sign in to Claude");
      await later(0);
    });
    afterEach(() => vi.useRealTimers());

    it("is noticed once finished, and the next step shows with nothing pressed", async () => {
      expect(say()).toBe("Finish signing in to Claude in your browser. Yoke carries on by itself when you're done.");
      expect([...setupView().querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Check again");
      answers = ["waiting", new Error("busy"), "signed_in"];
      await later(4_000);
      expect(say()).toContain("carries on by itself");
      await later(2_000);
      expect(say()).toBe("This Mac is ready. Choose the folder for your first project.");
      await later(60_000);
      expect(asked()).toBe(3);
    });

    it("says it didn't finish when it was closed, and can be tried again", async () => {
      answers = ["ended"];
      await later(2_000);
      expect(plain()).toContain("You aren't signed in to Claude yet: the sign-in was closed or didn't finish.");
      expect(main()).toEqual(["Try again"]);
      press("Try again");
      answers = ["signed_in"];
      await later(0);
      expect(plain()).not.toContain("didn't finish");
      await later(2_000);
      expect(say()).toContain("This Mac is ready.");
    });

    it("is waited for, not passed over, when whether Claude is signed in couldn't be checked", async () => {
      app.call.mockImplementation(async (cmd: string) => (cmd === "setup_status" ? steps(tools).map((s) => ({ ...s, unchecked: s.id === "sign_in" })) : cmd === "setup_sign_in_state" ? "ended" : null));
      await startSetup();
      expect(main()).toEqual(["Choose a folder and open its lead agent…"]);
      press("Sign in to Claude");
      await later(0);
      expect(main()).toEqual(["Open the sign-in again"]);
      await later(2_000);
      expect(say()).toContain("Yoke couldn't check whether you're signed in to Claude.");
      expect(plain()).not.toContain("You aren't signed in");
    });

    it("no longer says it didn't finish once it is finished late", async () => {
      answers = ["ended"];
      await later(2_000);
      expect(plain()).toContain("You aren't signed in to Claude yet");
      signedIn = true;
      await refreshSetup();
      expect(say()).toContain("This Mac is ready.");
      expect(plain()).not.toContain("You aren't signed in");
    });

    it("doesn't say they aren't signed in when a later check can't tell", async () => {
      answers = ["ended"];
      await later(2_000);
      app.call.mockResolvedValue(steps(tools).map((s) => ({ ...s, unchecked: s.id === "sign_in" })));
      await refreshSetup();
      expect(say()).toContain("Yoke couldn't check whether you're signed in to Claude.");
      expect(plain()).not.toContain("You aren't signed in");
    });

    it("is waited for once, however often it is opened", async () => {
      press("Open the sign-in again");
      await later(2_000);
      expect(asked()).toBe(1);
    });

    it("isn't asked about after setup is skipped, or for good when it's left alone", async () => {
      press("Skip");
      await later(60_000);
      expect(asked()).toBe(0);
      app.state.setup = true;
      await startSetup();
      press("Sign in to Claude");
      await later(16 * 60_000);
      expect(plain()).toContain("You aren't signed in to Claude yet");
      const before = asked();
      await later(60_000);
      expect(asked()).toBe(before);
    });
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
});
