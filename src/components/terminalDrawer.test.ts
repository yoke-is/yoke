// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const showNotice = vi.fn();
const app = { call, render: vi.fn(), showNotice, state: { role: "host" as string } };
vi.mock("../app", () => app);

// The shell's events, as the backend emits them.
let emitTerm: ((e: { payload: unknown }) => void) | null = null;
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, fn: (e: { payload: unknown }) => void) => {
    emitTerm = fn;
    return () => {};
  }),
}));

// xterm.js draws on a canvas happy-dom doesn't have: a stand-in that keeps what it was given.
class FakeTerminal {
  static made: FakeTerminal[] = [];
  cols = 100;
  rows = 20;
  written = "";
  data: ((d: string) => void)[] = [];
  constructor() {
    FakeTerminal.made.push(this);
  }
  selection = "";
  keyHandler: ((e: KeyboardEvent) => boolean) | undefined;
  attachCustomKeyEventHandler(handler: (e: KeyboardEvent) => boolean) { this.keyHandler = handler; }
  getSelection() { return this.selection; }
  hasSelection() { return this.selection.length > 0; }
  loadAddon() {}
  open() {}
  write(s: string) {
    this.written += s;
  }
  onData(f: (d: string) => void) {
    this.data.push(f);
  }
  onResize() {}
  modes = { bracketedPasteMode: false };
  pasted: string[] = [];
  paste(t: string) {
    this.pasted.push(t);
  }
  focused = 0;
  focus() {
    this.focused++;
  }
  dispose() {}
  type(d: string) {
    this.data.forEach((f) => f(d));
  }
}
vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

const here = { id: "A", name: "Yoke", folder: "/Users/me/yoke", kitchen: { host: "local", name: "yoke" } };
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const opened = () => call.mock.calls.filter(([c]) => c === "terminal_open");
const writes = () => call.mock.calls.filter(([c]) => c === "terminal_write").map(([, a]) => a);

