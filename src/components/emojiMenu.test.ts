// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const site = { id: "s", name: "Site", folder: "/site", kitchen: { host: "local", name: "site" }, chief: "Sitey" };
const day = 86_400_000;
const libId = (n: number) => `01J${"0".repeat(22)}${n}`;
const library = [
  { id: libId(1), kind: "text", title: "Roadmap notes", mime: "text/plain", size: 10, excerpt: "", added_by: "Ana", added_at: Date.now() - 1 * day },
  { id: libId(2), kind: "url", title: "Brand guide", mime: "", size: 0, excerpt: "", added_by: "Ana", added_at: Date.now() - 2 * day },
  { id: libId(3), kind: "file", title: "Pitch.pdf", mime: "application/pdf", size: 10, excerpt: "", added_by: "Ana", added_at: Date.now() - 3 * day },
  { id: libId(4), kind: "audio", title: "Standup", mime: "audio/webm", size: 10, excerpt: "", added_by: "Ana", added_at: Date.now() - 4 * day },
  { id: libId(5), kind: "text", title: "Pricing draft", mime: "text/plain", size: 10, excerpt: "", added_by: "Ana", added_at: Date.now() - 5 * day },
  { id: libId(6), kind: "text", title: "Hiring plan", mime: "text/plain", size: 10, excerpt: "", added_by: "Ana", added_at: Date.now() - 6 * day },
];
const app = {
  call: vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
    if (cmd === "channels_list") return { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "Design review", at: Date.now() }], placed: {} };
    if (cmd === "library_list") return library;
    if (cmd === "memories_list") return [{ key: "k1", text: "Ship the weekly build on Fridays", priority: null, said: null }];
    if (cmd === "chat_send") return { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" };
    return null;
  }),
  render: vi.fn(),
  refreshProject: vi.fn(),
  setView: vi.fn(),
  setMode: vi.fn(),
  initBeads: vi.fn(),
  showNotice: vi.fn(),
  statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "host", projects: [p, site], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" }, view: "board" },
};
vi.mock("../app", () => app);
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

