// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const mic = vi.hoisted(() => ({ said: "", tell: (_: unknown) => {} }));
vi.mock("./voice/backend", async (real) => ({
  ...(await real<typeof import("./voice/backend")>()),
  tauriVoiceBackend: () => ({
    status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
    prepare: async () => {}, start: async () => "Mic", stop: async () => { if (mic.said) { mic.tell({ type: "partial", text: mic.said }); mic.tell({ type: "final", text: "" }); } return ""; }, openSettings: async () => {},
    onEvent: async (cb: (e: unknown) => void) => { mic.tell = cb; return () => {}; },
  }),
}));

import { cardComposer, type CardComposer } from "./cardComposer";
import { chat } from "./chat";
import { dropVoice, holdsVoice, takeVoice } from "./voice/holder";
import type { TextBox } from "./voice/textBox";
import { ROOM_NOTICE } from "./voice/controller";
import { setCmdReturnSends } from "./sendKey";

let card: CardComposer | null = null;
afterEach(() => { card?.destroy(); card?.el.remove(); card = null; mic.said = ""; chat.onRoomConversation = null; setCmdReturnSends(false); localStorage.clear(); vi.restoreAllMocks(); });

const open = async (mode: string, draft = "", send = vi.fn(async () => {}), voiceNote?: HTMLElement & { said: HTMLElement }, keep = vi.fn()) => {
  localStorage.setItem("yoke.voice.mode", mode);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  card = cardComposer({ project: "p", card: "demo-1", epic: false, draft, keep, send, voiceNote });
  document.body.append(card.el);
  await new Promise((r) => setTimeout(r, 0));
  card.shown();
  return { el: card.el, send, keep, box: card.el.querySelector<TextBox>(".vc-text")! };
};

it("counts its own project's room conversation, and leaves another's to the chat", async () => {
  const inChat = vi.fn();
  chat.onRoomConversation = inChat;
  const { el } = await open("speak");
  chat.onRoomConversation!("other");
  expect(inChat).toHaveBeenCalledExactlyOnceWith("other");
  chat.onRoomConversation!("p");
  chat.onRoomConversation!("p");
  expect(localStorage.getItem("yoke.voice.mode")).toBe("ptt");
  await vi.waitFor(() => expect(el.querySelector(".vc-listen")!.textContent).toContain(ROOM_NOTICE));
});

it("puts words handed back ahead of the card's draft, and sends them all with Send", async () => {
  const { el, box, send } = await open("send", "Then tell Ana.");
  expect(box.value).toBe("Then tell Ana.");
  card!.handBack("Ship the memo.");
  expect(box.value).toBe("Ship the memo. Then tell Ana.");
  card!.handBack("And Bo.", true);
  expect(box.value).toBe("Ship the memo. Then tell Ana. And Bo.");
  el.querySelector<HTMLButtonElement>(".vc-send")!.click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith("Ship the memo. Then tell Ana. And Bo."));
});

it("gives back only the words still being heard when it closes: the typed ones are kept already", async () => {
  const { el, box, keep } = await open("speak");
  box.value = "Ship the memo.";
  box.dispatchEvent(new Event("input"));
  expect(keep).toHaveBeenLastCalledWith("Ship the memo.");
  box.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  card!.shown();
  el.dispatchEvent(new Event("focusin", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 0));
  mic.said = "Then tell Ana.";
  expect(await card!.release()).toBe("Then tell Ana.");
  expect(keep).toHaveBeenLastCalledWith("Ship the memo.");
});

it("has the voice note control among its tools, and adds a note's words after the draft", async () => {
  const control = Object.assign(document.createElement("span"), { said: document.createElement("p") });
  const { el, box, send } = await open("send", "Then tell Ana.", undefined, control);
  expect(el.querySelector(".vc-tools")!.contains(control)).toBe(true);
  expect(el.contains(control.said)).toBe(true);
  card!.addWords("lib-1 Ship the memo.");
  expect(box.value).toBe("Then tell Ana. lib-1 Ship the memo.");
  el.querySelector<HTMLButtonElement>(".vc-send")!.click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith("Then tell Ana. lib-1 Ship the memo."));
});

it("keeps a note's words for Send, and doesn't take the voice from the box used since", async () => {
  const { box } = await open("speak");
  const other = document.createElement("textarea");
  document.body.append(other);
  other.focus();
  takeVoice(other);
  card!.addWords("lib-1 Ship the memo.");
  expect(box.value).toBe("lib-1 Ship the memo.");
  expect(holdsVoice(other)).toBe(true);
  expect(document.activeElement).toBe(other);
  takeVoice(card!.el);
  card!.addWords("And tell Ana.");
  expect(card!.el.contains(document.activeElement)).toBe(true);
  // Speak listens on; what was said in the note isn't sent by a pause.
  await vi.waitFor(() => expect(card!.el.querySelector(".vc-listen")!.textContent).toContain("press Send"));
  dropVoice(card!.el);
  other.remove();
});

it.each([false, true])("uses the selected send key in a task card (command Return: %s)", async (cmd) => {
  const { el, box, send } = await open("send", "Ship the memo.");
  setCmdReturnSends(cmd);
  expect(el.querySelector(".send-key-hint")).not.toBeNull();
  const press = (mods: KeyboardEventInit = {}) => {
    const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...mods });
    box.dispatchEvent(key);
    return key.defaultPrevented;
  };
  expect(press({ shiftKey: true })).toBe(false);
  if (cmd) expect(press()).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(press({ metaKey: cmd })).toBe(true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith("Ship the memo."));
});
