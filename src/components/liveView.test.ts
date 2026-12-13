// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const app = { call, render: vi.fn(), refreshProject: vi.fn(async () => {}), state: { selected: "p", view: "chat", mode: { kind: "view" }, status: new Map(), projects: [] as unknown[] } };
vi.mock("../app", () => app);
const runInTerminal = vi.fn(async (_p: unknown, _cmd: string) => ({ ok: true, text: "" }) as { ok: true; text: string } | { ok: false; why: string });
vi.mock("./terminalDrawer", () => ({ runInTerminal }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const flush = () => new Promise((r) => setTimeout(r, 0));
const pasteOf = (name: string) => {
  const ev = new Event("paste", { cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: { files: [new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" })] } });
  return ev;
};

// The screen's scroll box, which happy-dom doesn't lay out: 1500 px of text in 400.
Object.defineProperty(HTMLPreElement.prototype, "clientHeight", { configurable: true, get: () => 400 });
Object.defineProperty(HTMLPreElement.prototype, "scrollHeight", { configurable: true, get: () => 1500 });

describe("live view", () => {
  beforeEach(async () => {
    vi.resetModules();
    call.mockReset();
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_peek") return { state: "busy", lines: ["one", "two"] };
      if (cmd === "agent_brief") return { tickets: {}, last_reports: {} };
      if (cmd === "agent_type") return { sent: true, detail: null, kind: null };
      if (cmd === "agent_paste_image") return "/tmp/yoke-paste-1.png";
      return null;
    });
  });

  async function open() {
    const lv = await import("./liveView");
    lv.openLive(p as never, "app");
    const el = lv.liveOverlay()!;
    document.body.replaceChildren(el);
    return { lv, el, screen: el.querySelector<HTMLElement>(".screen")! };
  }

  it("leaves kitchen's tmux status line off the bottom of the screen", async () => {
    call.mockImplementation(async (cmd: string) => (cmd === "agent_peek" ? { state: "busy", lines: ["⏺ Done.", "❯ ", "  yoke/app | eng | 424d9c61", ""] } : { tickets: {}, last_reports: {} }));
    const { lv, screen } = await open();
    await vi.waitFor(() => expect(screen.textContent).toBe("⏺ Done.\n❯ "));
    lv.closeLive();
  });

  const REMOTE_LINE = "ssh -t -- imac '/Users/me/.local/bin/kitchen attach --kitchen site -- app'";

  it("pops out to the agent's own terminal: the host builds the attach line, which goes in the person's terminal drawer", async () => {
    runInTerminal.mockClear();
    call.mockImplementation(async (cmd: string) => (cmd === "agent_attach_command" ? REMOTE_LINE : cmd === "agent_peek" ? { state: "busy", lines: ["one"] } : null));
    const { lv, el } = await open();
    el.querySelector<HTMLButtonElement>(".live-popout")!.click();
    await vi.waitFor(() => expect(runInTerminal).toHaveBeenCalledWith(p, REMOTE_LINE, { ownTab: true }));
    expect(call).toHaveBeenCalledWith("agent_attach_command", { id: "p", cook: "app" });
    runInTerminal.mockResolvedValueOnce({ ok: false, why: "The terminal isn't running. Open it and try again." });
    el.querySelector<HTMLButtonElement>(".live-popout")!.click();
    const note = el.querySelector(".live-pop-note")!;
    await vi.waitFor(() => expect(note.textContent).toBe("Couldn't open the terminal: The terminal isn't running. Open it and try again."));
    // A screen read that works clears its own error line, not this note.
    await new Promise((r) => setTimeout(r, 2100));
    expect(note.textContent).toBe("Couldn't open the terminal: The terminal isn't running. Open it and try again.");
    el.querySelector<HTMLButtonElement>(".live-popout")!.click();
    await vi.waitFor(() => expect(note.textContent).toBe(""));
    expect(runInTerminal).toHaveBeenCalledTimes(3);
    lv.closeLive();
  });

  it("pastes nothing when the host can't build the line, and says why", async () => {
    runInTerminal.mockClear();
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_attach_command") throw { kind: "failed", message: "Yoke can't find kitchen on imac." };
      return cmd === "agent_peek" ? { state: "busy", lines: ["one"] } : null;
    });
    const { lv, el } = await open();
    el.querySelector<HTMLButtonElement>(".live-popout")!.click();
    await vi.waitFor(() => expect(el.querySelector(".live-pop-note")!.textContent).toBe("Couldn't open the terminal: Yoke can't find kitchen on imac."));
    expect(runInTerminal).not.toHaveBeenCalled();
    lv.closeLive();
  });

  it("offers a guest no pop-out: a guest's window has no terminal", async () => {
    (app.state as { role?: string }).role = "guest";
    const { lv, el } = await open();
    expect(el.querySelector(".live-popout")).toBeNull();
    delete (app.state as { role?: string }).role;
    lv.closeLive();
  });

  it("shows the agent's mark in its state's colour, as its row does", async () => {
    app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "app", role: "eng", state: "idle", active: null, backend: "claude", blocked: "login" }] });
    const { lv, el } = await open();
    expect(el.querySelector(".live-name")!.className).toBe("live-name blocked mark-red");
    expect(el.querySelector(".live-name .kind svg")).not.toBeNull();
    expect(el.querySelector(".live-name b")!.hasAttribute("title")).toBe(false);
    (await import("../agents")).agents.aliases = { p: { app: "Builder" } };
    lv.closeLive();
    lv.openLive(p as never, "app");
    const b = lv.liveOverlay()!.querySelector(".live-name b")!;
    expect([b.textContent, b.getAttribute("title")]).toEqual(["Builder", "kitchen name: app"]);
    (await import("../agents")).agents.aliases = {};
    app.state.status.delete("p");
    lv.closeLive();
  });

  it("names the owner and actual machine in the live header", async () => {
    app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "app", role: "eng", state: "idle", active: null, owner: { name: "DROdio", this_mac: false } }] });
    const { lv, el } = await open();
    try {
      expect(el.querySelector(".live-name")!.textContent).toContain("app · DROdio's agent on this Mac");
      lv.closeLive();
      lv.openLive({ ...p, kitchen: { ...p.kitchen, host: "imac" } } as never, "app");
      expect(lv.liveOverlay()!.querySelector(".live-name")!.textContent).toContain("app · DROdio's agent on imac");
      lv.closeLive();
    } finally { lv.closeLive(); app.state.status.delete("p"); }
  });

  it("renders safe Markdown links in the status line and keeps the focused link across clock updates", async () => {
    const report = "Finished **site** [PR #58](https://example.com/pull/58).";
    call.mockImplementation(async (cmd: string) => cmd === "agent_brief" ? { tickets: {}, last_reports: { app: report } } : cmd === "agent_peek" ? { state: "busy", lines: ["one"] } : null);
    const { lv, el } = await open();
    try {
      await vi.waitFor(() => { lv.liveOverlay(); expect(el.querySelector(".live-line a")).not.toBeNull(); });
      const link = el.querySelector<HTMLAnchorElement>(".live-line a")!;
      expect(link.textContent).toBe("PR #58");
      expect(el.querySelector(".live-line strong")!.textContent).toBe("site");
      expect(link.hasAttribute("href")).toBe(false);
      link.focus();
      const { agents } = await import("../agents");
      agents.briefs.set("p", { tickets: {}, last_reports: { app: "Finished another thing. " + report } });
      lv.liveOverlay();
      expect(el.querySelector(".live-line a")).toBe(link);
      expect(document.activeElement).toBe(link);
      link.click();
      expect(call).toHaveBeenLastCalledWith("open_url", { url: "https://example.com/pull/58" });
      agents.briefs.set("p", { tickets: {}, last_reports: { app: "Unsafe [link](javascript:alert(1)) <img src=x onerror=alert(1)>" } });
      lv.liveOverlay();
      expect(el.querySelector(".live-line a, .live-line img")).toBeNull();
      app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "app", role: "eng", state: "busy", active: "ticket" }] });
      agents.briefs.set("p", { tickets: { ticket: "fix *.rs globbing and snake_case_name [build](https://example.com/build)" }, last_reports: {} });
      lv.liveOverlay();
      expect(el.querySelector(".live-line")!.textContent).toContain("fix *.rs globbing and snake_case_name build");
      expect(el.querySelector(".live-line em")).toBeNull();
      expect(el.querySelector<HTMLElement>(".live-line a")!.dataset.href).toBe("https://example.com/build");
      agents.briefs.set("p", { tickets: {}, last_reports: { app: "- first\n\n1. second\n```sh\nwhoami\n```" } });
      lv.liveOverlay();
      expect(el.querySelector(".live-line ul, .live-line ol, .live-line pre")).toBeNull();
      expect(el.querySelector(".live-line")!.textContent).toContain("whoami");
    } finally { lv.closeLive(); }
  });

  it("opens at the end of the screen and stays there when a render moves it", async () => {
    const { lv, el, screen } = await open();
    await flush();
    expect(screen.scrollTop).toBe(1500);
    // A render detaches and re-attaches the view; the browser resets its scroll.
    el.remove();
    screen.scrollTop = 0;
    document.body.replaceChildren(lv.liveOverlay()!);
    await flush();
    expect(screen.scrollTop).toBe(1500);
    lv.closeLive();
  });

  it("Escape leaves the typing box first, keeping its line, then closes; nothing reaches the agent", async () => {
    const { lv, el } = await open();
    const input = el.querySelector<HTMLInputElement>(".live-input")!;
    input.value = "half a line";
    input.focus();
    const esc = (t: EventTarget) => t.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    esc(input);
    expect([document.activeElement === input, input.value, lv.liveCook()]).toEqual([false, "half a line", { project: "p", cook: "app" }]);
    esc(document.body);
    expect(lv.liveCook()).toBeNull();
    expect(call.mock.calls.map((c) => c[0])).not.toEqual(expect.arrayContaining(["agent_press"]));
    expect(call.mock.calls.map((c) => c[0])).not.toEqual(expect.arrayContaining(["agent_type"]));
  });

  it("leaves Escape to a field outside the panel", async () => {
    const { lv } = await open();
    const outside = document.createElement("textarea");
    document.body.append(outside);
    outside.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(lv.liveCook()).not.toBeNull();
    lv.closeLive();
  });

  it("types a line on Enter with no Take control step", async () => {
    const { lv, el } = await open();
    expect(el.querySelector("[role=switch]")).toBeNull();
    const input = el.querySelector<HTMLInputElement>(".live-input")!;
    expect(input.closest("form")!.hidden).toBe(false);
    input.value = "run the tests";
    input.form!.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(call).toHaveBeenCalledWith("agent_type", { id: "p", cook: "app", text: "run the tests" });
    lv.closeLive();
  });

  it("saves a pasted image where the agent runs and puts its path in the line", async () => {
    const { lv, el } = await open();
    const input = el.querySelector<HTMLInputElement>(".live-input")!;
    input.value = "look at";
    input.setSelectionRange(7, 7);
    const paste = pasteOf("shot.png");
    input.dispatchEvent(paste);
    await vi.waitFor(() => expect(input.value).toBe("look at /tmp/yoke-paste-1.png "));
    expect(paste.defaultPrevented).toBe(true);
    expect(call).toHaveBeenCalledWith("agent_paste_image", { id: "p", cook: "app", base64: "iVBORw==", ext: "png" });
    lv.closeLive();
  });

  it("keeps Press Enter for a line whose Enter failed when an image is pasted", async () => {
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_type") return { sent: false, detail: "can't reach imac", kind: "unreachable" };
      if (cmd === "agent_paste_image") return "/tmp/yoke-paste-2.png";
      return cmd === "agent_peek" ? { state: "busy", lines: ["x"] } : null;
    });
    const { lv, el } = await open();
    const input = el.querySelector<HTMLInputElement>(".live-input")!;
    const press = el.querySelector<HTMLButtonElement>(".live-press")!;
    input.value = "deploy";
    input.form!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(press.hidden).toBe(false));
    input.dispatchEvent(pasteOf("a.png"));
    await vi.waitFor(() => expect(input.value).toContain("/tmp/yoke-paste-2.png"));
    expect(press.hidden).toBe(false);
    const why = () => el.querySelector(".live-note span")!.textContent;
    expect(why()).toMatch(/Enter didn't go through/);
    // A failed paste, then a good one: the stale paste error doesn't come back.
    call.mockImplementationOnce(async () => Promise.reject({ kind: "failed", message: "disk full" }));
    input.dispatchEvent(pasteOf("b.png"));
    await vi.waitFor(() => expect(why()).toMatch(/disk full/));
    input.dispatchEvent(pasteOf("c.png"));
    await vi.waitFor(() => expect(why()).toMatch(/Enter didn't go through/));
    // A rejected line keeps the pending line's Press Enter.
    call.mockImplementationOnce(async () => Promise.reject({ kind: "unreachable", message: "can't reach imac" }));
    input.value = "again";
    input.form!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(why()).toMatch(/It didn't type/));
    expect(press.hidden).toBe(false);
    lv.closeLive();
  });

  it("says when an Enter failed for good, with no Press Enter to offer", async () => {
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_type") return { sent: false, detail: "timed out", kind: "timeout" };
      if (cmd === "agent_press") return Promise.reject({ kind: "failed", message: "kitchen press: expected text not found" });
      return cmd === "agent_peek" ? { state: "busy", lines: ["x"] } : null;
    });
    const { lv, el } = await open();
    const input = el.querySelector<HTMLInputElement>(".live-input")!;
    const press = el.querySelector<HTMLButtonElement>(".live-press")!;
    const why = () => el.querySelector(".live-note span")!.textContent;
    input.value = "deploy";
    input.form!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(why()).toMatch(/Enter may have gone through/));
    expect(press.hidden).toBe(true);
    lv.closeLive();
  });

  it("shows a Press Enter that failed for good and drops the button", async () => {
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_type") return { sent: false, detail: "can't reach imac", kind: "unreachable" };
      if (cmd === "agent_press") return Promise.reject({ kind: "failed", message: "kitchen press: expected text not found" });
      return cmd === "agent_peek" ? { state: "busy", lines: ["x"] } : null;
    });
    const { lv, el } = await open();
    const input = el.querySelector<HTMLInputElement>(".live-input")!;
    const press = el.querySelector<HTMLButtonElement>(".live-press")!;
    input.value = "deploy";
    input.form!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(press.hidden).toBe(false));
    press.click();
    await vi.waitFor(() => expect(el.querySelector(".live-note span")!.textContent).toMatch(/Enter wasn't pressed/));
    expect(press.hidden).toBe(true);
    lv.closeLive();
  });
});
