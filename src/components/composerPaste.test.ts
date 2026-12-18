// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

let sendFails = false;
const q = { id: "q", name: "Site", folder: "/s", kitchen: { host: "local", name: "site" }, chief: "AD" };
const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send" && sendFails) throw { kind: "send", message: "offline" };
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
  state: { role: "host", projects: [p, q], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

const LONG = Array.from({ length: 30 }, (_, i) => `Transcript line ${i + 1}: what the customer said.`).join("\n");

/** Paste `text` into the box; true when the composer took it over. */
function paste(text: string): boolean {
  const box = document.querySelector<TextBox>(".vc-text")!;
  box.focus();
  const e = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? text : "") } });
  box.dispatchEvent(e);
  return e.defaultPrevented;
}

async function setup() {
  const { composer } = await import("./composer");
  const { observeStop } = await import("../stopSignal");
  observeStop(false);
  const draw = () => document.body.replaceChildren(composer(p as never));
  app.render.mockImplementation(draw);
  draw();
  return { send: () => document.querySelector<HTMLButtonElement>(".vc-send")!, box: () => document.querySelector<TextBox>(".vc-text")! };
}

describe("a long paste in the composer", () => {
  beforeEach(() => {
    vi.resetModules();
    sendFails = false;
    call.mockClear();
    store.clear();
    document.body.replaceChildren();
  });

  it("becomes a pill inside the box, and the agent still gets every word", async () => {
    const { send, box } = await setup();
    expect(paste(LONG)).toBe(true);
    const pill = document.querySelector(".vc-box .paste-pill")!;
    expect(pill.textContent).toContain("Pasted text #1");
    expect(pill.textContent).toContain("30 lines");
    expect(pill.textContent).toContain("Transcript line 1");
    expect(box().value).toBe("");
    // The paste alone is a message.
    expect(send().disabled).toBe(false);
    box().value = "Summarise this call";
    box().dispatchEvent(new Event("input"));
    send().click();
    await flush();
    expect(call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: `Summarise this call\n\n\`\`\`pasted\n${LONG}\n\`\`\`` }));
    expect(document.querySelector(".paste-pill")).toBeNull();
    expect(send().disabled).toBe(true);
  });

  it("sends a pasted @name as context without adding a recipient", async () => {
    const { send, box } = await setup();
    expect(paste(`@site said this first.\n${LONG}`)).toBe(true);
    box().value = "@AD summarise this call";
    box().dispatchEvent(new Event("input"));
    send().click();
    await flush();
    const delivered = call.mock.calls.filter(([cmd]) => cmd === "chat_send");
    expect(delivered).toEqual([["chat_send", expect.objectContaining({ to: "p", text: expect.stringContaining("@site said this first.") })]]);
    expect(delivered[0][1]).not.toHaveProperty("groupId");
  });

  it("leaves a short paste in the box as typed words", async () => {
    await setup();
    expect(paste("a short line")).toBe(false);
    expect(document.querySelector(".paste-pill")).toBeNull();
  });

  it("opens with Show as regular text, which puts the words back where the caret is", async () => {
    const { box } = await setup();
    box().value = "Before  after";
    box().dispatchEvent(new Event("input"));
    box().setSelectionRange(7, 7);
    paste(LONG);
    document.querySelector<HTMLButtonElement>(".paste-open")!.click();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-label")).toBe("Pasted text #1");
    expect(dialog.querySelector(".paste-body")!.textContent).toBe(LONG);
    [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Show as regular text")!.click();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector(".paste-pill")).toBeNull();
    expect(box().value).toBe(`Before ${LONG} after`);
    expect(box().selectionStart).toBe(7 + LONG.length);
  });

  it("copies the whole paste from its dialog, and Escape closes it", async () => {
    await setup();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    paste(LONG);
    document.querySelector<HTMLButtonElement>(".paste-open")!.click();
    const copy = document.querySelector<HTMLButtonElement>(".paste-copy")!;
    copy.click();
    await flush();
    expect(writeText).toHaveBeenCalledWith(LONG);
    expect(copy.textContent).toBe("Copied");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement?.classList.contains("paste-open")).toBe(true);
  });

  it("stays when the message couldn't be sent, and belongs to the project it was pasted in", async () => {
    const { composer } = await import("./composer");
    const { send } = await setup();
    sendFails = true;
    paste(LONG);
    send().click();
    await flush();
    expect(call).toHaveBeenCalledWith("chat_send", expect.anything());
    expect(document.querySelector(".paste-pill")).not.toBeNull();
    // Another project's box has no pill; coming back shows it again.
    document.body.replaceChildren(composer(q as never));
    await flush();
    expect(document.querySelector(".paste-pill")).toBeNull();
    document.body.replaceChildren(composer(p as never));
    await flush();
    expect(document.querySelector(".paste-title")!.textContent).toBe("Pasted text #1 · 30 lines");
  });

  it("shown as regular text after the box moved to another project, goes into its own project's draft", async () => {
    const { composer } = await import("./composer");
    const { box } = await setup();
    paste(LONG);
    document.querySelector<HTMLButtonElement>(".paste-open")!.click();
    document.body.append(composer(q as never));
    await flush();
    expect(box().value).toBe("");
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Show as regular text")!.click();
    expect(box().value).toBe("");
    document.body.replaceChildren(composer(p as never));
    await flush();
    expect(box().value).toBe(LONG);
    expect(document.querySelector(".paste-pill")).toBeNull();
  });

  it("turns Windows line endings into plain ones", async () => {
    await setup();
    paste(LONG.replace(/\n/g, "\r\n"));
    document.querySelector<HTMLButtonElement>(".paste-open")!.click();
    expect(document.querySelector(".paste-body")!.textContent).toBe(LONG);
  });

  it("can be removed, and two pastes are numbered and sent in order", async () => {
    const { send } = await setup();
    paste(LONG);
    paste(`${LONG}\nsecond`);
    paste(`${LONG}\nthird`);
    expect([...document.querySelectorAll(".paste-title")].map((t) => t.textContent)).toEqual(["Pasted text #1 · 30 lines", "Pasted text #2 · 31 lines", "Pasted text #3 · 31 lines"]);
    document.querySelector<HTMLButtonElement>('[aria-label="Remove Pasted text #2"]')!.click();
    send().click();
    await flush();
    const text = call.mock.calls.find(([c]) => c === "chat_send")![1]!.text as string;
    expect(text).toBe(`\`\`\`pasted\n${LONG}\n\`\`\`\n\n\`\`\`pasted\n${LONG}\nthird\n\`\`\``);
  });
});