describe("terminal drawer", () => {
  let td: typeof import("./terminalDrawer");
  let nextId = 7;

  beforeEach(async () => {
    vi.resetModules();
    FakeTerminal.made = [];
    emitTerm = null;
    app.state.role = "host";
    call.mockReset();
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "terminal_open") {
        const id = nextId++;
        // A real shell prints its prompt before the drawer has the session's id.
        emitTerm?.({ payload: { kind: "output", id, data: "me@mac yoke % " } });
        return id;
      }
      return null;
    });
    td = await import("./terminalDrawer");
    // Drawing again puts the drawer on the page, as the app's render does.
    app.render.mockImplementation(() => {
      const d = td.terminalDrawer(here as never);
      document.body.replaceChildren(...(d ? [d] : []));
    });
  });
  afterEach(() => {
    td.resetTerminalDrawer();
    document.body.replaceChildren();
  });

  it("opens the person's shell in the project's folder, at the drawer's size, from the composer icon", async () => {
    const icon = td.terminalIcon(() => here as never);
    expect(icon.getAttribute("aria-label")).toBe("Terminal");
    icon.click();
    await flush();
    expect(document.querySelector(".term-drawer")).not.toBeNull();
    expect(opened()).toEqual([["terminal_open", { folder: "/Users/me/yoke", cols: 100, rows: 20 }]]);
    expect(document.querySelector(".term-tab.on")!.textContent).toBe("Yoke");
    expect(FakeTerminal.made[0].written).toContain("me@mac yoke % ");
    td.syncTerminalIcon(icon, here as never);
    expect(icon.getAttribute("aria-pressed")).toBe("true");
    // Typing goes straight to the shell.
    expect(FakeTerminal.made[0].focused).toBeGreaterThan(0);
  });

  it("copies selected terminal text with Cmd-C without sending an interrupt to the shell", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    td.toggleTerminal(here as never);
    await flush();
    const term = FakeTerminal.made[0];
    term.selection = "selected output";
    const copy = new KeyboardEvent("keydown", { key: "c", metaKey: true, cancelable: true });
    expect(term.keyHandler?.(copy)).toBe(false);
    await flush();
    expect(writeText).toHaveBeenCalledWith("selected output");
    expect(copy.defaultPrevented).toBe(true);
    expect(writes()).toEqual([]);
    expect(term.keyHandler?.(new KeyboardEvent("keydown", { key: "c", ctrlKey: true }))).toBe(true);
    writeText.mockRejectedValueOnce(new Error("denied"));
    term.keyHandler?.(new KeyboardEvent("keydown", { key: "c", metaKey: true }));
    await flush();
    expect(document.querySelector(".term-note")?.textContent).toBe("Copy failed. Select the text and try again.");
    expect(writes()).toEqual([]);
    term.selection = "";
    expect(term.keyHandler?.(new KeyboardEvent("keydown", { key: "c", metaKey: true }))).toBe(true);
  });

  it("keeps the keyboard in the shell when the window is drawn again", async () => {
    td.toggleTerminal(here as never);
    await flush();
    const t = FakeTerminal.made[0];
    // xterm types through a hidden textarea; stand it in, focused, as a person typing would.
    const area = document.createElement("textarea");
    document.querySelector(".term-host")!.append(area);
    area.focus();
    const before = t.focused;
    app.render();
    await flush();
    expect(t.focused).toBe(before + 1);
    // Not while the person is elsewhere (writing in the composer, say).
    area.blur();
    app.render();
    await flush();
    expect(t.focused).toBe(before + 1);
  });

  /** Hold `terminal_open` until the returned function is called with the session's id. */
  function holdOpen(): (id: number) => void {
    let started = (_: number) => {};
    const before = call.getMockImplementation()!;
    call.mockImplementation(async (cmd: string, a: unknown) => {
      if (cmd !== "terminal_open") return before(cmd, a);
      return new Promise((r) => (started = r));
    });
    return (id) => started(id);
  }

  it("gives the shell the drawer's size when it changed while the shell was starting", async () => {
    const started = holdOpen();
    td.toggleTerminal(here as never);
    await flush();
    FakeTerminal.made[0].cols = 120;
    FakeTerminal.made[0].rows = 30;
    started(9);
    await flush();
    expect(call.mock.calls.filter(([c]) => c === "terminal_resize")).toEqual([["terminal_resize", { id: 9, cols: 120, rows: 30 }]]);
  });

  it("sends no resize when the size didn't change", async () => {
    td.toggleTerminal(here as never);
    await flush();
    expect(call.mock.calls.filter(([c]) => c === "terminal_resize")).toEqual([]);
  });

  it("ends a shell whose tab closed while it was starting", async () => {
    const started = holdOpen();
    td.toggleTerminal(here as never);
    await flush();
    document.querySelector<HTMLButtonElement>(".term-tab-x")!.click();
    emitTerm!({ payload: { kind: "output", id: 11, data: "early" } });
    started(11);
    await flush();
    expect(call.mock.calls.filter(([c]) => c === "terminal_close")).toEqual([["terminal_close", { id: 11 }]]);
    expect(FakeTerminal.made[0].written).toBe("");
  });

  it("shows nothing printed after the shell was said to have ended", async () => {
    td.toggleTerminal(here as never);
    await flush();
    const id = await call.mock.results[0].value;
    emitTerm!({ payload: { kind: "exit", id, code: 0 } });
    emitTerm!({ payload: { kind: "output", id, data: "stray" } });
    expect(FakeTerminal.made[0].written).not.toContain("stray");
  });

  it("hides on a second click and shows the same shell again on a third", async () => {
    const icon = td.terminalIcon(() => here as never);
    icon.click();
    await flush();
    icon.click();
    expect(document.querySelector(".term-drawer")).toBeNull();
    icon.click();
    await flush();
    expect(document.querySelector(".term-drawer")).not.toBeNull();
    expect(opened()).toHaveLength(1);
  });

  it("sends keystrokes to that shell one at a time, in the order typed", async () => {
    td.toggleTerminal(here as never);
    await flush();
    const id = await call.mock.results[0].value;
    // The first write is slow to land: the next must wait for it, never overtake it.
    let land = () => {};
    call.mockImplementationOnce(() => new Promise((r) => (land = () => r(null))));
    FakeTerminal.made[0].type("l");
    FakeTerminal.made[0].type("s");
    FakeTerminal.made[0].type("\r");
    await flush();
    expect(writes()).toEqual([{ id, data: "l" }]);
    land();
    await flush();
    expect(writes()).toEqual([
      { id, data: "l" },
      { id, data: "s" },
      { id, data: "\r" },
    ]);
  });

  describe("resizing", () => {
    const on = (el: Element | Window, type: string, y: number) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientY: y }));
    const height = () => document.querySelector<HTMLElement>(".term-drawer")!.style.height;
    const grip = () => document.querySelector<HTMLElement>(".term-grip")!;
    const press = (key: string) => grip().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    beforeEach(async () => {
      vi.stubGlobal("innerHeight", 900);
      td.toggleTerminal(here as never);
      await flush();
    });
    afterEach(() => vi.unstubAllGlobals());

    it("follows a drag of the bar or its top edge, within the window, until the press ends", () => {
      expect(height()).toBe("280px");
      for (const [part, end] of [[".term-spacer", "pointerup"], [".term-grip", "pointercancel"], [".term-head", "blur"]]) {
        const before = parseInt(height());
        on(document.querySelector(part)!, "pointerdown", 600);
        expect(document.body.classList.contains("resizing-rows"), part).toBe(true);
        on(window, "pointermove", 550);
        expect(height(), part).toBe(`${before + 50}px`);
        // A redraw mid-drag keeps it.
        app.render();
        expect(height(), part).toBe(`${before + 50}px`);
        window.dispatchEvent(new Event(end));
        expect(document.body.classList.contains("resizing-rows"), part).toBe(false);
        on(window, "pointermove", 100);
        expect(height(), end).toBe(`${before + 50}px`);
      }
      on(grip(), "pointerdown", 600);
      on(window, "pointermove", -5000);
      expect(height()).toBe("640px");
      on(window, "pointermove", 5000);
      expect(height()).toBe("120px");
      on(window, "pointerup", 5000);
    });

    it("keeps the height picked while the chat holds it lower, until a drag or key changes what shows", () => {
      const drawer = document.querySelector<HTMLElement>(".term-drawer")!;
      // A long draft leaves the drawer at most 200px.
      let room = 200;
      drawer.getBoundingClientRect = () => ({ height: Math.min(room, parseInt(drawer.style.height)) }) as DOMRect;
      press("ArrowUp");
      expect(height()).toBe("280px");
      for (const y of [600, 500]) {
        on(grip(), "pointerdown", 600);
        on(window, "pointermove", y);
        on(window, "pointerup", y);
        expect(height(), `moved to ${y}`).toBe("280px");
      }
      app.render();
      expect(height()).toBe("280px");
      press("ArrowDown");
      expect(height()).toBe("176px");
      room = 900;
      app.render();
      expect(height()).toBe("176px");
    });

    it("leaves a press on the bar's buttons to them", () => {
      for (const b of document.querySelectorAll(".term-head button")) {
        on(b, "pointerdown", 600);
        on(window, "pointermove", 500);
        expect(height(), b.className).toBe("280px");
        on(window, "pointerup", 500);
      }
    });

    it("moves with the arrow keys, and says its height", () => {
      expect(["aria-valuenow", "aria-valuemin", "aria-valuemax"].map((a) => grip().getAttribute(a))).toEqual(["280", "120", "640"]);
      press("ArrowUp");
      expect([height(), grip().getAttribute("aria-valuenow")]).toEqual(["304px", "304"]);
      press("ArrowDown");
      press("ArrowDown");
      expect([height(), grip().getAttribute("aria-valuenow")]).toEqual(["256px", "256"]);
    });
  });

  it("opens another tab with +, and closing tabs ends their shells and then the drawer", async () => {
    td.toggleTerminal(here as never);
    await flush();
    document.querySelector<HTMLButtonElement>(".term-new")!.click();
    await flush();
    expect([...document.querySelectorAll(".term-tab-name")].map((t) => t.textContent)).toEqual(["Yoke", "Yoke 2"]);
    const ids = await Promise.all(call.mock.results.filter((_, i) => call.mock.calls[i][0] === "terminal_open").map((r) => r.value));
    document.querySelectorAll<HTMLButtonElement>(".term-tab-x")[1].click();
    document.querySelector<HTMLButtonElement>(".term-tab-x")!.click();
    expect(call.mock.calls.filter(([c]) => c === "terminal_close").map(([, a]) => a.id)).toEqual([ids[1], ids[0]]);
    expect(document.querySelector(".term-drawer")).toBeNull();
  });

  it("says when the shell has ended, and stops sending it keys", async () => {
    td.toggleTerminal(here as never);
    await flush();
    const id = await call.mock.results[0].value;
    emitTerm!({ payload: { kind: "exit", id, code: 0 } });
    FakeTerminal.made[0].type("x");
    await flush();
    expect(writes()).toEqual([]);
    expect(FakeTerminal.made[0].written).toContain("This shell has ended.");
    expect(document.querySelector(".term-tab.on")!.textContent).toContain("(ended)");
  });

  it("keeps ⌘ and the talk key inside the drawer, so holding them there is never Push to talk", async () => {
    td.toggleTerminal(here as never);
    await flush();
    const heard = vi.fn();
    window.addEventListener("keydown", heard);
    try {
      document.querySelector(".term-body")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", bubbles: true }));
      // Fn, the default talk key, as the window replays it from the Mac (Fn← is Home in a shell).
      document.querySelector(".term-body")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Fn", code: "Fn", bubbles: true }));
      document.querySelector(".term-body")!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      expect(heard.mock.calls.map(([e]) => e.key)).toEqual(["a"]);
    } finally {
      window.removeEventListener("keydown", heard);
    }
  });

  describe("Run in terminal", () => {
    const run = async (block: string) => {
      const r = td.runInTerminal(here as never, block);
      await flush();
      return r;
    };

    it("opens the project's terminal, waits for its prompt, and pastes the command without Enter", async () => {
      const r = await run("$ npm test\n> passing\n");
      expect(await r).toEqual({ ok: true, text: "npm test" });
      const t = FakeTerminal.made[0];
      expect(t.pasted).toEqual(["npm test"]);
      // The person presses Return; nothing typed into the shell does.
      expect(writes().some((w) => /[\r\n]/.test(w.data))).toBe(false);
      expect(t.focused).toBeGreaterThan(0);
      expect(document.querySelector(".term-drawer")).not.toBeNull();
    });

    it("waits until the shell has printed its prompt before pasting", async () => {
      call.mockImplementation(async (cmd: string) => (cmd === "terminal_open" ? 21 : null));
      const r = td.runInTerminal(here as never, "ls");
      await new Promise((res) => setTimeout(res, 400));
      expect(FakeTerminal.made[0].pasted).toEqual([]);
      emitTerm!({ payload: { kind: "output", id: 21, data: "% " } });
      expect(await r).toEqual({ ok: true, text: "ls" });
      expect(FakeTerminal.made[0].pasted).toEqual(["ls"]);
    });

    it("pastes into the project's open terminal rather than opening another", async () => {
      td.toggleTerminal(here as never);
      await flush();
      await (await run("pwd"));
      expect(opened()).toHaveLength(1);
      expect(FakeTerminal.made[0].pasted).toEqual(["pwd"]);
    });

    it("runs each agent's attach line in a tab of its own, and pastes nothing more into it", async () => {
      td.toggleTerminal(here as never);
      await flush();
      expect((await td.attachInTerminal(here as never, "kitchen attach a", "a")).ok).toBe(true);
      // That tab now shows agent A, whose input box would take a paste as a message.
      FakeTerminal.made[1].modes.bracketedPasteMode = true;
      expect((await td.attachInTerminal(here as never, "kitchen attach b", "b")).ok).toBe(true);
      expect(opened()).toHaveLength(3);
      expect(writes().map((w) => w.data)).toEqual(["kitchen attach a\r", "kitchen attach b\r"]);
      expect(FakeTerminal.made.map((t) => t.pasted)).toEqual([[], [], []]);
      // A command block, with B's tab on screen, goes to the plain shell, and only as a paste.
      expect((await (await run("pwd"))).ok).toBe(true);
      expect(FakeTerminal.made.map((t) => t.pasted)).toEqual([["pwd"], [], []]);
      expect(writes()).toHaveLength(2);
      expect(opened()).toHaveLength(3);
    });

    it("attaches immediately in a new agent-named tab without changing ordinary command pastes", async () => {
      const result = await td.attachInTerminal(here as never, "kitchen attach cx-d", "cx-d");
      expect(result.ok).toBe(true);
      expect(writes()).toEqual([{ id: expect.any(Number), data: "kitchen attach cx-d\r" }]);
      expect(document.querySelector(".term-tab.on")!.textContent).toBe("cx-d");
      expect(FakeTerminal.made[0].pasted).toEqual([]);
      expect(document.querySelector(".term-note")!.textContent).not.toContain("Press Return");
      await run("pwd");
      expect(opened()).toHaveLength(2);
      expect(FakeTerminal.made[1].pasted).toEqual(["pwd"]);
      expect(writes()).toHaveLength(1);
    });

    it("reports a failed attach write instead of claiming the session opened", async () => {
      const original = call.getMockImplementation()!;
      call.mockImplementation(async (...args: unknown[]) => {
        if (args[0] === "terminal_write") throw { message: "closed" };
        return original(...args);
      });
      expect(await td.attachInTerminal(here as never, "kitchen attach cx-d", "cx-d")).toEqual({ ok: false, why: "Couldn't attach to the agent. Try again." });
      expect(document.querySelectorAll(".term-tab")).toHaveLength(0);
    });

    it("rejects multiline attach commands before opening a shell", async () => {
      expect((await td.attachInTerminal(here as never, "kitchen attach cx-d\necho other", "cx-d")).ok).toBe(false);
      expect(opened()).toHaveLength(0);
    });

    it.each(["", "   ", "kitchen\tattach cx-d"])("rejects unusable attach input %j without a tab", async command => {
      expect((await td.attachInTerminal(here as never, command, "cx-d")).ok).toBe(false);
      expect(opened()).toHaveLength(0);
    });

    it("pastes several lines only when the shell takes them as one paste", async () => {
      expect(await (await run("cd app\nnpm ci"))).toEqual({ ok: false, why: "Your shell would run each line at once. Copy it instead." });
      expect(FakeTerminal.made[0].pasted).toEqual([]);
      expect(document.querySelector(".term-note")!.textContent).toBe("Not pasted. Your shell would run each line at once. Copy it instead.");
      FakeTerminal.made[0].modes.bracketedPasteMode = true;
      expect((await (await run("cd app\nnpm ci"))).ok).toBe(true);
      expect(FakeTerminal.made[0].pasted).toEqual(["cd app\nnpm ci"]);
      expect(document.querySelector(".term-note")!.textContent).toBe("Pasted. Press Return to run it.");
      // Typing clears it.
      FakeTerminal.made[0].type("x");
      expect(document.querySelector(".term-note")!.textContent).toBe("");
    });

    it("is a button beside shell blocks, and the drawer says what it did", async () => {
      const action = td.runAction(here as never)!;
      expect(action("{}", "json")).toBeNull();
      const b = action("npm test", "sh")!;
      document.body.append(b);
      b.click();
      for (let i = 0; i < 20 && !FakeTerminal.made[0]?.pasted.length; i++) await new Promise((res) => setTimeout(res, 50));
      expect(document.querySelector(".term-note")!.textContent).toBe("Pasted. Press Return to run it.");
      expect(FakeTerminal.made[0].pasted).toEqual(["npm test"]);
    });

    it("pastes once when clicked twice while the shell is starting", async () => {
      const a = td.runInTerminal(here as never, "npm test");
      const b = td.runInTerminal(here as never, "npm test");
      await flush();
      expect(await b).toEqual({ ok: false, why: "Already pasting." });
      await a;
      expect(FakeTerminal.made[0].pasted).toEqual(["npm test"]);
      expect(opened()).toHaveLength(1);
    });

    it("says so when the shell couldn't start, and a later click works", async () => {
      const ok = call.getMockImplementation()!;
      call.mockImplementation(async (cmd: string, a: unknown) => {
        if (cmd === "terminal_open") throw { kind: "terminal", message: "no pty" };
        return ok(cmd, a);
      });
      expect((await (await run("ls"))).ok).toBe(false);
      expect(document.querySelector(".term-note")!.textContent).toBe("Not pasted. The terminal isn't running. Open it and try again.");
      call.mockImplementation(ok);
      expect(await (await run("ls"))).toEqual({ ok: true, text: "ls" });
    });

    it("says so when the tab was closed while it waited for the prompt", async () => {
      call.mockImplementation(async (cmd: string) => (cmd === "terminal_open" ? 31 : null));
      const r = td.runInTerminal(here as never, "ls");
      await flush();
      document.querySelector<HTMLButtonElement>(".term-tab-x")!.click();
      expect((await r).ok).toBe(false);
      expect(FakeTerminal.made[0].pasted).toEqual([]);
    });

    it("shows the tab it pastes into when the person moved to another meanwhile", async () => {
      call.mockImplementation(async (cmd: string) => (cmd === "terminal_open" ? nextId++ : null));
      const r = td.runInTerminal(here as never, "ls");
      await flush();
      document.querySelector<HTMLButtonElement>(".term-new")!.click();
      await flush();
      const first = FakeTerminal.made[0];
      first.write("% ");
      emitTerm!({ payload: { kind: "output", id: nextId - 2, data: "% " } });
      await r;
      expect(first.pasted).toEqual(["ls"]);
      expect(document.querySelector(".term-tab.on")!.textContent).toBe("Yoke");
    });

    it("gives up on a tab that never starts, and lets the next click try again", async () => {
      // Off the chat (the Board, say) the drawer isn't drawn, so its tab never starts.
      app.render.mockImplementation(() => {});
      vi.useFakeTimers();
      try {
        const r = td.runInTerminal(here as never, "ls");
        await vi.advanceTimersByTimeAsync(td.PROMPT_WAIT_MS + 100);
        expect(await r).toEqual({ ok: false, why: "The terminal isn't running. Open it and try again." });
        const again = td.runInTerminal(here as never, "ls");
        await vi.advanceTimersByTimeAsync(td.PROMPT_WAIT_MS + 100);
        expect(await again).not.toEqual({ ok: false, why: "Already pasting." });
      } finally {
        vi.useRealTimers();
      }
    });

    it("isn't offered in a guest's window", () => {
      app.state.role = "guest";
      expect(td.runAction(here as never)).toBeUndefined();
    });
  });

  it("isn't offered to a guest, whose window can't start a shell on the host", async () => {
    app.state.role = "guest";
    const icon = td.terminalIcon(() => here as never);
    td.syncTerminalIcon(icon, here as never);
    expect(icon.hidden).toBe(true);
    td.toggleTerminal(here as never);
    expect(td.terminalDrawer(here as never)).toBeNull();
  });

  describe("Fix with Claude", () => {
    const names = () => [...document.querySelectorAll(".term-tab-name")].map((b) => b.textContent);
    const asked = (cmd: string) => call.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);
    let session = 0;
    beforeEach(() => {
      session = 0;
      showNotice.mockReset();
      const shell = call.getMockImplementation()!;
      call.mockImplementation(async (cmd: string, a: { terminal: boolean }) => {
        if (cmd !== "repair_open") return shell(cmd, a);
        return { id: `s${++session}`, project: "A", place: a.terminal ? "terminal" : { drawer: { terminal: 90 + session } } };
      });
    });
    const move = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Open in Terminal instead")!;

    it("runs in a tab of its own, never as a shell, and closing the tab closes the session", async () => {
      td.openRepairTab(here as never);
      await flush();
      expect(opened()).toEqual([]);
      expect(asked("repair_open")).toEqual([{ id: "A", terminal: false, cols: 100, rows: 20 }]);
      expect(names()).toEqual(["Fix with Claude"]);
      FakeTerminal.made[0].type("y");
      await flush();
      expect(writes()).toEqual([{ id: 91, data: "y" }]);
      // Pressed again, it shows the one there is.
      td.openRepairTab(here as never);
      await flush();
      expect(asked("repair_open")).toHaveLength(1);
      document.querySelector<HTMLButtonElement>('[aria-label="Close Fix with Claude"]')!.click();
      await flush();
      expect(asked("repair_close")).toEqual([{ id: "s1" }]);
      expect(asked("terminal_close")).toEqual([]);
    });

    it("isn't one of the project's shells: the terminal icon still opens one, with its usual name", async () => {
      td.openRepairTab(here as never);
      await flush();
      const icon = td.terminalIcon(() => here as never);
      td.syncTerminalIcon(icon, here as never);
      expect(icon.getAttribute("aria-pressed")).toBe("false");
      td.toggleTerminal(here as never);
      await flush();
      expect(names()).toEqual(["Fix with Claude", "Yoke"]);
      td.syncTerminalIcon(icon, here as never);
      expect(icon.getAttribute("aria-pressed")).toBe("true");
      expect(opened()).toHaveLength(1);
    });

    it("never gets a command pasted into it", async () => {
      td.openRepairTab(here as never);
      await flush();
      await td.runInTerminal(here as never, "make test");
      expect(opened()).toHaveLength(1);
      expect(FakeTerminal.made[0].pasted).toEqual([]);
      expect(FakeTerminal.made[1].pasted).toEqual(["make test"]);
    });

    it("moves to Terminal by ending the one here first, and says why when that can't open", async () => {
      td.openRepairTab(here as never);
      await flush();
      move().click();
      await flush();
      const order = call.mock.calls.map(([c, a]) => [c, a]).filter(([c]) => String(c).startsWith("repair_"));
      expect(order.slice(1)).toEqual([["repair_close", { id: "s1" }], ["repair_open", { id: "A", terminal: true, cols: 0, rows: 0 }]]);
      expect(names()).toEqual([]);
      const before = call.getMockImplementation()!;
      call.mockImplementation(async (cmd: string, a: { terminal: boolean }) => {
        if (cmd === "repair_open" && a.terminal) throw { kind: "repair", message: "Everything is stopped. Resume first." };
        return before(cmd, a);
      });
      td.openRepairTab(here as never);
      await flush();
      move().click();
      await flush();
      expect(showNotice).toHaveBeenCalledWith("Everything is stopped. Resume first.");
    });

    it("says why it couldn't open, in Yoke's own words", async () => {
      call.mockImplementation(async () => { throw { kind: "repair", message: "Fix with Claude is already open for these agents." }; });
      td.openRepairTab(here as never);
      await flush();
      expect(FakeTerminal.made[0].written).toContain("Fix with Claude is already open for these agents.");
      expect(move()).toBeUndefined();
    });
  });
});
