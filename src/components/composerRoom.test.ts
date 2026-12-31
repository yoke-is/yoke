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

afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); });

/** A card's box and the chat's, built in `order` by modules of their own, both in Speak, the card's used last. */
async function both(order: "card first" | "chat first" | "card alone") {
  vi.resetModules();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  localStorage.setItem("yoke.voice.mode", "speak");
  const { cardComposer } = await import("../cardComposer");
  const { chat } = await import("../chat");
  const { ROOM_NOTICE } = await import("../voice/controller");
  const { takeVoice } = await import("../voice/holder");
  const { composer } = await import("./composer");
  const main = document.createElement("main");
  const drawer = document.createElement("aside");
  document.body.append(main, drawer);
  if (order === "chat first") main.append(composer(p as never));
  const card = cardComposer({ project: "p", card: "demo-1", kind: "task", draft: "", keep: () => {}, send: async () => {} });
  drawer.append(card.el);
  if (order === "card first") main.append(composer(p as never));
  await new Promise((r) => setTimeout(r, 0));
  takeVoice(card.el);
  const says = (el: ParentNode) => !!el.querySelector(".vc-listen")?.textContent!.includes(ROOM_NOTICE);
  return { main, drawer, card, answer: () => chat.onRoomConversation!("p"), says };
}

it.each([
  // order, card behind a canvas, chat on the page, where the notice shows
  ["card first", false, true, "card"],
  ["chat first", false, true, "card"],
  ["card first", true, true, "chat"],
  ["chat first", true, true, "chat"],
  ["card first", true, false, "card"],
  ["chat first", true, false, "card"],
  ["card alone", true, false, "card"],
] as const)("two room answers stop Speak and say why where it will be seen: %s, card hidden %s, chat shown %s: in the %s's box", async (order, hidden, shown, where) => {
  const { main, drawer, card, answer, says } = await both(order);
  drawer.hidden = hidden;
  if (!shown) main.remove();
  answer();
  answer();
  expect(localStorage.getItem("yoke.voice.mode")).toBe("ptt");
  await vi.waitFor(() => expect([says(drawer), says(main)]).toEqual([where === "card", where === "chat"]));
  card.destroy();
});
