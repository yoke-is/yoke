// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createChat, type ChatState } from "./chat";
import { preparePhoto } from "./photo";
vi.mock("./photo", async importOriginal => ({ ...await importOriginal<typeof import("./photo")>(), preparePhoto: vi.fn() }));
const photo = "data:image/jpeg;base64,/9j/2Q==";
const state = (id = "p1"): ChatState => ({ project: { id, name: id }, events: [], link: { kind: "connected", mac: "studio" }, stop: { button: [], bar: null } });
const flush = async () => { for (let n = 0; n < 12; n++) await Promise.resolve(); };
function setup() {
  const send = vi.fn().mockResolvedValue("c1");
  const chat = createChat({ send, withdraw: vi.fn(), read: vi.fn().mockResolvedValue({ state: "queued" }), fetch: vi.fn(async () => "f1"), drop: vi.fn(), back: vi.fn(), voiceUsed: vi.fn(), voice: { start: vi.fn(), stop: vi.fn(), cancel: vi.fn(), speak: vi.fn(), hush: vi.fn() } });
  document.body.replaceChildren(chat.el); chat.update(state());
  const button = (name: string) => [...chat.el.querySelectorAll("button")].find(b => b.textContent === name)!;
  const box = chat.el.querySelector("textarea")!;
  const type = (text: string) => { box.value = text; box.dispatchEvent(new Event("input")); };
  const pick = () => {
    button("Photo").click();
    const input = chat.el.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.accept).toBe("image/*"); expect(input.getAttribute("capture")).toBe("environment");
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["fake"], "photo.jpg", { type: "image/jpeg" })] });
    input.dispatchEvent(new Event("change"));
  };
  return { chat, send, button, box, type, pick };
}
afterEach(() => { document.body.replaceChildren(); vi.resetAllMocks(); });
it("sends the photo with its line, keeps it through a failed send, and shows the Mac copy once", async () => {
  vi.mocked(preparePhoto).mockResolvedValue(photo);
  const { chat, send, button, type, pick } = setup();
  type("Check this garden bed"); pick(); await flush();
  expect(chat.el.querySelector<HTMLImageElement>('.chat-photo img')?.src).toBe(photo);
  expect(button("Speak").disabled).toBe(true);
  send.mockRejectedValueOnce("Mac unavailable"); button("Send").click(); await flush();
  const text = `Check this garden bed\n\n![Photo](${photo})`;
  expect(send).toHaveBeenLastCalledWith("p1", text);
  expect(chat.el.querySelector('.failed img')).not.toBeNull();
  button("Try again").click(); await flush();
  expect(send).toHaveBeenLastCalledWith("p1", text);
  chat.command("c1", { state: "acked", ack: { status: "done" } });
  chat.update({ ...state(), events: [{ type: "sent", id: "m1", at: 1, text, to: "p1", label: "Garden" }] });
  expect(chat.el.querySelectorAll('.line')).toHaveLength(1);
  expect(chat.el.querySelectorAll('.line img')).toHaveLength(1);
});
it("keeps a photo with its original project while preparation waits, and invalidates it on unpair", async () => {
  let finish!: (s: string) => void;
  vi.mocked(preparePhoto).mockImplementation(() => new Promise(r => { finish = r; }));
  const { chat, send, button, type, pick } = setup();
  type("First project"); pick(); expect(button("Send").disabled).toBe(true);
  chat.update(state("p2")); type("Second project"); finish(photo); await flush();
  expect(chat.el.querySelector('.chat-photo img')).toBeNull();
  button("Send").click(); expect(send).toHaveBeenLastCalledWith("p2", "Second project");
  chat.update(state()); expect(chat.el.querySelector('.chat-photo img')).not.toBeNull();
  button("Remove photo").click(); expect(chat.el.querySelector('.chat-photo img')).toBeNull();
  pick(); chat.forget(); finish(photo); await flush();
  expect(chat.el.querySelector('.chat-photo img')).toBeNull();
  expect(chat.el.querySelector('textarea')!.value).toBe("");
});
it("leaves the caption editable when a photo cannot be read, and removes a selected photo without sending", async () => {
  vi.mocked(preparePhoto).mockRejectedValue(new Error("Choose a JPEG or PNG photo."));
  const { chat, send, box, type, pick } = setup();
  type("Keep my line"); pick(); await flush();
  expect(chat.el.textContent).toContain("Choose a JPEG or PNG photo.");
  expect(box.value).toBe("Keep my line"); expect(send).not.toHaveBeenCalled();
});

