// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeReply, encodeReply } from "../replyLogic";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const app = { call: vi.fn(), render: vi.fn(), state: { role: "host" as "host" | "guest", projects: [p] } };
vi.mock("../app", () => app);
const sendMessage = vi.fn(async () => true);
const chat = { threads: new Map<string, unknown[]>(), viewer: { name: "", role: "host" }, sendError: new Map<string, string>() };
vi.mock("../chat", () => ({ chat, sendMessage }));
const replyTo = vi.fn();
vi.mock("./composer", () => ({ replyTo }));
const draw = vi.fn(async (..._: unknown[]) => true);
const moveSketch = vi.fn();
vi.mock("./attachments", () => ({ draw, moveSketch }));

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
const source = "reply|m1|m1.1.md";
const thread = (...more: unknown[]) => [
  { type: "sent", id: "m1", at: 1, text: "Show me", to: "p", label: "AD", author: { name: "", role: "host" } },
  { type: "reply", id: "m1", at: 2, file: "m1.1.md", seq: 1, is_final: true, text: `Before and after.\n\n![Before](${PNG})\n\n![After](${PNG})` },
  ...more,
];

async function toolbar(index = 2, alt = "After") {
  const { imageTools } = await import("./imageFeedback");
  const { messageImage } = await import("./messageImage");
  const el = messageImage(PNG, alt, "p", imageTools(p as never, "m1#0"), index);
  document.body.replaceChildren(el);
  return el;
}

