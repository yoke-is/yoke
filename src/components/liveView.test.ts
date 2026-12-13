// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const app = { call, render: vi.fn(), refreshProject: vi.fn(async () => {}), state: { selected: "p", view: "chat", mode: { kind: "view" }, status: new Map(), projects: [] as unknown[] } };
vi.mock("../app", () => app);
const attachInTerminal = vi.fn(async (_p: unknown, _cmd: string) => ({ ok: true, text: "" }) as { ok: true; text: string } | { ok: false; why: string });
vi.mock("./terminalDrawer", () => ({ attachInTerminal }));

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
    attachInTerminal.mockClear();
    call.mockImplementation(async (cmd: string) => (cmd === "agent_attach_command" ? REMOTE_LINE : cmd === "agent_peek" ? { state: "busy", lines: ["one"] } : null));
    const { lv, el } = await open();
    el.querySelector<HTMLButtonElement>(".live-popout")!.click();
    await vi.waitFor(() => expect(attachInTerminal).toHaveBeenCalledWith(p, REMOTE_LINE, "app"));
    expect(call).toHaveBeenCalledWith("agent_attach_command", { id: "p", cook: "app" });
    await vi.waitFor(() => expect(lv.liveCook()).toBeNull());
  });

  it("keeps the live view open when attaching fails", async () => {
    attachInTerminal.mockResolvedValueOnce({ ok: false, why: "The terminal isn't running. Open it and try again." });
    const { lv, el } = await open();
    el.querySelector<HTMLButtonElement>(".live-popout")!.click();
    await vi.waitFor(() => expect(el.querySelector(".live-pop-note")!.textContent).toContain("Couldn't open the terminal"));
    expect(lv.liveCook()).not.toBeNull();
    lv.closeLive();
  });

  it("pastes nothing when the host can't build the line, and says why", async () => {
    attachInTerminal.mockClear();
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_attach_command") throw { kind: "failed", message: "Yoke can't find kitchen on imac." };
      return cmd === "agent_peek" ? { state: "busy", lines: ["one"] } : null;
    });
    const { lv, el } = await open();
    el.querySelector<HTMLButtonElement>(".live-popout")!.click();
    await vi.waitFor(() => expect(el.querySelector(".live-pop-note")!.textContent).toBe("Couldn't open the terminal: Yoke can't find kitchen on imac."));
    expect(attachInTerminal).not.toHaveBeenCalled();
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

  it("closes on the first Escape from the typing box without sending a line", async () => {
    const { lv, el } = await open();
    try {
      const input = el.querySelector<HTMLInputElement>(".live-input")!;
      input.value = "half a line";
      input.focus();
      expect(document.activeElement).toBe(input);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(lv.liveCook()).toBeNull();
      expect(el.isConnected).toBe(false);
      expect(call.mock.calls.filter(([cmd]) => cmd === "agent_press" || cmd === "agent_type")).toEqual([]);
    } finally { lv.closeLive(); }
  });

  it("closes when Escape comes from the outside composer", async () => {
    const { lv } = await open();
    try {
      const outside = document.createElement("textarea");
      document.body.append(outside);
      outside.focus();
      expect(document.activeElement).toBe(outside);
      outside.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(lv.liveCook()).toBeNull();
    } finally { lv.closeLive(); }
  });

  it("leaves handled, repeated and composing Escape to their owner", async () => {
    const { lv, el } = await open();
    try {
      const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      handled.preventDefault(); document.body.dispatchEvent(handled);
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, repeat: true }));
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true }));
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, keyCode: 229 }));
      expect(lv.liveCook()).not.toBeNull();
      expect(el.isConnected).toBe(true);
      const modal = document.createElement("div");
      modal.setAttribute("aria-modal", "true"); document.body.append(modal);
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(lv.liveCook()).not.toBeNull();
      modal.remove();
    } finally { lv.closeLive(); }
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
