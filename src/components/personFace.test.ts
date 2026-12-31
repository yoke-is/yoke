// @vitest-environment happy-dom
// A person's picture and their name on a message both open their side panel, in the channel and in
// a thread, for the project's owner and for someone invited.
import { beforeEach, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const members = [
  { id: "m1", name: "Mark Smith", admitted: true, role: "owner" },
  { id: "m2", name: "Tamsin Reed", admitted: true, role: "owner" },
];
const photo = "data:image/png;base64,YW5h";
const call = vi.fn(async (cmd: string): Promise<unknown> => {
  if (cmd === "room_view") return { online: true, members, held: [] };
  if (cmd === "auth_person") return { user_id: "user_1", name: "Ana Lee", email: "ana@example.com", org: null, org_name: null };
  if (cmd === "auth_photo") return photo;
  if (cmd === "host_name") return "Ana at the Mac";
  return null;
});
const app = {
  call, render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(),
  selectedProject: () => p,
  state: {
    role: "host", relayUp: true, joined: [] as unknown[], projects: [p], selected: "p" as string | null,
    status: new Map<string, unknown>(), beads: new Map(), rooms: new Map(), mode: { kind: "view" },
  },
};
vi.mock("../app", () => app);
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const quote = (id: string) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: "Owner", text: "x" })}\n[End quoted Yoke message]`;
const mark = { id: "m1", name: "Mark Smith", role: "guest" };
const thread = [
  { type: "sent", id: "own", at: 1, text: "Who can check the copy?", to: "p", label: "AD" },
  { type: "reply", id: "own", at: 2, file: "own.md", seq: null, is_final: true, text: "Mark can." },
  { type: "sent", id: "his", at: 3, text: "I'll take it.", to: "p", label: "AD", author: mark },
  { type: "reply", id: "his", at: 4, file: "his.md", seq: null, is_final: true, text: "Thanks." },
  { type: "sent", id: "under", at: 5, text: "Done, two typos fixed.", to: "p", label: "AD", author: mark, context: quote("own") },
  { type: "reply", id: "under", at: 6, file: "under.md", seq: null, is_final: true, text: "Shipped." },
];

beforeEach(async () => {
  vi.resetModules();
  (await import("../scrollStill")).STILL.ms = 0;
  store.clear();
  app.state.joined = [];
  app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }] });
});

/** The chat with each thread's messages under it, and what a message's picture and name do. */
async function open() {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const { personPanel } = await import("./personPanel");
  chat.threads.set("p", thread as never);
  const draw = () => document.body.replaceChildren(chatView(p as never), ...[personPanel(p as never)].filter((x) => x !== null));
  for (let i = 0; i < 3; i++) {
    draw();
    await new Promise((r) => setTimeout(r, 0));
  }
  const on = (id: string, part: "face" | "pill") => document.querySelector<HTMLElement>(`[data-msg="${id}"] > .who > .person-${part}`)!;
  return {
    on,
    draw,
    press(id: string, part: "face" | "pill") { on(id, part).click(); draw(); },
    title: () => document.querySelector(".person-panel .side-panel-head h3")?.textContent ?? null,
    pressed: (id: string) => on(id, "pill").getAttribute("aria-pressed"),
  };
}

it.each([
  ["in the channel", "his"],
  ["in a thread", "under"],
])("someone else's picture and name both open their panel, and close it again, %s", async (_, id) => {
  const { press, title, pressed } = await open();
  for (const [first, second] of [["face", "pill"], ["pill", "face"]] as const) {
    expect(title()).toBeNull();
    press(id, first);
    expect(title()).toBe("Mark Smith");
    expect(pressed(id)).toBe("true");
    press(id, second);
    expect(pressed(id)).toBe("false");
  }
}, 20_000);

it("your own picture and name open your panel, under the name and photo you signed in with", async () => {
  const signin = await import("../signin");
  await signin.loadPerson();
  try {
    const { press, title } = await open();
    for (const part of ["face", "pill"] as const) {
      press("own", part);
      expect(title()).toBe("Ana Lee");
      expect(document.querySelector(".person-panel .person-head img")?.getAttribute("src")).toBe(photo);
      press("own", part);
      expect(title()).toBeNull();
    }
  } finally {
    signin.resetSignIn();
  }
}, 20_000);

it("signed out, your messages say You and your panel has this Mac's name for you", async () => {
  const { on, press, draw, title } = await open();
  const pill = on("own", "pill");
  expect([pill.textContent, pill.getAttribute("aria-description"), pill.title]).toEqual(["You", "About you", ""]);
  press("own", "face");
  // The Mac's name is read once the panel asks for it.
  await new Promise((r) => setTimeout(r, 0));
  draw();
  expect(title()).toBe("Ana at the Mac");
}, 20_000);

it("signed out, the card over your picture or You has this Mac's name for you too", async () => {
  const { on, draw } = await open();
  const { installPersonCard, redrawPersonCard, CARD_OPEN_MS } = await import("./personCard");
  installPersonCard();
  // happy-dom lays nothing out, and a card opens only beside something in view.
  const box = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.matches(".person-card") ? new DOMRect(0, 0, 220, 160) : this.matches(".person-face, .person-pill") ? new DOMRect(260, 400, 34, 34) : new DOMRect();
  });
  let x = 0;
  const over = (el: Element) => el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", clientX: ++x }));
  const cards = () => [...document.querySelectorAll(".person-card")].map((c) => c.getAttribute("aria-label"));
  for (const part of ["face", "pill"] as const) {
    draw();
    over(on("own", part));
    await vi.waitFor(() => expect(document.querySelector(".person-card")).not.toBeNull(), CARD_OPEN_MS * 5);
    // The Mac's name is read once the card asks for it.
    await new Promise((r) => setTimeout(r, 0));
    redrawPersonCard();
    expect(cards()).toEqual(["About Ana at the Mac"]);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    over(document.body);
  }
  box.mockRestore();
}, 20_000);

it.each([["words", "On its way"], ["a picture", "Attached:\n- /tmp/yoke/shot.png\n\n![shot.png](data:image/png;base64,YW5h)"]])("your picture and name open your panel on a message still sending, and stay open and focused once it is sent: %s", async (_, text) => {
  const { draw, title } = await open();
  const { chat } = await import("../chat");
  const { keepingFocus } = await import("../dom");
  const on = (row: string, part: string) => document.querySelector<HTMLElement>(`${row} > .who > .person-${part}`)!;
  chat.sending.set("p", [{ id: "new", at: 7, text, channel: "general" }]);
  draw();
  for (const part of ["face", "pill"]) {
    on(".msg.pending", part).click();
    draw();
    expect(title(), part).not.toBeNull();
    if (part === "face") on(".msg.pending", part).click();
    draw();
  }
  on(".msg.pending", "pill").focus();
  chat.sending.delete("p");
  chat.threads.set("p", [...thread, { type: "sent", id: "new", at: 7, text, to: "p", label: "AD" }] as never);
  keepingFocus(draw);
  expect(title()).not.toBeNull();
  expect(document.activeElement).toBe(on('[data-msg="new"]', "pill"));
}, 20_000);

it("someone invited opens the owner's panel and their own the same way", async () => {
  app.state.joined = [{ member: "m1", room: "p", name: "Mark Smith", outbox: [], admitted: true, access: "owner", host: { name: "Ana Lee" }, host_id: "h1" }];
  const { press, title } = await open();
  for (const [id, name] of [["own", "Ana Lee"], ["his", "Mark Smith"]]) {
    for (const part of ["face", "pill"] as const) {
      press(id, part);
      expect(title()).toBe(name);
      press(id, part);
      expect(title()).toBeNull();
    }
  }
}, 20_000);
