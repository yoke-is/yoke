// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// These tests read an open row's detail; closed rows have tests of their own in panels.test.ts.
const rows = vi.hoisted(() => ({ allOpen: true }));
vi.mock("../agentOpen", async () => {
  const real = await vi.importActual<typeof import("../agentOpen")>("../agentOpen");
  return { ...real, isOpen: (p: string, c: string) => rows.allOpen || real.isOpen(p, c) };
});

const screens: Record<string, string[]> = {};
const ok = async (cmd: string, a: { cook: string }) => (cmd === "agent_peek" ? { state: "busy", lines: screens[a.cook] ?? [] } : null);
const call = vi.fn(ok);
const app = {
  call,
  render: vi.fn(),
  showNotice: vi.fn(),
  refreshProject: vi.fn(async () => {}),
  setView: vi.fn(),
  state: { role: "host", projects: [] as unknown[], selected: "p", view: "chat", mode: { kind: "view" }, status: new Map(), loadError: null },
};
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const peeks = () => call.mock.calls.filter((c) => c[0] === "agent_peek").map((c) => (c[1] as { cook: string }).cook);

describe("an agent row's live preview", () => {
  let el: HTMLElement;
  // The first import of the panel's module graph is the slow part; pay it here, not in a test's budget.
  beforeAll(async () => {
    await import("./agentsPanel");
  }, 60_000);
  beforeEach(() => {
    vi.resetModules();
    // The poll's interval runs on a test clock: a test slower than PREVIEW_MS (a loaded machine)
    // must not get extra rounds. Timeouts stay real, for the awaits that let reads settle.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    call.mockClear();
    app.render.mockClear();
    app.state.role = "host";
    app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "app", role: "eng", state: "busy", active: "t1" }, { name: "rev", role: "reviewer", state: "idle", active: null }] }]]);
    screens.app = [
      "⏺ Reading the board code",
      "  ⎿  Read src/board.ts (699 lines)",
      "  export KEY=sk-ant-api03-AbCdEf123456789",
      "✳ Choreographing… (12s · ↓ 1.2k tokens)",
      "─".repeat(40),
      "❯ ",
      "─".repeat(40),
      "  yoke/app | eng | 424d9c61",
      "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt",
    ];
    screens.rev = ["Done. Nothing to review.", "❯ "];
    // happy-dom lays nothing out: every element gets a visible box unless a test says otherwise.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 600, left: 0, right: 300, width: 300, height: 600 } as DOMRect);
  });
  afterEach(async () => {
    (await import("./agentPreview")).stopPreviews();
    vi.useRealTimers();
    vi.restoreAllMocks();
    el?.remove();
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
  });

  async function panel() {
    const { agentsPanel } = await import("./agentsPanel");
    el = agentsPanel(p as never);
    document.body.replaceChildren(el);
    return el;
  }
  const preview = (cook: string) => el.querySelector<HTMLElement>(`.preview[data-cook="${cook}"]`)!;

  it("shows only the working line off each agent's screen; an agent not working shows none", async () => {
    await panel();
    const { pollPreviews } = await import("./agentPreview");
    // The panel's own reads (brief, beads) settle first.
    await new Promise((r) => setTimeout(r, 0));
    app.render.mockClear();
    await pollPreviews();
    expect(peeks().sort()).toEqual(["app", "rev"]);
    expect(call).toHaveBeenCalledWith("agent_peek", { id: "p", cook: "app", full: false });
    // First lines for a row: a render, so the ticket line gives way to them.
    expect(app.render).toHaveBeenCalled();
    await panel();
    // The status line from mid-screen, without the interrupt hint; the work lines and footer stay off.
    expect([...preview("app").querySelectorAll(".line")].map((l) => l.textContent)).toEqual(["✳ Choreographing… (12s · ↓ 1.2k tokens)"]);
    expect(preview("app").hidden).toBe(false);
    expect(el.querySelector(".agent.ok .now")).toBeNull();
    expect(preview("rev").hidden).toBe(true);
    expect(preview("rev").closest("button.peek")!.querySelector(".hint")!.textContent).toBe("Show the live screen");
  });

  it("repaints a changed screen in place, without a render", async () => {
    await panel();
    const { pollPreviews } = await import("./agentPreview");
    await pollPreviews();
    await panel();
    app.render.mockClear();
    screens.app = ["⏺ Running the tests", "✳ Choreographing… (14s)"];
    await pollPreviews();
    expect(app.render).not.toHaveBeenCalled();
    expect(preview("app").textContent).toBe("✳ Choreographing… (14s)");
  });

  it("reads nothing while the window is hidden, and stops once no panel shows a preview", async () => {
    await panel();
    const { pollPreviews } = await import("./agentPreview");
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    await pollPreviews();
    expect(peeks()).toEqual([]);
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    const clear = vi.spyOn(window, "clearInterval");
    el.remove();
    await pollPreviews();
    expect(peeks()).toEqual([]);
    expect(clear).toHaveBeenCalled();
  });

  it("stops its poll on request, so no read outlives the page; the next row drawn starts it again", async () => {
    const set = vi.spyOn(window, "setInterval");
    const clear = vi.spyOn(window, "clearInterval");
    await panel();
    const { agentPreview, stopPreviews, PREVIEW_MS } = await import("./agentPreview");
    const polls = () => set.mock.calls.flatMap((c, i) => (c[1] === PREVIEW_MS ? [set.mock.results[i].value] : []));
    expect(polls()).toHaveLength(1);
    stopPreviews();
    expect(clear).toHaveBeenCalledWith(polls()[0]);
    agentPreview("p", "app");
    expect(polls()).toHaveLength(2);
  });

  it("polls once per PREVIEW_MS while a row is drawn", async () => {
    await panel();
    // The interval is on the test clock, not a real timer.
    expect(vi.getTimerCount()).toBe(1);
    const { PREVIEW_MS } = await import("./agentPreview");
    await new Promise((r) => setTimeout(r, 0));
    for (let round = 0; round < 2; round++) {
      call.mockClear();
      vi.advanceTimersByTime(PREVIEW_MS - 1);
      await new Promise((r) => setTimeout(r, 0));
      expect(peeks()).toEqual([]);
      vi.advanceTimersByTime(1);
      await new Promise((r) => setTimeout(r, 0));
      expect(peeks().sort()).toEqual(["app", "rev"]);
    }
  });

  it("skips a row scrolled out of the window", async () => {
    await panel();
    const row = preview("rev").closest<HTMLElement>(".agent")!;
    row.getBoundingClientRect = () => ({ top: 5000, bottom: 5040, width: 300, height: 40 }) as DOMRect;
    const { pollPreviews } = await import("./agentPreview");
    await pollPreviews();
    expect(peeks()).toEqual(["app"]);
  });

  it("skips rows the panel's scroll box clips, and a panel that isn't laid out", async () => {
    await panel();
    const box = { top: 100, bottom: 400, width: 300, height: 300 } as DOMRect;
    el.getBoundingClientRect = () => box;
    preview("app").closest<HTMLElement>(".agent")!.getBoundingClientRect = () => ({ top: 120, bottom: 160, width: 300, height: 40 }) as DOMRect;
    preview("rev").closest<HTMLElement>(".agent")!.getBoundingClientRect = () => ({ top: 420, bottom: 460, width: 300, height: 40 }) as DOMRect;
    const { pollPreviews } = await import("./agentPreview");
    await pollPreviews();
    expect(peeks()).toEqual(["app"]);
    // A hidden panel (display: none) has no box at all.
    call.mockClear();
    for (const r of el.querySelectorAll<HTMLElement>(".agent")) r.getBoundingClientRect = () => ({ top: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
    await pollPreviews();
    expect(peeks()).toEqual([]);
  });

  it("peeks at most four agents at once, the longest unread first", async () => {
    const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
    for (const n of ["c1", "c2", "c3", "c4"]) st.agents.push({ name: n, role: "eng", state: "busy", active: null });
    await panel();
    const { pollPreviews, MAX_PEEKS } = await import("./agentPreview");
    expect(MAX_PEEKS).toBe(4);
    await pollPreviews();
    const first = peeks();
    expect(first).toHaveLength(4);
    call.mockClear();
    await pollPreviews();
    // The two left out go first next time.
    const all = ["app", "rev", "c1", "c2", "c3", "c4"];
    expect(peeks().slice(0, 2).sort()).toEqual(all.filter((c) => !first.includes(c)).sort());
  });

  it("drops the lines after two failed peeks in a row, bringing the ticket line back", async () => {
    await panel();
    const { pollPreviews, previewOf } = await import("./agentPreview");
    await pollPreviews();
    expect(previewOf("p", "app")).toHaveLength(1);
    call.mockImplementation(async (cmd: string, a: { cook: string }) => {
      if (cmd === "agent_peek" && a.cook === "app") throw { kind: "unreachable", message: "gone" };
      return ok(cmd, a);
    });
    try {
      await pollPreviews();
      expect(previewOf("p", "app")).toHaveLength(1);
      app.render.mockClear();
      await pollPreviews();
      expect(previewOf("p", "app")).toEqual([]);
      expect(app.render).toHaveBeenCalled();
      // Still failing: asked again only after half a minute.
      call.mockClear();
      await pollPreviews();
      expect(peeks()).toEqual(["rev"]);
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
      await pollPreviews();
      expect(peeks()).toContain("app");
    } finally {
      call.mockImplementation(ok);
    }
  });

  it("counts peeks still running against the cap, and asks once for an agent drawn twice", async () => {
    const st = app.state.status.get("p") as { agents: Record<string, unknown>[] };
    for (const n of ["c1", "c2", "c3", "c4"]) st.agents.push({ name: n, role: "eng", state: "busy", active: null });
    await panel();
    // The same agent's row again, as a second panel would draw it.
    el.append(preview("app").closest(".agent")!.cloneNode(true));
    let release = () => {};
    call.mockImplementation(async (cmd: string, a: { cook: string }) => (cmd === "agent_peek" && a.cook === "app" ? new Promise((r) => (release = () => r({ state: "busy", lines: [] }))) : ok(cmd, a)));
    try {
      const { pollPreviews } = await import("./agentPreview");
      const first = pollPreviews();
      await new Promise((r) => setTimeout(r, 0));
      expect(peeks().filter((c) => c === "app")).toHaveLength(1);
      expect(peeks()).toHaveLength(4);
      // app's peek still runs: three slots this round.
      call.mockClear();
      await pollPreviews();
      expect(peeks()).toHaveLength(3);
      expect(peeks()).not.toContain("app");
      release();
      await first;
    } finally {
      call.mockImplementation(ok);
    }
  });

  it("forgets an agent no panel draws any more", async () => {
    screens.rev = ["✻ Reviewing… (3s)"];
    await panel();
    const { pollPreviews, previewOf } = await import("./agentPreview");
    await pollPreviews();
    expect(previewOf("p", "rev")).not.toEqual([]);
    const st = app.state.status.get("p") as { agents: { name: string }[] };
    st.agents = st.agents.filter((a) => a.name !== "rev");
    await panel();
    await pollPreviews();
    expect(previewOf("p", "rev")).toEqual([]);
  });

  it("opens the agent's live view from its preview, which replaces the monitor button", async () => {
    await panel();
    const { pollPreviews } = await import("./agentPreview");
    await pollPreviews();
    await panel();
    const row = preview("app").closest<HTMLElement>(".agent")!;
    expect(row.querySelector(".live-btn")).toBeNull();
    expect(row.querySelectorAll(".acts button:not(.more-btn)")).toHaveLength(0);
    const peek = preview("app").closest<HTMLButtonElement>("button.peek")!;
    expect(peek.getAttribute("aria-label")).toBe("Live view of app: working");
    expect(peek.hidden).toBe(false);
    peek.click();
    const { liveCook, closeLive } = await import("./liveView");
    expect(liveCook()).toEqual({ project: "p", cook: "app" });
    await panel();
    expect(preview("app").closest("button.peek")!.getAttribute("aria-pressed")).toBe("true");
    expect(preview("rev").closest("button.peek")!.hasAttribute("aria-pressed")).toBe(false);
    closeLive();
  });

  it("starts an open row's line with a monitor icon that opens the agent's live view", async () => {
    await panel();
    const { pollPreviews } = await import("./agentPreview");
    await pollPreviews();
    await panel();
    const icon = preview("app").parentElement!.firstElementChild!;
    // Lucide's monitor: a screen on a stand.
    expect([icon.tagName.toLowerCase(), [...icon.children].map((c) => c.tagName.toLowerCase())]).toEqual(["svg", ["rect", "line", "line"]]);
    icon.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const { liveCook, closeLive } = await import("./liveView");
    expect(liveCook()).toEqual({ project: "p", cook: "app" });
    closeLive();
  });

  it("keeps the live view one click away when there's nothing to show, and says when the screen can't be read", async () => {
    screens.app = [];
    screens.rev = [];
    await panel();
    const peekOf = (cook: string) => preview(cook).closest<HTMLButtonElement>("button.peek")!;
    // Idle with nothing read yet: a quiet hint, not a hidden button.
    expect(peekOf("rev").hidden).toBe(false);
    expect(peekOf("rev").querySelector(".hint")!.textContent).toBe("Show the live screen");
    expect(peekOf("rev").getAttribute("aria-label")).toBe("Live view of rev: idle");
    // Working: the ticket line until the screen has lines.
    expect(peekOf("app").querySelector(".now")!.textContent).toBe("Working on t1");
    expect(peekOf("app").querySelector(".hint")).toBeNull();
    const { pollPreviews, previewFailing, STALE_AFTER } = await import("./agentPreview");
    await new Promise((r) => setTimeout(r, 0));
    // A never-read screen that starts failing: the poll itself asks for a render once it counts as failing.
    call.mockImplementation(async (cmd: string, a: { cook: string }) => {
      if (cmd === "agent_peek" && a.cook === "rev") throw { kind: "unreachable", message: "gone" };
      return ok(cmd, a);
    });
    try {
      for (let i = 0; i < STALE_AFTER; i++) {
        app.render.mockClear();
        await pollPreviews();
      }
      expect(previewFailing("p", "rev")).toBe(true);
      expect(app.render).toHaveBeenCalled();
      await panel();
      expect(peekOf("rev").querySelector(".hint")!.textContent).toBe("Can't read the screen");
      peekOf("rev").click();
      const { liveCook, closeLive } = await import("./liveView");
      expect(liveCook()).toEqual({ project: "p", cook: "rev" });
      closeLive();
    } finally {
      call.mockImplementation(ok);
    }
    // It reads again, still blank: a render puts the plain hint back.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    app.render.mockClear();
    await pollPreviews();
    expect(previewFailing("p", "rev")).toBe(false);
    expect(app.render).toHaveBeenCalled();
    await panel();
    expect(peekOf("rev").querySelector(".hint")!.textContent).toBe("Show the live screen");
    // First lines: the hint gives way to them.
    screens.rev = ["⏺ Reviewing it", "✻ Reviewing… (3s)"];
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 62_000);
    await pollPreviews();
    await panel();
    expect(peekOf("rev").querySelector(".hint")).toBeNull();
    expect(preview("rev").textContent).toBe("✻ Reviewing… (3s)");
  });

  it("keeps nothing from a peek that ends after its agent stopped being drawn", async () => {
    await panel();
    let release = () => {};
    call.mockImplementation(async (cmd: string, a: { cook: string }) => (cmd === "agent_peek" && a.cook === "rev" ? new Promise((r) => (release = () => r({ state: "idle", lines: ["⏺ An old screen"] }))) : ok(cmd, a)));
    try {
      const { pollPreviews, previewOf } = await import("./agentPreview");
      const round = pollPreviews();
      await new Promise((r) => setTimeout(r, 0));
      preview("rev").closest(".agent")!.remove();
      release();
      await round;
      expect(previewOf("p", "rev")).toEqual([]);
    } finally {
      call.mockImplementation(ok);
    }
  });

  it("isn't drawn for a guest, who can't see the host's screens", async () => {
    app.state.role = "guest";
    await panel();
    expect(el.querySelector(".preview")).toBeNull();
  });
});
