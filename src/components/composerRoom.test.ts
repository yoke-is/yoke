// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const p = vi.hoisted(() => ({ id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" }));
vi.mock("../app", () => ({
  call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "host", projects: [p], selected: "p", status: new Map(), beads: new Map(), mode: { kind: "view" } },
}));
vi.mock("../voice/backend", async (real) => ({
  ...(await real<typeof import("../voice/backend")>()),
  tauriVoiceBackend: () => ({
    status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
    prepare: async () => {}, start: async () => "Mic", stop: async () => "", openSettings: async () => {}, onEvent: async () => () => {},
  }),
}));

import { cardComposer, type CardComposer } from "../cardComposer";
import { chat } from "../chat";
import { ROOM_NOTICE } from "../voice/controller";
import { takeVoice } from "../voice/holder";
import { composer } from "./composer";

let card: CardComposer;
afterEach(() => { card.destroy(); document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); });

const says = (el: ParentNode) => el.querySelector(".vc-listen")!.textContent!.includes(ROOM_NOTICE);

it.each([["in view", false], ["behind a canvas", true]])("two room answers say why Speak stopped in the box in use, with the card %s and the chat's box built after it", async (_where, hidden) => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  card = cardComposer({ project: "p", card: "demo-1", epic: false, draft: "", send: async () => {} });
  const panel = document.createElement("aside");
  panel.append(card.el);
  document.body.append(panel);
  const main = composer(p as never);
  document.body.append(main);
  await new Promise((r) => setTimeout(r, 0));
  [...card.el.querySelectorAll<HTMLButtonElement>(".vc-row button")].find((b) => b.textContent === "Speak")!.click();
  takeVoice(card.el);
  panel.hidden = hidden;
  chat.onRoomConversation!("p");
  chat.onRoomConversation!("p");
  expect(localStorage.getItem("yoke.voice.mode")).toBe("ptt");
  await vi.waitFor(() => expect([says(card.el), says(main)]).toEqual([!hidden, hidden]));
});
