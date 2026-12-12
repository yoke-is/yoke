// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const screens: Record<string, string[]> = {};
const call = vi.fn(async (cmd: string, a: { cook: string }) => (cmd === "agent_peek" ? { state: "busy", lines: screens[a.cook] ?? [] } : null));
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
  beforeEach(() => {
    vi.resetModules();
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
  });
  afterEach(() => {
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

  it("shows the last three lines of each agent's screen, frame and footer gone, secrets hidden", async () => {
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
    expect([...preview("app").querySelectorAll(".line")].map((l) => l.textContent)).toEqual([
      "⎿ Read src/board.ts (699 lines)",
      "export KEY=•••",
      "✳ Choreographing… (12s · ↓ 1.2k tokens)",
    ]);
    expect(preview("app").hidden).toBe(false);
    expect(el.querySelector(".agent.ok .now")).toBeNull();
    expect(preview("rev").textContent).toBe("Done. Nothing to review.");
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
    expect(preview("app").textContent).toBe("⏺ Running the tests✳ Choreographing… (14s)");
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

  it("skips a row scrolled out of the window", async () => {
    await panel();
    const row = preview("rev").closest<HTMLElement>(".agent")!;
    row.getBoundingClientRect = () => ({ top: 5000, bottom: 5040 }) as DOMRect;
    const { pollPreviews } = await import("./agentPreview");
    await pollPreviews();
    expect(peeks()).toEqual(["app"]);
  });

  it("isn't drawn for a guest, who can't see the host's screens", async () => {
    app.state.role = "guest";
    await panel();
    expect(el.querySelector(".preview")).toBeNull();
  });
});
