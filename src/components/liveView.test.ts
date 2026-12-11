// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const app = { call, render: vi.fn(), refreshProject: vi.fn(async () => {}), state: { selected: "p", view: "chat", mode: { kind: "view" }, status: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const flush = () => new Promise((r) => setTimeout(r, 0));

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
    const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    const paste = new Event("paste", { cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [file] } });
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
    const paste = new Event("paste", { cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [new File([new Uint8Array([1])], "a.png", { type: "image/png" })] } });
    input.dispatchEvent(paste);
    await vi.waitFor(() => expect(input.value).toContain("/tmp/yoke-paste-2.png"));
    expect(press.hidden).toBe(false);
    lv.closeLive();
  });
});
