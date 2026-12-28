// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), addProject: vi.fn(), state: { setup: true as boolean } }));
vi.mock("./app", () => app);
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });

const { keepingFocus } = await import("./dom");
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
    // Every tool there: still shown, to make a first project.
    expect(setupView().textContent).toContain("Create project");
  });

  it("comes back at launch only while unfinished, until a project is added or it is skipped", async () => {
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
    expect(await shown({ ...tools, sign_in: true })).toEqual({ say: "This Mac is ready. Name your first project.", main: ["Create project"], count: undefined, fold: "I'm technical, let me decide", pickers: 4 });
  });

  it("says it couldn't check the sign-in, not that there is none, and lets someone who is signed in go on", async () => {
    const tools = { kitchen: true, bd: true, claude: true, tmux: true };
    app.call.mockResolvedValue(steps(tools).map((s) => (s.id === "sign_in" ? { ...s, unchecked: true, detail: "couldn't check: timed out" } : s)));
    await startSetup();
    expect(setupView().querySelector(".setup-say")!.textContent).toBe("Yoke couldn't check whether you're signed in to Claude. If you are, name your first project.");
    expect(main()).toEqual(["Create project"]);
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
    app.call.mockImplementation(async (cmd: string) => (cmd === "setup_status" ? steps({ kitchen: true, bd: true, claude: true, tmux: true, sign_in: true }) : null));
    await startSetup();
    const fold = setupView().querySelector("details")!;
    fold.open = true;
    fold.dispatchEvent(new Event("toggle"));
    expect(setupView().querySelector("details")!.open).toBe(true);
    dialog.open.mockResolvedValue("/x/shop");
    app.addProject.mockResolvedValue(null);
    document.body.replaceChildren(setupView());
    document.querySelector<HTMLButtonElement>(".first-project-folder")!.click();
    await vi.waitFor(() => expect(app.addProject.mock.lastCall?.[0]).toEqual({ name: "shop", folder: "/x/shop", host: "local", kitchen: "", storage: { tasks: "beads", memories: "beads", chat: "jsonl", credentials: {} } }));
    await vi.waitFor(() => expect(app.state.setup).toBe(false));
    app.state.setup = true;
    expect(setupView().querySelector("details")!.open).toBe(false);
  });

  it("opens Details when a storage choice in it still needs something", async () => {
    app.call.mockResolvedValue(steps({ kitchen: true, bd: true, claude: true, tmux: true, sign_in: true }));
    await startSetup();
    const tasks = setupView().querySelector<HTMLSelectElement>("select[name=tasks]")!;
    tasks.value = "postgres";
    tasks.dispatchEvent(new Event("change", { bubbles: true }));
    press("Use a folder I already have…");
    expect(plain()).toContain("Enter a Postgres connection URL.");
    expect(setupView().querySelector("details")!.open).toBe(true);
  });
});

describe("the first project", () => {
  // As the app draws it.
  const draw = () => keepingFocus(() => document.body.replaceChildren(setupView()));
  const field = () => document.querySelector<HTMLInputElement>("[name=project-name]")!;
  const press = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  const local = { host: "local", kitchen: "", storage: expect.objectContaining({ tasks: "beads" }) };

  beforeEach(async () => {
    stored.clear();
    for (const f of [app.addProject, dialog.open]) f.mockReset();
    app.addProject.mockResolvedValue(null);
    app.render.mockImplementation(draw);
    app.call.mockResolvedValue(steps({ kitchen: true, bd: true, claude: true, tmux: true, sign_in: true }));
    document.body.replaceChildren();
    await startSetup();
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Skip")!.click();
    await startSetup();
  });

  it("is made in a new folder from its name alone, with no folder window, and setup is over", async () => {
    field().value = " Garden plan ";
    press("Create project");
    press("Creating…"); // A second press adds nothing.
    await vi.waitFor(() => expect(app.state.setup).toBe(false));
    expect(app.addProject.mock.calls.map((c) => c[0])).toEqual([{ ...local, name: "Garden plan", folder: "" }]);
    expect(dialog.open).not.toHaveBeenCalled();
    expect(stored.get("yoke.setupPending")).toBeUndefined();
  });

  it("asks for a name, filling none in, and adds nothing without one", () => {
    expect(field().value).toBe("");
    press("Create project");
    expect(document.querySelector(".error")!.textContent).toBe("Give the project a name.");
    expect(app.addProject).not.toHaveBeenCalled();
  });

  it("can use a folder the person has, called what they typed or else by the folder's name", async () => {
    expect(document.querySelector(".first-project-existing")!.textContent).toContain("agents can read, change and run anything in it");
    app.addProject.mockResolvedValue({ kind: "failed", message: "no" });
    dialog.open.mockResolvedValue("/Users/me/work/shop-app");
    press("Use a folder I already have…");
    await vi.waitFor(() => expect(app.addProject).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(field().readOnly).toBe(false));
    field().value = "Shop";
    press("Use a folder I already have…");
    await vi.waitFor(() => expect(app.addProject).toHaveBeenCalledTimes(2));
    expect(app.addProject.mock.calls.map((c) => [c[0].name, c[0].folder])).toEqual([["shop-app", "/Users/me/work/shop-app"], ["Shop", "/Users/me/work/shop-app"]]);
  });

  it("adds nothing when the folder window is closed, or setup was skipped behind it", async () => {
    dialog.open.mockResolvedValueOnce(null);
    press("Use a folder I already have…");
    let pick!: (v: string) => void;
    dialog.open.mockReturnValueOnce(new Promise((r) => (pick = r)));
    press("Use a folder I already have…");
    document.body.replaceChildren();
    pick("/Users/me/work/shop-app");
    await new Promise((r) => setTimeout(r));
    expect(app.addProject).not.toHaveBeenCalled();
  });

  it("says what the chosen storage still needs before the folder window opens, and before it makes a folder", async () => {
    const chat = document.querySelector<HTMLSelectElement>(".project-storage select[name=chat]")!;
    chat.value = "webdav";
    chat.dispatchEvent(new Event("change", { bubbles: true }));
    field().value = "Garden";
    for (const label of ["Use a folder I already have…", "Create project"]) {
      press(label);
      await vi.waitFor(() => expect(document.querySelector(".error")?.textContent).toContain("Enter a private WebDAV HTTPS folder"));
    }
    expect(dialog.open).not.toHaveBeenCalled();
    expect(app.addProject).not.toHaveBeenCalled();
  });

  it("stays, with the name typed, when it couldn't be made, and says why", async () => {
    app.addProject.mockResolvedValue({ kind: "failed", message: "Couldn't make a folder for it in ~/Projects. Use an existing folder instead." });
    field().value = "Garden";
    press("Create project");
    await vi.waitFor(() => expect(document.querySelector(".error")?.textContent).toContain("Couldn't make a folder for it in ~/Projects."));
    expect([app.state.setup, stored.get("yoke.setupPending"), field().value]).toEqual([true, "1", "Garden"]);
  });

  it.each(["Create project", "Use a folder I already have…"])("gives %s the keyboard back when the add fails", async (label) => {
    app.addProject.mockResolvedValue({ kind: "failed", message: "no" });
    dialog.open.mockResolvedValue("/Users/me/work/shop-app");
    field().value = "Garden";
    const pressed = [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;
    pressed.focus();
    pressed.click();
    await vi.waitFor(() => expect(document.querySelector(".error")).not.toBeNull());
    expect(document.activeElement?.textContent).toBe(label);
  });
});