describe("an image's feedback toolbar", () => {
  beforeEach(() => {
    vi.resetModules();
    sendMessage.mockClear(); replyTo.mockClear(); draw.mockClear();
    app.state.role = "host";
    chat.threads.set("p", thread());
    document.body.replaceChildren();
  });

  it("offers thumbs up, thumbs down, Copy, Download and Sketch as labelled buttons on the image", async () => {
    const el = await toolbar();
    const bar = el.querySelector('[role="toolbar"]')!;
    expect(bar.getAttribute("aria-label")).toBe("After: feedback");
    expect([...bar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Thumbs up", "Thumbs down", "Copy picture", "Download picture", "Sketch"]);
    expect(bar.querySelectorAll('[aria-pressed="false"]')).toHaveLength(2);
  });

  it("sends a reaction to the agent as a quoted reply to that one image", async () => {
    const el = await toolbar();
    el.querySelector<HTMLButtonElement>('[aria-label="Thumbs up"]')!.click();
    await flush();
    expect(sendMessage).toHaveBeenCalledOnce();
    const [project, text, context, help] = sendMessage.mock.calls[0] as unknown as [unknown, string, string, boolean];
    expect(project).toBe(p);
    expect(text).toBe("👍");
    expect(help).toBe(false);
    expect(decodeReply(context)).toMatchObject({ id: "m1", source, image: 2, text: "[Image 2: After]" });
  });

  it("counts a choice that was sent, and none that wasn't", async () => {
    const count = vi.fn();
    const el = await toolbar();
    const { onUsed } = await import("../called");
    onUsed(count);
    const up = el.querySelector<HTMLButtonElement>('[aria-label="Thumbs up"]')!;
    sendMessage.mockResolvedValueOnce(false);
    up.click();
    await flush();
    expect(count).not.toHaveBeenCalled();
    up.click();
    await flush();
    expect(count.mock.calls).toEqual([["message_sent"]]);
  });

  it("shows the reactions already recorded on the image, with the viewer's own pressed", async () => {
    const context = encodeReply({ id: "m1", source, from: "AD", text: "[Image 2: After]", image: 2 });
    chat.threads.set("p", thread(
      { type: "sent", id: "r1", at: 3, text: "👎", to: "p", label: "AD", context, author: { name: "Sam", role: "guest", id: "g1" } },
      { type: "sent", id: "r2", at: 4, text: "👍", to: "p", label: "AD", context, author: { name: "", role: "host" } },
    ));
    const el = await toolbar();
    const up = el.querySelector<HTMLButtonElement>('[aria-label="Thumbs up"]')!;
    const down = el.querySelector<HTMLButtonElement>('[aria-label="Thumbs down"]')!;
    expect(up.getAttribute("aria-pressed")).toBe("true");
    expect(down.getAttribute("aria-pressed")).toBe("false");
    expect(el.querySelector(".image-reactions")?.getAttribute("aria-label")).toBe("1 thumbs up, 1 thumbs down");
    expect([up.title, down.title]).toEqual(["Take back your thumbs up", "Thumbs down"]);
  });

  it("takes back the viewer's own reaction after an agent has answered it, telling the agent", async () => {
    const context = encodeReply({ id: "m1", source, from: "AD", text: "[Image 2: After]", image: 2 });
    const sam = { name: "Sam", role: "guest", id: "g1" };
    const was = chat.viewer;
    for (const viewer of [was, sam]) {
      sendMessage.mockClear();
      chat.viewer = viewer as never;
      const mine = { type: "sent", id: "r1", at: 3, text: "👍", to: "p", label: "AD", context, author: viewer };
      const noted = { type: "reply", id: "r1", at: 4, file: "r1.md", seq: null, is_final: true, text: "Noted, going with this one." };
      chat.threads.set("p", thread(mine, noted));
      (await toolbar()).querySelector<HTMLButtonElement>('[aria-label="Thumbs up"]')!.click();
      await flush();
      expect(sendMessage).toHaveBeenCalledOnce();
      const [, text, quote] = sendMessage.mock.calls[0] as unknown as [unknown, string, string];
      expect(text).toBe("Took back my 👍");
      expect(decodeReply(quote)).toMatchObject({ id: "m1", source, image: 2 });
      chat.threads.set("p", thread(mine, noted, { ...mine, id: "r2", at: 5, text, context: quote }));
      const after = await toolbar();
      expect(after.querySelector(".image-reactions")).toBeNull();
      expect(after.querySelector('[aria-label="Thumbs up"]')!.getAttribute("aria-pressed")).toBe("false");
    }
    chat.viewer = was;
  });

  it("leaves another image in the same message without those reactions", async () => {
    const context = encodeReply({ id: "m1", source, from: "AD", text: "[Image 2: After]", image: 2 });
    chat.threads.set("p", thread({ type: "sent", id: "r2", at: 4, text: "👍", to: "p", label: "AD", context, author: { name: "", role: "host" } }));
    const el = await toolbar(1);
    expect(el.querySelector(".image-reactions")).toBeNull();
  });

  it("annotates: quotes the image in the reply and opens it on the canvas at the image's own shape", async () => {
    const el = await toolbar();
    Object.defineProperty(el.querySelector("img")!, "naturalWidth", { value: 400 });
    Object.defineProperty(el.querySelector("img")!, "naturalHeight", { value: 300 });
    el.querySelector<HTMLButtonElement>('[aria-label="Sketch"]')!.click();
    await flush();
    expect(replyTo).toHaveBeenCalledWith(p, expect.objectContaining({ id: "m1", source, image: 2 }), "general");
    expect(moveSketch).toHaveBeenCalledWith("p", "");
    expect(draw).toHaveBeenCalledOnce();
    const [project, scene] = draw.mock.calls[0] as unknown as [unknown, string];
    expect(project).toBe(p);
    expect(Object.values(JSON.parse(scene).files)).toMatchObject([{ dataURL: PNG }]);
    expect(JSON.parse(scene).elements[0]).toMatchObject({ width: 400, height: 300 });
  });

  it("leaves the composer's reply alone when the canvas keeps a sketch already under way", async () => {
    draw.mockResolvedValueOnce(false);
    const el = await toolbar();
    Object.defineProperty(el.querySelector("img")!, "naturalWidth", { value: 400 });
    Object.defineProperty(el.querySelector("img")!, "naturalHeight", { value: 300 });
    el.querySelector<HTMLButtonElement>('[aria-label="Sketch"]')!.click();
    await flush();
    expect(draw).toHaveBeenCalledOnce();
    expect(replyTo).not.toHaveBeenCalled();
  });

  it("says so when a reaction couldn't be sent", async () => {
    chat.sendError.clear();
    sendMessage.mockRejectedValueOnce(new Error("offline"));
    const el = await toolbar();
    el.querySelector<HTMLButtonElement>('[aria-label="Thumbs down"]')!.click();
    await flush();
    expect(chat.sendError.get("p")).toBe("Couldn't send your reaction. Try again.");
    expect(el.querySelector<HTMLButtonElement>('[aria-label="Thumbs down"]')!.hasAttribute("aria-disabled")).toBe(false);
  });

  it("sends one reaction however often the chat is redrawn before it is through", async () => {
    let through = (_: boolean) => {};
    sendMessage.mockImplementationOnce(() => new Promise<boolean>((r) => { through = r; }));
    const button = (el: HTMLElement, name: string) => el.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
    button(await toolbar(), "Thumbs up").click();
    const redrawn = await toolbar();
    button(redrawn, "Thumbs up").click();
    button(redrawn, "Thumbs down").click();
    await flush();
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(button(redrawn, "Thumbs up").getAttribute("aria-disabled")).toBe("true");
    // The message's other image isn't held up.
    const other = await toolbar(1);
    expect(button(other, "Thumbs up").hasAttribute("aria-disabled")).toBe(false);
    // The buttons drawn meanwhile work again once it is through.
    through(false);
    await flush();
    expect(button(redrawn, "Thumbs down").hasAttribute("aria-disabled")).toBe(false);
    button(redrawn, "Thumbs down").click();
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it("keeps the keyboard on the pressed button through the send and the redraw after it", async () => {
    const { keepingFocus } = await import("../dom");
    const { imageTools } = await import("./imageFeedback");
    const { messageImage } = await import("./messageImage");
    // The thread's first message is on the page twice: in the chat, and in the thread panel.
    const chatCopy = document.createElement("div");
    const threadCopy = document.createElement("div");
    const fill = () => {
      chatCopy.replaceChildren(messageImage(PNG, "After", "p", imageTools(p as never, "m1#0"), 2));
      threadCopy.replaceChildren(messageImage(PNG, "After", "p", imageTools(p as never, "m1#0", true), 2));
    };
    document.body.replaceChildren(chatCopy, threadCopy);
    for (const at of [chatCopy, threadCopy]) for (const name of ["Thumbs up", "Thumbs down"]) {
      fill();
      const button = () => at.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
      const pressed = button();
      pressed.focus();
      pressed.click();
      expect(pressed.disabled).toBe(false);
      expect(document.activeElement).toBe(pressed);
      keepingFocus(fill);
      expect(button()).not.toBe(pressed);
      expect(document.activeElement).toBe(button());
      await flush();
    }
  });

  it("gives a guest reactions, Copy and Download but not Sketch, which attaches from the host's Mac", async () => {
    app.state.role = "guest";
    const el = await toolbar();
    expect(el.querySelector('[aria-label="Sketch"]')).toBeNull();
    expect([...el.querySelectorAll('[role="toolbar"] button')].map((b) => b.getAttribute("aria-label"))).toEqual(["Thumbs up", "Thumbs down", "Copy picture", "Download picture"]);
  });

  it("offers Choose first on an image captioned as an option, and nowhere else", async () => {
    const el = await toolbar(2, "B: Dark header");
    expect([...el.querySelectorAll('[role="toolbar"] button')].map((b) => b.getAttribute("aria-label"))).toEqual(["Choose option B", "Thumbs up", "Thumbs down", "Copy picture", "Download picture", "Sketch"]);
    expect(el.querySelector('[aria-label="Choose option B"]')!.getAttribute("aria-pressed")).toBe("false");
    expect(el.querySelector(".media-caption")?.textContent).toBe("B: Dark header");
    expect((await toolbar(2, "After")).querySelector(".image-choose")).toBeNull();
  });

  it("sends a choice as 'Option B', quoting that image with its letter", async () => {
    const el = await toolbar(2, "B: Dark header");
    el.querySelector<HTMLButtonElement>('[aria-label="Choose option B"]')!.click();
    await flush();
    expect(sendMessage).toHaveBeenCalledOnce();
    const [, text, context, help, recipient] = sendMessage.mock.calls[0] as unknown as [unknown, string, string, boolean, string];
    expect(text).toBe("Option B");
    expect(recipient).toBe("Option B");
    expect(help).toBe(false);
    expect(decodeReply(context)).toMatchObject({ id: "m1", source, image: 2, option: "B", text: "[Option B, image 2: Dark header]" });
  });

  it("holds Choose and the reactions for one send across a redraw, and keeps the keyboard on Choose", async () => {
    const { keepingFocus } = await import("../dom");
    const { imageTools } = await import("./imageFeedback");
    const { messageImage } = await import("./messageImage");
    chat.sendError.clear();
    let through = (_: boolean) => {};
    sendMessage.mockImplementationOnce(() => new Promise<boolean>((r) => { through = r; }));
    const fill = () => document.body.replaceChildren(messageImage(PNG, "B: Dark header", "p", imageTools(p as never, "m1#0"), 2));
    const button = (name: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
    fill();
    const pressed = button("Choose option B");
    pressed.focus();
    pressed.click();
    expect(document.activeElement).toBe(pressed);
    keepingFocus(fill);
    expect(button("Choose option B")).not.toBe(pressed);
    expect(document.activeElement).toBe(button("Choose option B"));
    expect(button("Choose option B").getAttribute("aria-disabled")).toBe("true");
    button("Choose option B").click();
    button("Thumbs up").click();
    await flush();
    expect(sendMessage).toHaveBeenCalledOnce();
    through(false);
    await flush();
    expect(button("Choose option B").hasAttribute("aria-disabled")).toBe(false);
    expect(chat.sendError.get("p")).toBe("Couldn't send your choice. Try again.");
  });

  it("shows the viewer's choice pressed, and doesn't send it twice", async () => {
    const context = encodeReply({ id: "m1", source, from: "AD", text: "[Option B, image 2: Dark header]", image: 2, option: "B" });
    chat.threads.set("p", thread({ type: "sent", id: "r1", at: 3, text: "Option B", to: "p", label: "AD", context, author: { name: "", role: "host" } }));
    const chosen = await toolbar(2, "B: Dark header");
    const b = chosen.querySelector<HTMLButtonElement>('[aria-label="Choose option B"]')!;
    expect(b.getAttribute("aria-pressed")).toBe("true");
    b.click();
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();
    const other = await toolbar(1, "A: Light header");
    expect(other.querySelector('[aria-label="Choose option A"]')!.getAttribute("aria-pressed")).toBe("false");
  });

  it("presses only the chosen picture when another image of the message has the same letter", async () => {
    const context = encodeReply({ id: "m1", source, from: "AD", text: "[Option B, image 2: Desktop]", image: 2, option: "B" });
    chat.threads.set("p", thread({ type: "sent", id: "r1", at: 3, text: "Option B", to: "p", label: "AD", context, author: { name: "", role: "host" } }));
    const mobile = await toolbar(1, "B: Mobile");
    const b = mobile.querySelector<HTMLButtonElement>('[aria-label="Choose option B"]')!;
    expect(b.getAttribute("aria-pressed")).toBe("false");
    b.click();
    await flush();
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(decodeReply((sendMessage.mock.calls[0] as unknown as unknown[])[2] as string)).toMatchObject({ image: 1, option: "B" });
  });

  it("marks the scene when only the host sees the picture's message, and only then", async () => {
    for (const mark of ["", '<!-- yoke:imessage {"chat":"c","message":"1"} Private. -->\n']) {
      draw.mockClear();
      const [sent, ...rest] = thread() as { text: string }[];
      chat.threads.set("p", [{ ...sent, text: `${mark}Show me` }, ...rest]);
      const el = await toolbar();
      Object.defineProperty(el.querySelector("img")!, "naturalWidth", { value: 10 });
      el.querySelector<HTMLButtonElement>('[aria-label="Sketch"]')!.click();
      await flush();
      expect(JSON.parse(draw.mock.calls[0][1] as string).elements.map((e: { customData?: unknown }) => e.customData)).toEqual([mark ? { hostOnly: true } : undefined]);
    }
  });

  it("annotates an option's image as that option", async () => {
    const el = await toolbar(2, "Option B");
    Object.defineProperty(el.querySelector("img")!, "naturalWidth", { value: 400 });
    Object.defineProperty(el.querySelector("img")!, "naturalHeight", { value: 300 });
    el.querySelector<HTMLButtonElement>('[aria-label="Sketch"]')!.click();
    await flush();
    expect(replyTo).toHaveBeenCalledWith(p, expect.objectContaining({ image: 2, option: "B", text: "[Option B, image 2]" }), "general");
  });

  it("gives a guest Choose too", async () => {
    app.state.role = "guest";
    const el = await toolbar(2, "Option B");
    expect(el.querySelector('[aria-label="Choose option B"]')).not.toBeNull();
  });

  it("has no toolbar for an image whose message isn't in the thread", async () => {
    chat.threads.set("p", []);
    const el = await toolbar();
    expect(el.querySelector('[role="toolbar"]')).toBeNull();
  });
});