async function load() {
  app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "marble", role: "eng" }] });
  const { chat } = await import("../chat");
  chat.beadIds.set("p", new Set(["yoke-msd7", "yoke-msd7.1"]));
  chat.beadMarks.set("p", new Map([["yoke-msd7", { epic: true, color: "black", words: "Epic" }], ["yoke-msd7.1", { epic: false, color: "gray", words: "Task" }]]));
  const { composer } = await import("./composer");
  app.render.mockImplementation(() => document.body.replaceChildren(composer(p as never)));
  app.render();
  const box = document.querySelector<TextBox>(".vc-text")!;
  const type = async (value: string) => {
    box.value = value;
    box.setSelectionRange(value.length, value.length);
    box.dispatchEvent(new Event("input"));
    await flush();
  };
  const key = (k: string, init: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
    box.dispatchEvent(e);
    return e;
  };
  const groups = () => [...document.querySelectorAll(".mentions .mention-group-title")].map((t) => t.textContent);
  const rows = () => [...document.querySelectorAll('.mentions [role="option"]')].map((li) => li.textContent);
  const selected = () => document.querySelector('.mentions [aria-selected="true"]')?.textContent;
  return { box, type, key, groups, rows, selected };
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const suggested = () => ($(".emoji-suggestions").hidden ? [] : [...document.querySelectorAll(".emoji-suggestions [role=option]")].map((li) => li.textContent));
const chosen = () => $('.emoji-suggestions [aria-selected="true"]')?.textContent;
const sends = () => app.call.mock.calls.filter(([cmd]) => cmd === "chat_send").length;
const open = () => $<HTMLButtonElement>(".emoji-button").click();
const inPicker = (key: string, keyCode = 0) => {
  const e = new KeyboardEvent("keydown", { key, keyCode, bubbles: true, cancelable: true });
  $(".emoji-search").dispatchEvent(e);
  return e;
};
const find = (words: string) => {
  const search = $<HTMLInputElement>(".emoji-search");
  search.value = words;
  search.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("emoji in the message box", () => {
  beforeEach(() => {
    vi.resetModules();
    app.call.mockClear();
    app.state.selected = "p";
    document.body.replaceChildren();
    store.clear();
  });

  it("suggests names after a colon and puts the picked one at the caret, keeping the words around it", async () => {
    const { box, key } = await load();
    box.value = "so :hap today";
    box.setSelectionRange(7, 7);
    box.dispatchEvent(new Event("input"));
    expect(suggested().slice(0, 2)).toEqual(["😀:grinning:", "😄:smile:"]);
    key("ArrowDown");
    expect(chosen()).toBe("😄:smile:");
    expect(key("Enter").defaultPrevented).toBe(true);
    expect(box.value).toBe("so 😄 today");
    expect([box.selectionStart, box.selectionEnd]).toEqual([5, 5]);
    expect(suggested()).toEqual([]);
    expect(sends()).toBe(0);
    await flush();
    // The next Enter is the message's.
    key("Enter");
    await flush();
    expect(sends()).toBe(1);
  });

  it("where ⌘↩ sends, ⌘↩ takes the suggestion first and sends on the next press", async () => {
    const { box, key, type } = await load();
    const { setCmdReturnSends } = await import("../sendKey");
    setCmdReturnSends(true);
    await type(":hap");
    expect(key("Enter", { metaKey: true }).defaultPrevented).toBe(true);
    expect(box.value).toContain("😀");
    await flush();
    expect(sends()).toBe(0);
    key("Enter", { metaKey: true });
    await flush();
    expect(sends()).toBe(1);
  });

  it("closes on Escape until another colon, so Enter sends the words as typed", async () => {
    const { box, key, type } = await load();
    await type(":hap");
    key("Escape");
    expect(suggested()).toEqual([]);
    await type(":happ");
    expect(suggested()).toEqual([]);
    await type(":happ :tad");
    expect(suggested()).toEqual(["🎉:tada:"]);
    key("Escape");
    key("Enter");
    await flush();
    expect(sends()).toBe(1);
    expect(app.call.mock.calls.find(([cmd]) => cmd === "chat_send")![1]).toMatchObject({ text: ":happ :tad" });
    expect(box.value).toBe("");
  });

  it("lets Enter send once the selection has left the name with no edit", async () => {
    const { box, key, type } = await load();
    await type("ok :hap");
    expect(suggested()).not.toEqual([]);
    // As ⌘A does.
    box.setSelectionRange(0, 7);
    key("Enter");
    await flush();
    expect(suggested()).toEqual([]);
    expect(sends()).toBe(1);
  });

  it("closes as soon as the selection leaves the name, and never fills in another one", async () => {
    const { box, key, type } = await load();
    await type(":tad ok\n:hap");
    box.setSelectionRange(0, 12);
    document.dispatchEvent(new Event("selectionchange"));
    expect(suggested()).toEqual([]);
    // At the end of another name, before the page has said the caret moved.
    await type(":tad ok\n:hap");
    box.setSelectionRange(4, 4);
    key("Tab");
    expect(box.value).toBe(":tad ok\n:hap");
    // Where the caret stays put, so does the list.
    await type("so :hap");
    document.dispatchEvent(new Event("selectionchange"));
    expect(suggested()).not.toEqual([]);
  });

  it("listens to the page's selection only while suggestions are open", async () => {
    const { key, type } = await load();
    const on = vi.spyOn(document, "addEventListener"), off = vi.spyOn(document, "removeEventListener");
    const heard = (spy: typeof on | typeof off) => new Set(spy.mock.calls.filter(([what]) => what === "selectionchange").map(([, f]) => f));
    await type(":hap");
    await type(":happ");
    expect(heard(on).size).toBe(1);
    off.mockClear();
    key("Escape");
    expect(heard(off)).toEqual(heard(on));
  });

  it("points the box at the chosen row, and lets go when the draft is sent with no input event", async () => {
    const { box, type } = await load();
    const row = () => document.getElementById(box.getAttribute("aria-activedescendant") ?? "");
    await type(":hap");
    expect(row()?.getAttribute("aria-selected")).toBe("true");
    // Voice sends by itself, the box still focused.
    box.value = "";
    box.dispatchEvent(new Event("yoke:draft-replaced"));
    expect(document.querySelector<HTMLElement>(".emoji-suggestions")!.hidden).toBe(true);
    expect(["role", "aria-multiline", "aria-expanded", "aria-controls", "aria-activedescendant"].map((a) => box.getAttribute(a))).toEqual(["textbox", "true", null, null, null]);
  });

  it("stays open for a press on its own edge", async () => {
    await load();
    open();
    for (const [sel, kept] of [[".emoji-name", true], [".emoji-picker", true], [".emoji-search", false]] as const) {
      const e = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      $(sel).dispatchEvent(e);
      expect(e.defaultPrevented, sel).toBe(kept);
    }
  });

  it("writes a name typed colon to colon, and leaves one it doesn't know", async () => {
    const { box, type } = await load();
    await type(":tada");
    await type(":tada:");
    expect(box.value).toBe("🎉");
    await type("🎉 :zzzq:");
    expect(box.value).toBe("🎉 :zzzq:");
  });

  it("puts an emoji from the picker where the caret was, over what was selected, with focus back in the box", async () => {
    const { box, type } = await load();
    await type("ship it now");
    box.setSelectionRange(5, 7);
    open();
    expect(document.activeElement).toBe($(".emoji-search"));
    expect($(".emoji-button").getAttribute("aria-expanded")).toBe("true");
    find("rocket");
    expect(inPicker("Enter").defaultPrevented).toBe(true);
    expect(box.value).toBe("ship 🚀 now");
    expect([box.selectionStart, box.selectionEnd]).toEqual([7, 7]);
    expect(document.activeElement).toBe(box);
    expect($(".emoji-picker")).toBeNull();
    expect(sends()).toBe(0);
  });

  it("picks on Return, not on the one that takes an input method's word, whose other keys do nothing either", async () => {
    const { box, type } = await load();
    await type("hello ");
    open();
    find("rocket");
    const on = $(".emoji-search").getAttribute("aria-activedescendant");
    for (const k of ["ArrowRight", "Enter", "Escape"]) expect(inPicker(k, 229).defaultPrevented).toBe(false);
    expect([box.value, $(".emoji-search").getAttribute("aria-activedescendant")]).toEqual(["hello ", on]);
    inPicker("Enter");
    expect(box.value).toBe("hello 🚀");
  });

  it("moves with the arrows, names what it is on, and Escape leaves the draft as it was", async () => {
    const { box, type } = await load();
    await type("hello");
    open();
    const on = () => $(`#${$(".emoji-search").getAttribute("aria-activedescendant")}`).getAttribute("aria-label");
    expect(on()).toBe("thumbsup");
    inPicker("ArrowRight");
    expect(on()).toBe("thumbsdown");
    expect($(".emoji-name").textContent).toBe(":thumbsdown:");
    inPicker("Escape");
    expect($(".emoji-picker")).toBeNull();
    expect(box.value).toBe("hello");
    expect(document.activeElement).toBe(box);
  });

  it("says when nothing matches, and Enter there neither writes nor sends", async () => {
    const { box, type } = await load();
    await type("hello");
    open();
    find("zzzq");
    expect($(".emoji-name").textContent).toBe("No emoji by that name");
    inPicker("Enter");
    expect(box.value).toBe("hello");
    expect(sends()).toBe(0);
  });

  it("doesn't put an emoji picked for one project in another's draft", async () => {
    const { box, type } = await load();
    await type("hello");
    open();
    app.state.selected = "s";
    const { composer } = await import("./composer");
    find("rocket");
    // The other project's draft comes into the same box.
    composer(site as never);
    await flush();
    expect(box.disabled).toBe(false);
    expect($(".emoji-picker")).not.toBeNull();
    inPicker("Enter");
    expect(box.value).not.toContain("🚀");
  });
});