it.each(["success", "failure"] as const)("preserves caption edits and incoming messages while preparation ends in %s", async outcome => {
  let finish!: (s: string) => void;
  let fail!: (e: Error) => void;
  vi.mocked(preparePhoto).mockImplementation(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
  const { chat, send, button, box, type, pick } = setup();
  type("First line"); pick(); type("Edited while preparing");
  expect(button("Send").disabled).toBe(true);
  expect(button("Photo").disabled).toBe(true);
  expect(button("Push to Talk").disabled).toBe(true);
  chat.update({ ...state(), events: [{ type: "posted", id: "other", at: 1, file: "other.md", text: "The seeds arrived." }] });
  if (outcome === "success") finish(photo); else fail(new Error("Choose another photo."));
  await flush();
  expect(box.value).toBe("Edited while preparing");
  expect(chat.el.textContent).toContain("The seeds arrived.");
  expect(send).not.toHaveBeenCalled();
  button("Send").click();
  expect(send).toHaveBeenLastCalledWith("p1", outcome === "success" ? `Edited while preparing\n\n![Photo](${photo})` : "Edited while preparing");
});
it.each(["success", "failure"] as const)("keeps a late preparation %s out of another project and out of an unpaired chat", async outcome => {
  let finish!: (s: string) => void;
  let fail!: (e: Error) => void;
  vi.mocked(preparePhoto).mockImplementation(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
  const { chat, type, pick } = setup();
  type("First project"); pick(); chat.update(state("p2")); type("Second project");
  if (outcome === "success") finish(photo); else fail(new Error("First photo failed."));
  await flush();
  expect(chat.el.querySelector('.chat-photo')!.textContent).toBe("");
  chat.update(state());
  expect(chat.el.querySelector('.chat-photo')!.textContent).toContain(outcome === "success" ? "Library" : "First photo failed.");
  pick(); chat.forget();
  if (outcome === "success") finish(photo); else fail(new Error("No longer paired."));
  await flush();
  expect(chat.el.querySelector('.chat-photo')!.textContent).toBe("");
});
it("removing the preview also cancels a replacement still being prepared", async () => {
  vi.mocked(preparePhoto).mockResolvedValueOnce(photo);
  const { chat, button, pick } = setup(); pick(); await flush();
  let finish!: (s: string) => void;
  vi.mocked(preparePhoto).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  pick(); button("Remove photo").click(); finish(photo); await flush();
  expect(chat.el.querySelector('.chat-photo img')).toBeNull();
  expect(button("Send").disabled).toBe(true);
});

it("sends a picture by itself, and keeps it outside an unfinished code sample", async () => {
  vi.mocked(preparePhoto).mockResolvedValue(photo);
  const { send, button, type, pick } = setup(); pick(); await flush(); button("Send").click();
  expect(send).toHaveBeenLastCalledWith("p1", `![Photo](${photo})`);
  type("```text\nCheck this bed"); pick(); await flush(); button("Send").click();
  expect(send).toHaveBeenLastCalledWith("p1", "```text\nCheck this bed\n\n```\n\n![Photo](" + photo + ")");
});

it("keeps a photo an older Mac refused and explains that its Yoke needs an update", async () => {
  vi.mocked(preparePhoto).mockResolvedValue(photo);
  const { chat, button, pick } = setup(); pick(); await flush(); button("Send").click(); await flush();
  chat.command("c1", { state: "acked", ack: { status: "refused", error: "not a command this Mac takes: unknown variant `send_photo`, expected `send`" } });
  expect(chat.el.textContent).toContain("Update Yoke on your Mac to send photos, then try again.");
  expect(chat.el.querySelector('.failed img')).not.toBeNull();
});
