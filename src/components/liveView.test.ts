// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const app = { call, render: vi.fn(), inboxShown: () => false, select: vi.fn(), refreshProject: vi.fn(async () => {}), state: { selected: "p", view: "chat", mode: { kind: "view" }, status: new Map(), projects: [] as unknown[] } };
vi.mock("../app", () => app);
const attachInTerminal = vi.fn(async (_p: unknown, _cmd: string) => ({ ok: true, text: "" }) as { ok: true; text: string } | { ok: false; why: string });
vi.mock("./terminalDrawer", () => ({ attachInTerminal }));
const openAutonomy = vi.fn();
vi.mock("./dialogs", () => ({ openAutonomy }));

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
    expect([b.textContent, b.getAttribute("title")]).toEqual(["Builder", "Agent name: app"]);
    (await import("../agents")).agents.aliases = {};
    app.state.status.delete("p");
    lv.closeLive();
  });

  it("shows the agent's autonomy in the header, and opens its level from there", async () => {
    const agent = { name: "app", role: "eng", state: "idle", active: null, autonomy: { level: "yolo", inherited: true } };
    app.state.status.set("p", { kitchen_id: "k", agents: [agent] });
    let read = () => {};
    app.refreshProject.mockImplementationOnce(() => new Promise<void>((r) => (read = r)));
    const { lv, el } = await open();
    const button = el.querySelector<HTMLButtonElement>(".live-autonomy")!;
    // Until this view's own status read is in, the level on hand may be an old one.
    expect(button.hidden).toBe(true);
    read();
    await flush();
    expect([button.textContent, button.hidden, button.title]).toEqual(["Autonomy: YOLO", false, "From Settings. Give app a level of its own"]);
    button.click();
    expect(openAutonomy).toHaveBeenCalledWith("p", "app", "app");
    expect(app.select).not.toHaveBeenCalled();
    app.state.status.set("p", { kitchen_id: "k", agents: [{ ...agent, autonomy: { level: "senior", inherited: false } }] });
    lv.liveOverlay();
    expect([button.textContent, button.title]).toEqual(["Autonomy: Senior", "Set for app. Change its level"]);
    // The Concierge has no level of its own: it shows the host's, and opens Settings to change it.
    app.state.status.set("p", { kitchen_id: "k", agents: [{ ...agent, role: "sous" }] });
    lv.liveOverlay();
    expect([button.textContent, button.hidden, button.title]).toEqual(["Autonomy: YOLO", false, "Concierge goes by your level in Settings. Change it there"]);
    const opened: unknown[] = [];
    const heard = (e: Event) => opened.push((e as CustomEvent).detail);
    window.addEventListener("yoke:open-settings", heard);
    vi.mocked(openAutonomy).mockClear();
    button.click();
    window.removeEventListener("yoke:open-settings", heard);
    expect([opened, vi.mocked(openAutonomy).mock.calls]).toEqual([["Autonomy"], []]);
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

  it("keeps a focused link to a document in the status line across clock updates", async () => {
    const report = "Wrote [the plan](docs/plan.md).";
    Object.assign(app.state, { role: "host" });
    call.mockImplementation(async (cmd: string) => cmd === "agent_brief" ? { tickets: {}, last_reports: { app: report } } : cmd === "agent_peek" ? { state: "busy", lines: ["one"] } : null);
    const { lv, el } = await open();
    try {
      await vi.waitFor(() => { lv.liveOverlay(); expect(el.querySelector(".live-line a")).not.toBeNull(); });
      const link = el.querySelector<HTMLElement>(".live-line a")!;
      link.focus();
      const { agents } = await import("../agents");
      agents.briefs.set("p", { tickets: {}, last_reports: { app: "Finished another thing. " + report } });
      lv.liveOverlay();
      expect(el.querySelector(".live-line")!.textContent).toContain("inished another thing");
      expect(el.querySelector(".live-line a")).toBe(link);
      expect(document.activeElement).toBe(link);
      link.click();
      expect(call).toHaveBeenLastCalledWith("document_read", { id: "p", path: "docs/plan.md" });
      document.querySelector<HTMLElement>(".doc-close")!.click();
      // The same words for another document are another link.
      agents.briefs.set("p", { tickets: {}, last_reports: { app: "Wrote [the plan](docs/plan-2.md)." } });
      lv.liveOverlay();
      el.querySelector<HTMLElement>(".live-line a")!.click();
      expect(call).toHaveBeenLastCalledWith("document_read", { id: "p", path: "docs/plan-2.md" });
      document.querySelector<HTMLElement>(".doc-close")!.click();
    } finally {
      lv.closeLive();
      Object.assign(app.state, { role: undefined });
    }
  });

  it("asks for a document in the agent's own project while another Mac's live view shows over this one", async () => {
    const mac = { id: "m", name: "Studio", folder: "/m", kitchen: { host: "studio", name: "m" }, remote_agent: true };
    Object.assign(app.state, { role: "host", projects: [p, mac] });
    call.mockImplementation(async (cmd: string) => cmd === "agent_brief" ? { tickets: {}, last_reports: { lead: "Wrote [the plan](docs/plan.md)." } } : cmd === "agent_peek" ? { state: "busy", lines: ["one"] } : null);
    const lv = await import("./liveView");
    lv.openLive(mac as never, "lead");
    const el = lv.liveOverlay()!;
    document.body.replaceChildren(el);
    try {
      await vi.waitFor(() => { lv.liveOverlay(); expect(el.querySelector(".live-line a")).not.toBeNull(); });
      expect(app.state.selected).toBe("p");
      el.querySelector<HTMLElement>(".live-line a")!.click();
      expect(call).toHaveBeenLastCalledWith("document_read", { id: "m", path: "docs/plan.md" });
      document.querySelector<HTMLElement>(".doc-close")!.click();
    } finally {
      lv.closeLive();
      Object.assign(app.state, { role: undefined, projects: [] });
    }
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

  it("says beside the box that typing there doesn't resume a paused agents' thread, and where to write", async () => {
    const { chat } = await import("../chat");
    const { observeStop } = await import("../stopSignal");
    observeStop(false);
    const paused = { type: "posted", id: "y1", at: 1, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: "<!-- yoke:needs-answer -->\n**Agents paused, waiting for you.**" };
    const { lv, el } = await open();
    const said = () => (lv.liveOverlay(), el.querySelector<HTMLElement>(".live-paused")!);
    try {
      expect([said().hidden, said().textContent]).toEqual([true, ""]);
      chat.threads.set("p", [paused] as never);
      const words = "Agents' thread paused. Typing here goes to app's terminal and doesn't resume it. Write in the message box at the bottom of Chat.";
      expect([said().hidden, said().textContent]).toEqual([false, words]);
      expect(el.querySelector(".live-input")!.getAttribute("aria-describedby")).toBe(said().id);
      expect(said().id).not.toBe("");
      // Sending a line there doesn't take the words away.
      const input = el.querySelector<HTMLInputElement>(".live-input")!;
      input.value = "Testing";
      input.form!.dispatchEvent(new Event("submit", { cancelable: true }));
      await flush();
      expect(said().textContent).toBe(words);
      chat.threads.set("p", [paused, { type: "sent", id: "m1", at: 2, text: "Go on.", to: "p", label: "Concierge" }] as never);
      expect([said().hidden, said().textContent]).toEqual([true, ""]);
    } finally {
      chat.threads.delete("p");
      lv.closeLive();
    }
  });

  it("names the other Mac's Chat beside the box when its agents' thread is paused", async () => {
    const { chat } = await import("../chat");
    (await import("../stopSignal")).observeStop(false);
    const ph = { id: "ph", name: "Pool House iMac", folder: "/x/arcanist-pool-house-imac", kitchen: { host: "imac", name: "arcanist-pool-house-imac" }, chief: "AP", remote_agent: true };
    app.state.projects = [p, ph];
    app.state.status = new Map([["ph", { kitchen_id: "k2", agents: [{ name: "sous", role: "sous", state: "idle", active: null }] }]]);
    chat.threads.set("ph", [{ type: "posted", id: "y1", at: 1, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: "<!-- yoke:needs-answer -->" }] as never);
    const lv = await import("./liveView");
    try {
      lv.openLive(ph as never, "sous");
      expect(lv.liveOverlay()!.querySelector(".live-paused")!.textContent).toBe("Agents' thread paused. Typing here goes to AP's terminal and doesn't resume it. Write in the message box at the bottom of Pool House iMac's Chat.");
      // Renamed while the view is open: a refresh replaces the project, and the line follows it.
      app.state.projects = [p, { ...ph, name: "Garage iMac" }];
      expect(lv.liveOverlay()!.querySelector(".live-paused")!.textContent).toContain("at the bottom of Garage iMac's Chat.");
    } finally {
      chat.threads.delete("ph");
      app.state.projects = [];
      app.state.status = new Map();
      lv.closeLive();
    }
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

  it("words a failed Enter that Kitchen refused, and logs Kitchen's own text", async () => {
    const detail = "command failed: kitchen press on local: ERR_KITCHEN busy";
    call.mockImplementation(async (cmd: string) => (cmd === "agent_type" ? { sent: false, detail, kind: "failed" } : cmd === "agent_peek" ? { state: "busy", lines: ["x"] } : null));
    const { lv, el } = await open();
    const input = el.querySelector<HTMLInputElement>(".live-input")!;
    input.value = "deploy";
    input.form!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(el.querySelector(".live-note span")!.textContent).toMatch(/Enter didn't go through \(Yoke couldn't get an answer from this project's agents\)\.$/));
    expect(call).toHaveBeenCalledWith("log_ui", { line: `the window left out: failed: ${detail}` });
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

  describe("the agent's own prompts", () => {
    const ask = { id: "p1", project: "p", agent: "app", question: "Do you want to proceed?", subject: "Bash command\ngit push", options: ["Yes", "Always", "No"] };
    const held = { kitchen_id: "k", agents: [{ name: "app", role: "eng", state: "blocked", active: null, blocked: { reason: "needs approval" } }] };
    let screen: unknown[] = [];
    let answer: () => unknown = () => "pressed";
    const answers = () => call.mock.calls.filter((c) => c[0] === "agent_answer").map((c) => c[1]);
    const labels = (el: HTMLElement) => [...el.querySelectorAll(".live-prompts .options button")].map((b) => b.textContent);
    const press = (el: HTMLElement, i: number) => el.querySelectorAll<HTMLButtonElement>(".live-prompts .options button")[i].click();

    beforeEach(() => {
      answer = () => "pressed";
      app.state.status.set("p", held);
      app.render.mockImplementation(() => void import("./liveView").then((lv) => lv.liveOverlay()));
      call.mockImplementation(async (cmd: string) => {
        if (cmd === "agent_peek") return { state: "blocked", lines: ["1. Yes"] };
        if (cmd === "agent_prompts") return { prompts: screen, unread: [] };
        if (cmd === "agent_answer") return answer();
        return { tickets: {}, last_reports: {} };
      });
    });
    afterEach(async () => {
      (await import("./liveView")).closeLive();
      app.render.mockReset();
      app.state.status.delete("p");
    });

    it.each([1, 2, 3])("offers each option as a button, and %i presses that one for that prompt, then says so", async (n) => {
      screen = [ask, { ...ask, id: "p2", agent: "bea", question: "Another agent's?" }];
      const { el } = await open();
      await vi.waitFor(() => expect(labels(el)).toEqual(["1. Yes", "2. Always", "3. No"]));
      expect(el.querySelector(".live-prompts")!.textContent).not.toContain("Another agent's?");
      screen = [];
      press(el, n - 1);
      await vi.waitFor(() => expect(el.querySelector(".live-prompt-note")?.textContent).toBe(`Pressed \u201c${["Yes", "Always", "No"][n - 1]}\u201d on app's terminal.`));
      expect(answers()).toEqual([{ id: "p", cook: "app", ask: "p1", option: n }]);
      expect(labels(el)).toEqual([]);
    });

    it("reads the prompt as it opens, of an agent whose state doesn't say it is held", async () => {
      screen = [ask];
      call.mockImplementation(async (cmd: string) => (cmd === "agent_peek" ? { state: "busy", lines: ["1. Yes"] } : cmd === "agent_prompts" ? { prompts: screen, unread: [] } : { tickets: {}, last_reports: {} }));
      const { el } = await open();
      await vi.waitFor(() => expect(labels(el).length).toBe(3));
    });

    it("swaps a prompt that had gone for the one there now, and says nothing was pressed", async () => {
      screen = [ask];
      const { el } = await open();
      await vi.waitFor(() => expect(labels(el).length).toBe(3));
      screen = [{ ...ask, id: "p9", options: ["Keep", "Discard"] }];
      answer = () => "gone";
      press(el, 0);
      await vi.waitFor(() => expect(labels(el)).toEqual(["1. Keep", "2. Discard"]));
      expect(el.querySelector(".live-prompt-note")!.textContent).toBe("Nothing was pressed: app's question had changed or left its screen before the answer reached it.");
      expect(answers().length).toBe(1);
    });

    it("keeps the same buttons through a repaint, and holds them while an answer is on its way", async () => {
      screen = [ask];
      const { lv, el } = await open();
      await vi.waitFor(() => expect(labels(el).length).toBe(3));
      const first = el.querySelector(".live-prompts button");
      lv.liveOverlay();
      expect(el.querySelector(".live-prompts button")).toBe(first);
      answer = () => new Promise(() => {});
      press(el, 0);
      await vi.waitFor(() => expect([...el.querySelectorAll<HTMLButtonElement>(".live-prompts button")].map((b) => b.disabled)).toEqual([true, true, true]));
      press(el, 1);
      expect(answers().length).toBe(1);
    });

    it("offers all of an optional tip's options, and points an unanswerable question to the terminal button", async () => {
      screen = [{ ...ask, subject: "Teach auto mode?\nmore", options: ["Yes", "Not now", "Don't show again"], optional: true }];
      const { lv, el } = await open();
      await vi.waitFor(() => expect(labels(el)).toEqual(["1. Yes", "2. Not now", "3. Don't show again"]));
      expect(el.querySelector(".live-prompts")!.textContent).not.toContain("waiting on you");
      lv.closeLive();
      screen = [{ ...ask, id: "p3", options: undefined, multi_select: true }];
      const again = await open();
      await vi.waitFor(() => expect(again.el.querySelector(".live-prompts .cut-off")?.textContent).toBe("This question takes several answers, so it can't be answered with one press. Open app's terminal, at the top of this view, to tick them and submit."));
      expect(again.el.querySelectorAll(".live-prompts button").length).toBe(0);
    });
  });
});
