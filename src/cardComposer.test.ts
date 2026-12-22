// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

vi.mock("./voice/backend", async (real) => ({
  ...(await real<typeof import("./voice/backend")>()),
  tauriVoiceBackend: () => ({
    status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
    prepare: async () => {}, start: async () => "Mic", stop: async () => "", openSettings: async () => {},
    onEvent: async () => () => {},
  }),
}));

import { cardComposer, type CardComposer } from "./cardComposer";
import { chat } from "./chat";
import type { TextBox } from "./voice/textBox";
import { ROOM_NOTICE } from "./voice/controller";
import { dropVoice, takeVoice } from "./voice/holder";

let card: CardComposer | null = null;
afterEach(() => { card?.destroy(); card?.el.remove(); card = null; chat.onRoomConversation = null; localStorage.clear(); vi.restoreAllMocks(); });

const open = async (mode: string, draft = "", send = vi.fn(async () => {})) => {
  localStorage.setItem("yoke.voice.mode", mode);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  card = cardComposer({ project: "p", card: "demo-1", epic: false, draft, send });
  document.body.append(card.el);
  await new Promise((r) => setTimeout(r, 0));
  card.shown();
  return { el: card.el, send, box: card.el.querySelector<TextBox>(".vc-text")! };
};

it("counts room conversation against the box in use, and says there why Speak was turned off", async () => {
  const inChat = vi.fn();
  chat.onRoomConversation = inChat;
  const { el } = await open("speak");
  chat.onRoomConversation!("p");
  expect(inChat).toHaveBeenCalledTimes(1);
  takeVoice(el);
  chat.onRoomConversation!("p");
  chat.onRoomConversation!("p");
  expect(inChat).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem("yoke.voice.mode")).toBe("ptt");
  await vi.waitFor(() => expect(el.querySelector(".vc-listen")!.textContent).toContain(ROOM_NOTICE));
  dropVoice(el);
  chat.onRoomConversation!("other");
  expect(inChat).toHaveBeenCalledTimes(2);
});

it("puts words handed back ahead of the card's draft, and sends them all with Send", async () => {
  const { el, box, send } = await open("send", "Then tell Ana.");
  expect(box.value).toBe("Then tell Ana.");
  card!.handBack("Ship the memo.");
  expect(box.value).toBe("Ship the memo. Then tell Ana.");
  el.querySelector<HTMLButtonElement>(".vc-send")!.click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith("Ship the memo. Then tell Ana."));
});
