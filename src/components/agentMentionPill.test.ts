// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const imac = { id: "q", name: "Acme", folder: "/a", kitchen: { host: "imac.local", name: "acme" }, chief: "AP" };
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") return { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" };
  return null;
});
const app = {
  call,
  render: vi.fn(),
  refreshProject: vi.fn(),
  setView: vi.fn(),
  setMode: vi.fn(),
  initBeads: vi.fn(),
  showNotice: vi.fn(),
  statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "host", relayUp: true, joined: null as unknown, projects: [p, imac], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const settle = () => new Promise((r) => setTimeout(r, 0));
const TEXT = "@Dragon ask @ap and @hazel";

/** Each pill: its icon's label, the words it shows (without the hidden @) and its whole text. */
function pills(selector: string) {
  return [...document.querySelectorAll<HTMLElement>(selector)].map((pill) => {
    const words = pill.cloneNode(true) as HTMLElement;
    words.querySelectorAll(".mention-at").forEach((at) => at.remove());
    const shown = words.textContent;
    return { icon: pill.querySelector(".kind")?.getAttribute("aria-label") ?? null, shown, text: pill.textContent };
  });
}

const EXPECTED = [
  { icon: "Claude Code", shown: "Dragon", text: "@Dragon" },
  { icon: "Gemini", shown: "AP", text: "@AP" },
  { icon: "Codex", shown: "hazel", text: "@hazel" },
];

describe("an agent's @mention", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    store.clear();
    document.body.replaceChildren();
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous", state: "idle", backend: "claude" }, { name: "Dragon", role: "eng", state: "idle", backend: "claude" }, { name: "hazel", role: "eng", state: "idle", backend: "codex" }] });
    app.state.status.set("q", { agents: [{ name: "sous", role: "sous", state: "idle", backend: "gemini" }] });
  });

  it("draws as one pill in a message, a local agent, another Mac's Concierge and a lower-case name alike, its @ hidden but kept", async () => {
    const { chat } = await import("../chat");
    const view = await import("./chatView");
    chat.threads.set("p", [{ type: "sent", id: "s1", at: 1, text: TEXT, to: "p", label: "AD" }] as never);
    for (let i = 0; i < 2; i++) {
      document.body.replaceChildren(view.chatView(p as never));
      await settle();
    }
    expect(pills(".msg .bubble .agent-pill")).toEqual(EXPECTED);
    expect(document.querySelectorAll(".msg .bubble .mention")).toHaveLength(0);
    // A copy of the message keeps each @mention.
    expect(document.querySelector(".msg .bubble")!.textContent).toContain("@Dragon ask @AP and @hazel");
  });

  it("shows another project's Concierge in its own state, though every Concierge is a sous, and keeps it on a redraw", async () => {
    const roster = (state: string) => [{ name: "sous", role: "sous", state, active: state === "busy" ? "t1" : null, backend: "gemini" }];
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous", state: "busy", active: "t0", backend: "claude" }] });
    app.state.status.set("q", { agents: roster("idle") });
    const { chat } = await import("../chat");
    const view = await import("./chatView");
    // Answered, the turn is settled: a redraw keeps its nodes and only repaints its pills.
    chat.threads.set("p", [{ type: "sent", id: "s1", at: 1, text: "ask @AP", to: "p", label: "AD" }, { type: "reply", id: "s1", at: 2, file: "s1.md", seq: null, is_final: true, text: "On it." }] as never);
    const draw = async () => {
      document.body.replaceChildren(view.chatView(p as never));
      await settle();
    };
    const ap = () => document.querySelector<HTMLElement>(".msg .bubble .agent-pill")!;
    await draw();
    expect([ap().dataset.project, ap().title]).toEqual(["q", "idle"]);
    const first = ap();
    await draw();
    expect(ap()).toBe(first);
    expect(ap().title).toBe("idle");
    app.state.status.set("q", { agents: roster("busy") });
    await draw();
    expect(ap()).toBe(first);
    expect(ap().title).toMatch(/^working/);
  });

  it("leaves an agent's name inside code plain in the draft", async () => {
    const { draftMarks } = await import("./composer");
    const draft = "run `@Dragon` then @Dragon";
    const runs = draftMarks(draft, [{ text: "run `", mention: false }, { text: "@Dragon", mention: true }, { text: "` then ", mention: false }, { text: "@Dragon", mention: true }], () => "claude");
    expect(runs.filter((r) => r.mark === "pill")).toEqual([{ text: "@Dragon", mark: "pill", agent: "claude" }]);
    expect(runs.map((r) => r.text).join("")).toBe(draft);
  });

  it("draws as the same pill in the composer, while the draft keeps the words as typed", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = TEXT;
    text.selectionStart = text.selectionEnd = TEXT.length;
    text.dispatchEvent(new Event("input", { bubbles: true }));
    const asTyped = EXPECTED.map((e, i) => (i === 1 ? { ...e, shown: "ap", text: "@ap" } : e));
    expect(pills(".vc-text .vc-mark.agent-mention")).toEqual(asTyped);
    expect(pills(".vc-ghost-draft .vc-mark.agent-mention")).toEqual(asTyped);
    expect(text.value).toBe(TEXT);
    expect(document.querySelector(".vc-ghost-draft")!.textContent).toBe(TEXT);
  });
});
