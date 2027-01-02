// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const project = { id: "p", name: "Demo", folder: "/demo", kitchen: { host: "local", name: "demo" } };
const app = vi.hoisted(() => ({ call: vi.fn(async () => null), render: vi.fn(), state: { role: "host", joined: [] as unknown[], selected: "p" as string | null, projects: [] as unknown[], mode: { kind: "settings" }, view: "chat" } }));
vi.mock("../app", () => ({ selectedProject: () => (app.state.selected === project.id ? project : undefined), ...app }));
vi.mock("./composer", () => ({ parkComposer: async () => {}, unparkComposer: async (_t: unknown, release: () => Promise<void>) => release() }));
const sent = vi.fn(async (..._args: unknown[]) => true);
vi.mock("../chat", async (real) => ({ ...(await real<typeof import("../chat")>()), sendMessage: (...a: unknown[]) => sent(...a) }));
vi.mock("../voice/composer", () => ({
  createVoiceComposer: () => ({ el: document.createElement("div"), focus: () => {}, destroy: () => {}, controller: { noteRoomConversation: () => {}, release: async () => "" } }),
}));
const toasted = vi.fn();
vi.mock("./toast", () => ({ toast: (...a: unknown[]) => toasted(...a) }));

let installed = false;
async function setup() {
  const gesture = await import("../drag/gesture");
  (await import("../chat")).replaceThread("p", []);
  if (!installed) gesture.installDragToChat();
  installed = true;
  const { withHelpAsk } = await import("./helpAsk");
  const control = document.createElement("div");
  control.className = "field";
  const name = document.createElement("span");
  name.textContent = "Autonomy level";
  control.append(name, " Teammate");
  const other = document.createElement("p");
  other.textContent = "Fine-tune this level";
  for (const el of [control, name]) vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, right: 400, bottom: 90 } as DOMRect);
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) { return [this.startContainer.parentElement!.getBoundingClientRect()] as unknown as DOMRectList; });
  vi.spyOn(other, "getBoundingClientRect").mockReturnValue({ left: 100, top: 300, right: 400, bottom: 320 } as DOMRect);
  document.body.append(withHelpAsk(control, name, "the autonomy level"), other);
  return { gesture, control, ask: name.querySelector<HTMLButtonElement>("button.help-ask")! };
}

beforeEach(() => {
  sent.mockClear();
  toasted.mockClear();
  app.state.selected = "p";
  app.state.projects = [project];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("the ? help icon", () => {
  it("is Tabler's help-square, named for what it asks about", async () => {
    const { ask } = await setup();
    expect([...ask.querySelectorAll("path")].map((x) => x.getAttribute("d"))).toEqual([
      "M3 5a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v14a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-14",
      "M12 16v.01",
      "M12 13a2 2 0 0 0 .914 -3.782a1.98 1.98 0 0 0 -2.414 .483",
    ]);
    expect(ask.querySelector("metadata")?.innerHTML).toContain("Permission is hereby granted");
    expect(ask.getAttribute("aria-label")).toBe("Ask about the autonomy level");
    expect(ask.hidden).toBe(false);
  });

  it("adds no text to the name it sits beside", async () => {
    const { control } = await setup();
    expect(control.querySelector("span")!.textContent).toBe("Autonomy level");
  });

  it("boxes its own control for half a second, then asks the Concierge about it in the Ask window", async () => {
    const { gesture, ask } = await setup();
    ask.click();
    const box = document.querySelector<HTMLElement>(".yk-box.yk-box-help")!;
    expect(box).not.toBeNull();
    // Around the control, with a little room, and nothing else.
    expect([box.style.left, box.style.top, box.style.width, box.style.height]).toEqual(["94px", "44px", "312px", "52px"]);
    vi.advanceTimersByTime(gesture.HELP_BOX_MS - 1);
    expect(document.querySelector(".yk-pop")).toBeNull();
    vi.advanceTimersByTime(1);
    const pop = document.querySelector<HTMLElement>(".yk-pop")!;
    expect(pop.textContent).toContain("Ask");
    const { OPENING_GRACE_MS } = await import("../drag/popover");
    await vi.advanceTimersByTimeAsync(OPENING_GRACE_MS);
    expect(sent).toHaveBeenCalledTimes(1);
    const [to, text, block] = sent.mock.calls[0]!;
    expect(to).toBe(project);
    expect(text).toBe("Tell me about this.");
    expect(block).toContain("Autonomy level Teammate");
    expect(block).not.toContain("Fine-tune this level");
    expect(block).toContain("Project “Demo”, Settings");
    // Closing the Ask window takes the box with it.
    pop.querySelector<HTMLButtonElement>(".yk-pop-close")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".yk-box")).toBeNull();
  });

  it("asks nothing when Esc or a press elsewhere comes while the box draws", async () => {
    const { gesture, ask } = await setup();
    ask.click();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(document.querySelector(".yk-box")).toBeNull();
    ask.click();
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
    await vi.advanceTimersByTimeAsync(gesture.HELP_BOX_MS * 10);
    expect(document.querySelector(".yk-pop")).toBeNull();
    expect(sent).not.toHaveBeenCalled();
  });

  it("pressed again while its box draws (Enter, Space), opens one Ask window and asks once", async () => {
    const { gesture, control, ask } = await setup();
    control.hidden = true;
    ask.click();
    ask.click();
    expect(document.querySelectorAll(".yk-box")).toHaveLength(1);
    const { OPENING_GRACE_MS } = await import("../drag/popover");
    await vi.advanceTimersByTimeAsync(gesture.HELP_BOX_MS + OPENING_GRACE_MS);
    expect(document.querySelectorAll(".yk-pop")).toHaveLength(1);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![2], "none of its text shows, so its name goes").toContain('"text":"the autonomy level"');
    document.querySelector<HTMLButtonElement>(".yk-pop-close")!.click();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("with no project open, says so instead of boxing anything", async () => {
    const { ask } = await setup();
    app.state.selected = null;
    ask.click();
    expect(document.querySelector(".yk-box")).toBeNull();
    expect(toasted).toHaveBeenCalledWith("Open a project to ask its Concierge about this.");
  });
});
