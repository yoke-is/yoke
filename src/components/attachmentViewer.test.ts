// @vitest-environment happy-dom
import { LifeBuoy } from "lucide";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import shareBoxSvg from "../assets/share-box.svg?raw";
import { openViewer, useViewerBackend } from "./attachmentViewer";
import { attachmentTile, sentAttachmentStrip, useReveal } from "./attachmentTile";
import { icon, ScreenRecordIcon, SketchPencilIcon } from "./icons";
import { createViewerAnnotation } from "./viewerAnnotation";

vi.mock("./viewerAnnotation", () => ({ createViewerAnnotation: vi.fn() }));

const page = (n: number) => `data:image/png;base64,${btoa(`page${n}`)}`;
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
let near = () => {};
vi.stubGlobal("IntersectionObserver", class {
  constructor(cb: (e: { isIntersecting: boolean }[]) => void) { near = () => cb([{ isIntersecting: true }]); }
  observe() {}
  disconnect() {}
});
const shown = () => [...document.querySelectorAll<HTMLImageElement>(".viewer-pages img")].map((i) => i.getAttribute("src"));

describe("the attachment viewer", () => {
  let call: ReturnType<typeof vi.fn>;
  /** The blogs' own commands, kept apart so the sharing tests above see only theirs. */
  let blogCall: ReturnType<typeof vi.fn>;
  let host = true;
  beforeEach(() => {
    blogCall = vi.fn(async (cmd: string) => (cmd === "blog_list" ? [] : undefined));
    host = true;
    call = vi.fn(async (_cmd: string, a: { from: number; count: number }) => {
      const pages = [];
      for (let i = a.from; i < Math.min(6, a.from + a.count); i++) pages.push(page(i));
      return { total: 6, pages };
    });
    const both = (cmd: string, a: never) => (cmd.startsWith("blog_") ? blogCall(cmd, a) : call(cmd, a));
    useViewerBackend(async () => ({ call: both as never, host }));
  });
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

  it("shows what it was given to show under the picture, which can close it", async () => {
    const under = document.createElement("section");
    const button = document.createElement("button");
    openViewer({ name: "Selection", picture: page(0), extra: (close) => { button.onclick = close; under.append(button); return under; } });
    expect(document.querySelector(".image-scrim")!.contains(button)).toBe(true);
    const reached = () => Array.from({ length: 12 }, () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      return document.activeElement;
    });
    expect(reached()).toContain(button);
    document.querySelector<HTMLElement>(".viewer-actions [aria-label^='Share']")!.click();
    await flush();
    expect(document.querySelector<HTMLElement>(".viewer-share-options")!.hidden).toBe(false);
    expect(reached()).not.toContain(button);
    button.click();
    expect(document.querySelector(".image-scrim")).toBeNull();
  });

  it("closes on Escape and gives focus back to what opened it", () => {
    const opener = document.body.appendChild(document.createElement("button"));
    openViewer({ name: "shot.png", picture: page(0) }, opener);
    expect(document.querySelector(".image-dialog img")?.getAttribute("src")).toBe(page(0));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close image");
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.querySelector(".image-scrim")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("asks Help beside Chat, and gets support from a life-buoy set apart, each once with the image", () => {
    const act = { copy: vi.fn(async () => {}), download: vi.fn(async () => true), chat: vi.fn() };
    const help = vi.fn(() => expect(document.querySelector(".image-scrim")).toBeNull());
    const bug = vi.fn();
    const open = (more: object) => openViewer({ name: "Selection", picture: page(0) }, null, { ...act, ...more })!;
    let viewer = open({ help, bug, video: vi.fn() });
    const groups = [...viewer.querySelectorAll('.viewer-action-groups > [role="group"]')];
    expect(groups.map((g) => [g.getAttribute("aria-label"), ...[...g.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))]))
      .toEqual([["Image actions", "Copy", "Download", "Sketch", "Video", "Share", "Chat", "Ask Help"], ["Support", "Get support"]]);
    const askHelp = viewer.querySelector<HTMLButtonElement>('[aria-label="Ask Help"]')!;
    const support = groups[1].querySelector("button")!;
    expect(support.querySelector("svg")!.innerHTML).toBe(icon(LifeBuoy).innerHTML);
    expect(askHelp.querySelector("svg")!.innerHTML).not.toBe(icon(LifeBuoy).innerHTML);
    expect(support.title).toBe("Get support: sends this picture and its text to Yoke's support team");
    const tab = () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); return document.activeElement; };
    const passed = Array.from({ length: 7 }, tab);
    expect(passed).toContain(groups[0].querySelector(".camera-toggle input"));
    expect(tab()).toBe(askHelp);
    expect(tab()).toBe(support);
    askHelp.click();
    expect(help).toHaveBeenCalledExactlyOnceWith(page(0));
    viewer = open({ help });
    expect(viewer.querySelector(".viewer-support")).toBeNull();
    viewer.querySelector<HTMLButtonElement>('[aria-label="Close image"]')!.click();
    // With nothing in it to ask about, Ask Help says why; the picture alone is still worth a ticket.
    viewer = open({ help, bug, requiresAnnotationToChat: true });
    const off = viewer.querySelector<HTMLButtonElement>('[aria-label="Ask Help"]')!;
    expect([off.title, off.getAttribute("aria-disabled")]).toEqual(["No text or labeled items in this selection.", "true"]);
    off.click();
    expect(viewer.isConnected).toBe(true);
    const alone = viewer.querySelector<HTMLButtonElement>('[aria-label="Get support"]')!;
    expect(alone.hasAttribute("aria-disabled")).toBe(false);
    alone.click();
    alone.click();
    expect(bug).toHaveBeenCalledExactlyOnceWith(page(0));
    expect(help).toHaveBeenCalledTimes(1);
  });

  it("closes on a click outside the picture, not on one inside it", () => {
    openViewer({ name: "shot.png", picture: page(0) });
    document.querySelector<HTMLElement>(".image-dialog img")!.click();
    expect(document.querySelector(".image-scrim")).not.toBeNull();
    document.querySelector<HTMLElement>(".image-scrim")!.click();
    expect(document.querySelector(".image-scrim")).toBeNull();
  });

  it("offers each image action, keeps the viewer open for copy and download, and closes for Chat", async () => {
    const copy = vi.fn(async () => {});
    const download = vi.fn(async () => true);
    const chat = vi.fn(() => expect(document.querySelector(".image-scrim")).toBeNull());
    const viewer = openViewer({ name: "Selection", picture: page(0) }, null, { copy, download, chat })!;
    const buttons = [...viewer.querySelectorAll<HTMLButtonElement>(".viewer-actions button")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Copy", "Download", "Sketch", "Share", "Chat"]);
    expect(buttons.slice(2, 4).map((b) => b.querySelector("svg")?.innerHTML))
      .toEqual([icon(SketchPencilIcon).innerHTML, icon(shareBoxSvg).innerHTML]);
    expect(buttons.every((b) => b.textContent === "" && b.title !== "")).toBe(true);
    expect(buttons[2].getAttribute("aria-disabled")).toBeNull();
    expect(buttons[3].getAttribute("aria-expanded")).toBe("false");
    for (const action of [copy, download, chat]) expect(action).not.toHaveBeenCalled();

    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement).toBe(buttons[0]);
    viewer.querySelector("img")!.src = page(1);
    buttons[0].click();
    await flush();
    expect(copy).toHaveBeenCalledOnce();
    expect(copy).toHaveBeenCalledWith(page(1));
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Image copied.");
    buttons[1].click();
    await flush();
    expect(download).toHaveBeenCalledOnce();
    expect(download).toHaveBeenCalledWith(page(1));
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Image saved.");
    expect(viewer.isConnected).toBe(true);
    buttons[4].click();
    expect(chat).toHaveBeenCalledOnce();
    expect(chat).toHaveBeenCalledWith(page(1));
    expect(viewer.isConnected).toBe(false);
  });

  it("offers Video for a selection, closing the viewer before the recording starts", () => {
    const video = vi.fn(() => expect(document.querySelector(".image-scrim")).toBeNull());
    const viewer = openViewer({ name: "Selection", picture: page(0) }, null, { copy: vi.fn(), download: vi.fn(), chat: vi.fn(), video })!;
    const buttons = [...viewer.querySelectorAll<HTMLButtonElement>(".viewer-actions button")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Copy", "Download", "Sketch", "Video", "Share", "Chat"]);
    expect(buttons[3].querySelector("svg")!.innerHTML).toBe(icon(ScreenRecordIcon).innerHTML);
    expect(buttons.map((b) => b.querySelector("svg")!.getAttribute("width"))).toEqual(["16", "16", "16", "20", "16", "16"]);
    expect(buttons[3].querySelector("svg")!.getAttribute("height")).toBe("16");
    buttons[3].click();
    expect(video).toHaveBeenCalledOnce();
    expect(viewer.isConnected).toBe(false);
  });

  it("has a Camera checkbox beside Video that keeps the person's choice and takes Tab after it", () => {
    localStorage.removeItem("yoke.cameraBubble");
    const open = () => openViewer({ name: "Selection", picture: page(0) }, null, { copy: vi.fn(), download: vi.fn(), chat: vi.fn(), video: vi.fn() })!;
    const viewer = open();
    const box = viewer.querySelector<HTMLInputElement>(".camera-toggle input")!;
    expect(viewer.querySelector(".viewer-video")!.nextElementSibling!.textContent).toBe("Camera");
    expect(box.checked).toBe(true);
    viewer.querySelector<HTMLElement>(".viewer-video")!.focus();
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(box);
    box.click();
    document.querySelector<HTMLElement>(".image-scrim")!.click();
    expect(open().querySelector<HTMLInputElement>(".camera-toggle input")!.checked).toBe(false);
    localStorage.removeItem("yoke.cameraBubble");
  });

  it("has no Camera checkbox where there is no Video", () => {
    const viewer = openViewer({ name: "Selection", picture: page(0) }, null, { copy: vi.fn(), download: vi.fn(), chat: vi.fn() })!;
    expect(viewer.querySelector(".camera-toggle")).toBeNull();
  });

  it("reports image action failures and leaves the status blank when the save picker is dismissed", async () => {
    const copy = vi.fn(async () => { throw new Error("Clipboard refused the write"); });
    const download = vi.fn(async () => false);
    const viewer = openViewer({ name: "Selection", picture: page(0) }, null, { copy, download, chat: vi.fn() })!;
    viewer.querySelector<HTMLButtonElement>('[aria-label="Copy"]')!.click();
    await flush();
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Couldn't copy the image. Try again.");
    viewer.querySelector<HTMLButtonElement>('[aria-label="Download"]')!.click();
    await flush();
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("");
  });

  const shareButton = (viewer: HTMLElement) => viewer.querySelector<HTMLButtonElement>('[aria-label="Share"]')!;
  const shareChoice = (viewer: HTMLElement, label: string) =>
    [...viewer.querySelectorAll<HTMLButtonElement>(".viewer-share-options button")].find((b) => b.textContent === label)!;
  const key = (name: string, shiftKey = false) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true }));
  const captionField = (viewer: HTMLElement) => viewer.querySelector<HTMLTextAreaElement>(".viewer-share-caption textarea")!;
  function setCaption(viewer: HTMLElement, text: string) {
    const caption = captionField(viewer);
    caption.value = text;
    caption.dispatchEvent(new Event("input"));
  }

  it("gives a picture opened without actions Copy, Download, Sketch and Share, and saves it under its name", async () => {
    call.mockResolvedValue("/picked.png");
    for (const [name, file] of [["Plan v2.jpeg", "Plan v2.png"], ["Before/after: the\nbar", "Before after the bar.png"], ["IMG_0421.HEIC", "IMG_0421.png"], ["Plan v2.1", "Plan v2.1.png"], ["", "Image.png"], ["a".repeat(300), `${"a".repeat(60)}.png`], [`${"a".repeat(59)}🌱 beds`, `${"a".repeat(59)}🌱.png`]]) {
      const viewer = openViewer({ name, picture: page(0) })!;
      expect([...viewer.querySelectorAll(".viewer-actions button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Copy", "Download", "Sketch", "Share"]);
      viewer.querySelector<HTMLElement>('[aria-label="Download"]')!.click();
      await vi.waitFor(() => expect(noteOf(viewer)).toBe("Image saved."));
      expect(call).toHaveBeenLastCalledWith("canvas_export", { name: file, png: page(0).split(",")[1] });
      key("Escape");
    }
  });

  it("saves a chat picture as the button on it does, until it is sketched on", async () => {
    const gif = "data:image/gif;base64,R0lGODlh";
    call.mockImplementation(async (cmd: string) => (cmd === "picture_download" ? ["Loop.gif"] : "/picked.png"));
    const viewer = openViewer({ name: "Loop.gif", picture: gif, from: { project: "p", msg: "m1", path: "/a/Loop.gif" } })!;
    const download = viewer.querySelector<HTMLElement>('[aria-label="Download"]')!;
    download.click();
    await vi.waitFor(() => expect(noteOf(viewer)).toBe("Saved Loop.gif to Downloads."));
    expect(call).toHaveBeenCalledExactlyOnceWith("picture_download", { id: "p", pictures: [{ name: "Loop.gif", data: gif, msg: "m1", path: "/a/Loop.gif" }] });
    // What a sketch leaves in its place is a picture of its own.
    viewer.querySelector("img")!.src = page(1);
    download.click();
    await vi.waitFor(() => expect(noteOf(viewer)).toBe("Image saved."));
    expect(call).toHaveBeenLastCalledWith("canvas_export", { name: "Loop.png", png: page(1).split(",")[1] });
  });

  it("says nothing when the save is dismissed, and says so when it fails", async () => {
    const viewer = openViewer({ name: "Plan.png", picture: page(0) })!;
    const download = viewer.querySelector<HTMLElement>('[aria-label="Download"]')!;
    call.mockResolvedValueOnce(null);
    download.click();
    await flush();
    expect(noteOf(viewer)).toBe("");
    call.mockRejectedValueOnce(new Error("full"));
    download.click();
    await vi.waitFor(() => expect(noteOf(viewer)).toBe("Couldn't save the image. Try again."));
  });

  it("opens and dismisses the share disclosure with focus inside the viewer", () => {
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    const share = shareButton(viewer);
    expect(share.getAttribute("aria-expanded")).toBe("false");
    share.click();
    expect(share.getAttribute("aria-expanded")).toBe("true");
    // Left to right, top to bottom, as drawn; Copy caption waits for a caption.
    for (const label of ["Copy image", "macOS", "X", "LinkedIn", "Facebook", "Blog"]) {
      expect(document.activeElement).toBe(shareChoice(viewer, label));
      key("Tab");
    }
    expect(document.activeElement).toBe(captionField(viewer));
    key("Tab", true);
    expect(document.activeElement).toBe(shareChoice(viewer, "Blog"));
    key("Escape");
    expect(share.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(share);
    expect(viewer.isConnected).toBe(true);
    key("Escape");
    expect(viewer.isConnected).toBe(false);
  });

  it("opens the macOS sheet with the displayed image and the Share button's bounds", async () => {
    call.mockResolvedValue(undefined);
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    viewer.querySelector("img")!.src = page(1);
    const share = shareButton(viewer);
    vi.spyOn(share, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 32, 32));
    share.click();
    setCaption(viewer, "Look");
    shareChoice(viewer, "macOS").click();
    await flush();
    expect(call).toHaveBeenCalledExactlyOnceWith("share_image", {
      picture: page(1), caption: "Look", rect: { left: 10, top: 20, right: 42, bottom: 52 },
    });
    expect(share.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(share);
  });

  const SITES = [
    { label: "X", site: "X", base: "https://x.com/intent/tweet#yoke-ab12cd34", filled: "https://x.com/intent/tweet?text=Look#yoke-ab12cd34" },
    { label: "LinkedIn", site: "LinkedIn", base: "https://www.linkedin.com/feed/?shareActive=true", filled: "https://www.linkedin.com/feed/?shareActive=true&text=Look" },
    { label: "Facebook", site: "Facebook", base: "https://www.facebook.com/post/create#yoke-ab12cd34", filled: "https://www.facebook.com/post/create#yoke-ab12cd34" },
  ];
  beforeEach(() => { vi.spyOn(crypto, "randomUUID").mockReturnValue("ab12cd34-0000-4000-8000-000000000000"); });
  const noteOf = (viewer: HTMLElement) => viewer.querySelector(".viewer-note")?.textContent;

  it.each(SITES)("copies the picture shown, opens $site, then floats the paste panel", async ({ label, site, filled }) => {
    const done: unknown[] = [];
    vi.spyOn(navigator.clipboard, "write").mockImplementation(async ([item]) => {
      done.push(await (await item.getType("image/png")).text());
    });
    call.mockImplementation(async (cmd: string, args: unknown) => { done.push([cmd, args]); });
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    viewer.querySelector("img")!.src = page(1);
    shareButton(viewer).click();
    setCaption(viewer, "Look");
    const choice = shareChoice(viewer, label);
    expect(choice.title).toBe("Copies the picture too");
    expect(viewer.textContent).not.toContain("copy the picture too");
    choice.click();
    await flush();
    expect(done).toEqual([
      "page1",
      ["open_url", { url: filled }],
      ["share_hint", { site, picture: page(1), caption: site === "Facebook" ? "Look" : "", url: filled }],
    ]);
    expect(noteOf(viewer)).toBe("Picture copied. The small Yoke panel over your browser says what's next.");
  });

  it.each(SITES)("opens $site without a caption, and still says what to do when the panel can't show", async ({ label, site, base }) => {
    vi.spyOn(navigator.clipboard, "write").mockResolvedValue(undefined);
    call.mockImplementation(async (cmd: string) => { if (cmd === "share_hint") throw new Error("no panel"); });
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    shareButton(viewer).click();
    shareChoice(viewer, label).click();
    await flush();
    expect(call.mock.calls).toEqual([
      ["open_url", { url: base }],
      ["share_hint", { site, picture: page(0), caption: "", url: base }],
    ]);
    expect(noteOf(viewer)).toBe(site === "LinkedIn"
      ? "LinkedIn is open. Download the picture here, then add it with the picture icon there."
      : `Picture copied. Press ⌘V in your post on ${site}.`);
  });

  it("says the picture is copied when the browser can't be opened, and floats no panel", async () => {
    vi.spyOn(navigator.clipboard, "write").mockResolvedValue(undefined);
    call.mockRejectedValue(new Error("no browser"));
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    shareButton(viewer).click();
    shareChoice(viewer, "X").click();
    await flush();
    expect(call).toHaveBeenCalledTimes(1);
    expect(noteOf(viewer)).toBe("Picture copied, but X couldn't be opened. Try again.");
  });

  it("opens nothing when the picture can't be copied, or the viewer closes or a sketch starts first", async () => {
    const waiting: (() => void)[] = [];
    vi.spyOn(navigator.clipboard, "write").mockRejectedValueOnce(new Error("Clipboard refused"))
      .mockImplementation(() => new Promise((resolve) => { waiting.push(resolve); }));
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    const picture = viewer.querySelector("img")!;
    const press = () => { shareButton(viewer).click(); shareChoice(viewer, "X").click(); };
    press();
    await flush();
    expect(noteOf(viewer)).toBe("Couldn't copy the picture, so X wasn't opened. Try again.");
    press();
    picture.hidden = true; // as startAnnotation does
    waiting[0]();
    await flush();
    picture.hidden = false;
    press();
    picture.src = page(1); // as a finished sketch does
    waiting[1]();
    await flush();
    press();
    viewer.querySelector<HTMLButtonElement>('[aria-label="Close image"]')!.click();
    waiting[2]();
    await flush();
    expect(waiting).toHaveLength(3);
    expect(call).not.toHaveBeenCalled();
  });

  it("keeps a caption with symbols whole in the X and LinkedIn links, and drops it with the viewer", async () => {
    call.mockResolvedValue(undefined);
    vi.spyOn(navigator.clipboard, "write").mockResolvedValue(undefined);
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    const text = "Yoke & friends #launch + demo\n東京 🎉";
    shareButton(viewer).click();
    setCaption(viewer, text);
    for (const label of ["X", "LinkedIn"]) {
      shareChoice(viewer, label).click();
      await flush();
      expect(new URL(call.mock.lastCall?.[1].url).searchParams.get("text")).toBe(text);
      shareButton(viewer).click();
    }
    key("Escape");
    key("Escape");
    // The caption goes with the viewer, so it asks.
    expect(viewer.isConnected).toBe(true);
    document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-yes")!.click();
    expect(viewer.isConnected).toBe(false);
    const next = openViewer({ name: "Another.png", picture: page(2) })!;
    shareButton(next).click();
    expect(captionField(next).value).toBe("");
  });

  it("opens an unfilled post for a caption too long for the link, and keeps it to copy", async () => {
    call.mockImplementation(async (cmd: string) => { if (cmd === "share_hint") throw new Error("no panel"); });
    vi.spyOn(navigator.clipboard, "write").mockResolvedValue(undefined);
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    const share = shareButton(viewer);
    share.click();
    const copy = shareChoice(viewer, "Copy caption");
    expect(copy.disabled).toBe(true);
    const text = "🎉".repeat(400);
    setCaption(viewer, text);
    expect(copy.disabled).toBe(false);
    shareChoice(viewer, "X").click();
    await flush();
    const base = "https://x.com/intent/tweet#yoke-ab12cd34";
    expect(call.mock.calls).toEqual([
      ["open_url", { url: base }],
      ["share_hint", { site: "X", picture: page(0), caption: text, url: base }],
    ]);
    expect(noteOf(viewer)).toBe("Picture copied. Press ⌘V in your post on X. Then use Copy caption for your caption.");
    share.click();
    copy.click();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
    await flush();
    expect(share.getAttribute("aria-expanded")).toBe("true");
    expect(noteOf(viewer)).toBe("Caption copied.");
  });

  it("saves a draft with the picture on a ticked blog, in rich text, and Undo deletes it", async () => {
    call.mockResolvedValue(undefined);
    blogCall.mockImplementation(async (cmd: string) => {
      if (cmd === "blog_list") return [{ id: "b1", name: "Team blog", url: "https://example.com/mcp", can_undo: true }];
      if (cmd === "blog_draft") return { content: "c1", preview: "https://example.com/p/c1", undo: "delete the draft" };
      return null;
    });
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    viewer.querySelector("img")!.src = page(1);
    shareButton(viewer).click();
    setCaption(viewer, "Look at this & that");
    await flush();
    const pick = viewer.querySelector<HTMLInputElement>(".blog-picks input[type=checkbox]")!;
    expect(pick.parentElement!.textContent).toBe("Draft on Team blog");
    const save = shareChoice(viewer, "Save draft");
    expect(save.hidden).toBe(true);
    pick.checked = true;
    pick.dispatchEvent(new Event("change"));
    // Ticked, the caption becomes the post's editor, with its words.
    expect(viewer.querySelector<HTMLElement>(".viewer-share-caption")!.hidden).toBe(true);
    const editor = viewer.querySelector<HTMLElement>(".blog-editor")!;
    expect(editor.innerHTML).toBe("<p>Look at this &amp; that</p>");
    expect(save.disabled).toBe(true);
    const title = viewer.querySelector<HTMLInputElement>('[aria-label="Post title"]')!;
    title.value = "A title";
    title.dispatchEvent(new Event("input"));
    editor.innerHTML = "<p>Look at <b>this</b></p>";
    editor.dispatchEvent(new Event("input"));
    // Social posts still get plain text.
    expect(captionField(viewer).value).toBe("Look at this");
    expect(save.disabled).toBe(false);
    save.click();
    await flush();
    expect(blogCall).toHaveBeenCalledWith("blog_draft", { id: "b1", title: "A title", html: "<p>Look at <strong>this</strong></p>", picture: page(1) });
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Draft saved on Team blog. It isn't published.");
    // Saved, it can't be saved twice until the post changes.
    expect(save.disabled).toBe(true);
    title.value = "A new title";
    title.dispatchEvent(new Event("input"));
    expect(save.disabled).toBe(false);
    // Nothing goes to the social or share-sheet commands.
    expect(call).not.toHaveBeenCalled();
    const undo = [...viewer.querySelectorAll<HTMLButtonElement>(".blog-result button")].find((b) => b.textContent === "Undo")!;
    undo.click();
    await flush();
    expect(blogCall).toHaveBeenCalledWith("blog_undo", { id: "b1", content: "c1" });
    expect(viewer.querySelector(".blog-result")!.textContent).toBe("Draft on Team blog deleted.");
    // Deleted there, the same post can be saved again, and its line replaces the deleted one.
    expect(save.disabled).toBe(false);
    save.click();
    await flush();
    expect([...viewer.querySelectorAll(".blog-result p")].map((p) => p.textContent)).toEqual(["Draft on Team blog. Open draft Undo"]);
    // A changed post saved again keeps the first draft's line, and its Undo, beside the new one.
    title.value = "Another";
    title.dispatchEvent(new Event("input"));
    save.click();
    await flush();
    expect(viewer.querySelectorAll(".blog-result p")).toHaveLength(2);
    expect([...viewer.querySelectorAll(".blog-result button")].filter((b) => b.textContent === "Undo")).toHaveLength(2);
    // Undoing the older draft leaves the post on screen saved there.
    [...viewer.querySelectorAll<HTMLButtonElement>(".blog-result button")].find((b) => b.textContent === "Undo")!.click();
    await flush();
    expect(save.disabled).toBe(true);
  });

  it("opens the blogs from Blog, and gives the caption back when Blog closes them", async () => {
    blogCall.mockImplementation(async (cmd: string) =>
      cmd === "blog_list" ? [{ id: "b1", name: "Team blog", url: "https://example.com/mcp", can_undo: true }] : null);
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    shareButton(viewer).click();
    await flush();
    const blogs = viewer.querySelector<HTMLElement>(".viewer-share-blogs")!;
    const field = viewer.querySelector<HTMLElement>(".viewer-share-caption")!;
    const blog = shareChoice(viewer, "Blog");
    expect([blogs.hidden, blog.getAttribute("aria-expanded")]).toEqual([true, "false"]);
    blog.click();
    expect([blogs.hidden, blog.getAttribute("aria-expanded")]).toEqual([false, "true"]);
    const pick = viewer.querySelector<HTMLInputElement>(".blog-picks input")!;
    pick.checked = true;
    pick.dispatchEvent(new Event("change"));
    expect(field.hidden).toBe(true);
    const editor = viewer.querySelector<HTMLElement>(".blog-editor")!;
    editor.innerHTML = "<p>Written for the blog</p>";
    editor.dispatchEvent(new Event("input"));
    blog.click();
    expect([blogs.hidden, blog.getAttribute("aria-expanded"), pick.checked, field.hidden]).toEqual([true, "false", false, false]);
    expect(captionField(viewer).value).toBe("Written for the blog");
  });

  it("saves a post once on each blog: ticking another blog saves it only there", async () => {
    blogCall.mockImplementation(async (cmd: string, a: { id: string }) => {
      if (cmd === "blog_list") return [{ id: "b1", name: "One", url: "https://a.example/mcp", can_undo: true }, { id: "b2", name: "Two", url: "https://b.example/mcp", can_undo: true }];
      if (cmd === "blog_draft") return { content: `c-${a.id}`, undo: "delete the draft" };
      return null;
    });
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    shareButton(viewer).click();
    await flush();
    const [one, two] = viewer.querySelectorAll<HTMLInputElement>(".blog-picks input");
    one.checked = true;
    one.dispatchEvent(new Event("change"));
    const title = viewer.querySelector<HTMLInputElement>('[aria-label="Post title"]')!;
    title.value = "T";
    title.dispatchEvent(new Event("input"));
    const save = shareChoice(viewer, "Save draft");
    save.click();
    await flush();
    expect(save.disabled).toBe(true);
    two.checked = true;
    two.dispatchEvent(new Event("change"));
    expect(save.disabled).toBe(false);
    save.click();
    await flush();
    const drafts = blogCall.mock.calls.filter(([cmd]) => cmd === "blog_draft").map(([, a]) => (a as { id: string }).id);
    expect(drafts).toEqual(["b1", "b2"]);
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Draft saved on Two. It isn't published.");
    // The draft keeps the words, so closing asks nothing.
    viewer.click();
    expect([document.querySelector("dialog.confirm-dialog"), viewer.isConnected]).toEqual([null, false]);
  });

  it("points to Settings when no blog is connected and says why a draft failed", async () => {
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    shareButton(viewer).click();
    await flush();
    expect(viewer.querySelector(".viewer-share-blogs")!.textContent).toBe("Connect a blog in Settings → Blogs to save a draft there.");
    blogCall.mockImplementation(async (cmd: string) => {
      if (cmd === "blog_list") return [{ id: "b1", name: "Team blog", url: "https://example.com/mcp", can_undo: false }];
      throw { kind: "stopped", message: "stopped" };
    });
    shareButton(viewer).click();
    shareButton(viewer).click();
    await flush();
    const pick = viewer.querySelector<HTMLInputElement>(".blog-picks input")!;
    pick.checked = true;
    pick.dispatchEvent(new Event("change"));
    const title = viewer.querySelector<HTMLInputElement>('[aria-label="Post title"]')!;
    title.value = "T";
    title.dispatchEvent(new Event("input"));
    shareChoice(viewer, "Save draft").click();
    await flush();
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Resume Yoke to share this image.");
  });

  it("copies the currently displayed PNG from the click, without opening a browser", async () => {
    const item = vi.fn();
    const NativeClipboardItem = globalThis.ClipboardItem;
    globalThis.ClipboardItem = class { constructor(data: Record<string, Blob>) { item(data); } } as unknown as typeof ClipboardItem;
    try {
      const write = vi.spyOn(navigator.clipboard, "write").mockResolvedValue(undefined);
      const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
      viewer.querySelector("img")!.src = page(3);
      shareButton(viewer).click();
      shareChoice(viewer, "Copy image").click();
      expect(write).toHaveBeenCalledOnce();
      expect(await item.mock.calls[0][0]["image/png"].text()).toBe("page3");
      await flush();
      expect(call).not.toHaveBeenCalled();
      expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Image copied.");
      write.mockRejectedValueOnce(new Error("Clipboard refused"));
      shareButton(viewer).click();
      shareChoice(viewer, "Copy image").click();
      await flush();
      expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Couldn't copy the image. Try again.");
      expect(call).not.toHaveBeenCalled();
    } finally {
      globalThis.ClipboardItem = NativeClipboardItem;
    }
  });

  it("starts the image clipboard write before converting a displayed JPEG", async () => {
    const item = vi.fn();
    const NativeClipboardItem = globalThis.ClipboardItem;
    globalThis.ClipboardItem = class { constructor(data: Record<string, Promise<Blob>>) { item(data); } } as unknown as typeof ClipboardItem;
    try {
      const viewer = openViewer({ name: "Screenshot.jpg", picture: "data:image/jpeg;base64,YWJj" })!;
      const picture = viewer.querySelector("img")!;
      Object.defineProperty(picture, "naturalWidth", { value: 20 });
      Object.defineProperty(picture, "naturalHeight", { value: 10 });
      let decoded!: () => void;
      vi.spyOn(picture, "decode").mockReturnValue(new Promise((resolve) => { decoded = resolve; }));
      const drawImage = vi.fn();
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
      const png = new Blob(["rendered pixels"], { type: "image/png" });
      vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(png));
      const write = vi.spyOn(navigator.clipboard, "write").mockImplementation(async () => {
        await item.mock.calls[0][0]["image/png"];
      });

      shareButton(viewer).click();
      shareChoice(viewer, "Copy image").click();
      expect(write).toHaveBeenCalledOnce();
      expect(drawImage).not.toHaveBeenCalled();
      decoded();
      expect(await item.mock.calls[0][0]["image/png"]).toBe(png);
      expect(drawImage).toHaveBeenCalledExactlyOnceWith(picture, 0, 0);
      await flush();
      expect(call).not.toHaveBeenCalled();
      expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Image copied.");
    } finally {
      globalThis.ClipboardItem = NativeClipboardItem;
    }
  });

  it("closes Share while editing and shares the applied annotation", async () => {
    call.mockResolvedValue(undefined);
    const editor = { el: document.createElement("section"), changed: () => false, keepsEscape: () => false, mount: vi.fn(), dispose: vi.fn() };
    const annotation = vi.mocked(createViewerAnnotation).mockReturnValue(editor);
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) }, null, {
      copy: vi.fn(), download: vi.fn(), chat: vi.fn(),
    })!;
    const share = shareButton(viewer);
    share.click();
    viewer.querySelector<HTMLButtonElement>('[aria-label="Sketch"]')!.click();
    expect(share.getAttribute("aria-expanded")).toBe("false");
    expect(editor.mount).toHaveBeenCalledOnce();

    annotation.mock.lastCall?.[1](page(1));
    share.click();
    shareChoice(viewer, "macOS").click();
    await flush();
    expect(call).toHaveBeenCalledExactlyOnceWith("share_image", expect.objectContaining({ picture: page(1) }));
  });

  it("asks before Escape or a click outside throws an annotation away", () => {
    let tool = false;
    const editor = { el: document.createElement("section"), changed: () => true, keepsEscape: () => tool, mount: vi.fn(), dispose: vi.fn() };
    vi.mocked(createViewerAnnotation).mockReturnValue(editor);
    const viewer = openViewer({ name: "Selection", picture: page(0) }, null, { copy: vi.fn(), download: vi.fn(), chat: vi.fn() })!;
    viewer.querySelector<HTMLButtonElement>('[aria-label="Sketch"]')!.click();
    const asked = () => document.querySelector<HTMLDialogElement>("dialog.confirm-dialog");
    viewer.click();
    expect(asked()!.querySelector("h2")!.textContent).toBe("Discard your annotation?");
    asked()!.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
    expect([viewer.isConnected, editor.dispose.mock.calls.length]).toEqual([true, 0]);
    // An active tool ends first; the next Escape leaves the editor.
    tool = true;
    key("Escape");
    expect(asked()).toBeNull();
    tool = false;
    key("Escape");
    asked()!.querySelector<HTMLButtonElement>(".confirm-dialog-yes")!.click();
    // Escape ends the annotating and leaves the picture open.
    expect([viewer.isConnected, editor.dispose.mock.calls.length]).toEqual([true, 1]);
    key("Escape");
    expect(viewer.isConnected).toBe(false);
  });

  it("asks before closing over an applied annotation until it is copied, downloaded, shared or drafted", async () => {
    vi.mocked(createViewerAnnotation).mockReturnValue({ el: document.createElement("section"), changed: () => true, keepsEscape: () => false, mount: vi.fn(), dispose: vi.fn() });
    call.mockResolvedValue(undefined);
    blogCall.mockImplementation(async (cmd: string) => cmd === "blog_list" ? [{ id: "b1", name: "One", url: "https://a.example/mcp", can_undo: true }]
      : cmd === "blog_draft" ? { content: "c1", undo: "delete the draft" } : null);
    const asked = () => document.querySelector<HTMLDialogElement>("dialog.confirm-dialog");
    let saves = false;
    const annotated = () => {
      const viewer = openViewer({ name: "Selection", picture: page(0) }, null, { copy: async () => {}, download: async () => saves, chat: vi.fn() })!;
      viewer.querySelector<HTMLButtonElement>('[aria-label="Sketch"]')!.click();
      vi.mocked(createViewerAnnotation).mock.lastCall![1](page(1));
      viewer.click();
      expect(asked()!.querySelector("h2")!.textContent).toBe("Discard your annotated image?");
      asked()!.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
      expect(viewer.isConnected).toBe(true);
      return viewer;
    };
    const press = (viewer: HTMLElement, label: string) => viewer.querySelector<HTMLButtonElement>(`.viewer-actions [aria-label="${label}"]`)!.click();

    let viewer = annotated();
    press(viewer, "Download");
    await flush();
    viewer.click();
    expect(asked(), "a cancelled download keeps nothing").not.toBeNull();
    asked()!.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
    saves = true;
    press(viewer, "Download");
    await flush();
    viewer.click();
    expect([asked(), viewer.isConnected]).toEqual([null, false]);

    viewer = annotated();
    press(viewer, "Copy");
    await flush();
    viewer.click();
    expect([asked(), viewer.isConnected]).toEqual([null, false]);

    viewer = annotated();
    vi.spyOn(navigator.clipboard, "write").mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    shareButton(viewer).click();
    shareChoice(viewer, "Open X composer").click();
    await flush();
    viewer.click();
    expect(asked(), "a failed copy keeps nothing").not.toBeNull();
    asked()!.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
    shareButton(viewer).click();
    shareChoice(viewer, "Open X composer").click();
    await flush();
    viewer.click();
    expect([asked(), viewer.isConnected]).toEqual([null, false]);

    viewer = annotated();
    shareButton(viewer).click();
    shareChoice(viewer, "Share via macOS").click();
    await flush();
    viewer.click();
    expect([asked(), viewer.isConnected]).toEqual([null, false]);

    viewer = annotated();
    shareButton(viewer).click();
    await flush();
    const pick = viewer.querySelector<HTMLInputElement>(".blog-picks input")!;
    pick.checked = true;
    pick.dispatchEvent(new Event("change"));
    const title = viewer.querySelector<HTMLInputElement>('[aria-label="Post title"]')!;
    title.value = "T";
    title.dispatchEvent(new Event("input"));
    shareChoice(viewer, "Save draft").click();
    await flush();
    [...viewer.querySelectorAll<HTMLButtonElement>(".blog-result button")].find((b) => b.textContent === "Undo")!.click();
    await flush();
    title.value = "";
    viewer.click();
    expect(asked(), "a deleted draft holds the picture no more").not.toBeNull();
    asked()!.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
    title.value = "T";
    title.dispatchEvent(new Event("input"));
    shareChoice(viewer, "Save draft").click();
    await flush();
    viewer.click();
    expect([asked(), viewer.isConnected]).toEqual([null, false]);
  });

  it("asks about a caption changed after its words were saved as a blog draft", async () => {
    blogCall.mockImplementation(async (cmd: string) => cmd === "blog_list" ? [{ id: "b1", name: "One", url: "https://a.example/mcp", can_undo: true }]
      : cmd === "blog_draft" ? { content: "c1", undo: "delete the draft" } : null);
    const viewer = openViewer({ name: "Screenshot.png", picture: page(0) })!;
    shareButton(viewer).click();
    setCaption(viewer, "First words");
    await flush();
    const pick = viewer.querySelector<HTMLInputElement>(".blog-picks input")!;
    pick.checked = true;
    pick.dispatchEvent(new Event("change"));
    const title = viewer.querySelector<HTMLInputElement>('[aria-label="Post title"]')!;
    title.value = "T";
    title.dispatchEvent(new Event("input"));
    shareChoice(viewer, "Save draft").click();
    await flush();
    pick.checked = false;
    pick.dispatchEvent(new Event("change"));
    setCaption(viewer, "Second words");
    viewer.click();
    const asked = () => document.querySelector<HTMLDialogElement>("dialog.confirm-dialog");
    expect(asked()!.querySelector("h2")!.textContent).toBe("Discard what you typed?");
    asked()!.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
    // Back to the words the draft holds: nothing would go.
    setCaption(viewer, "First words");
    viewer.click();
    expect([asked(), viewer.isConnected]).toEqual([null, false]);
  });

  it("makes Chat available for a selection with no text after applying an annotation", () => {
    const editor = { el: document.createElement("section"), changed: () => false, keepsEscape: () => false, mount: vi.fn(), dispose: vi.fn() };
    const annotation = vi.mocked(createViewerAnnotation).mockReturnValue(editor);
    const ask = vi.fn();
    const viewer = openViewer({ name: "Selection", picture: page(0) }, null, {
      copy: vi.fn(), download: vi.fn(), chat: ask, requiresAnnotationToChat: true,
    })!;
    const chat = viewer.querySelector<HTMLButtonElement>('[aria-label="Chat"]')!;
    const annotate = viewer.querySelector<HTMLButtonElement>('[aria-label="Sketch"]')!;
    expect(chat.getAttribute("aria-disabled")).toBe("true");
    chat.click();
    expect(ask).not.toHaveBeenCalled();
    annotate.click();
    expect(viewer.querySelector("img")?.hidden).toBe(true);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(editor.dispose).toHaveBeenCalledOnce();
    expect(chat.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(annotate);

    annotate.click();
    annotation.mock.lastCall?.[1](page(1));
    expect(editor.dispose).toHaveBeenCalledTimes(2);
    expect(chat.getAttribute("aria-disabled")).toBeNull();
    chat.click();
    expect(ask).toHaveBeenCalledExactlyOnceWith(page(1));
  });

  it("shows a PDF's first page at once, then its pages from this Mac", async () => {
    const kept = "data:image/png;base64,a2VwdA==";
    openViewer({ name: "deck.pdf", picture: kept, pdf: { path: "/Users/me/deck.pdf" } });
    expect(shown()).toEqual([kept]);
    expect(document.querySelector('[aria-label="Share"]')).toBeNull();
    await flush();
    expect(call).toHaveBeenCalledWith("pdf_pages", { path: "/Users/me/deck.pdf", from: 0, count: 4 });
    // The sharper first page takes the kept picture's place.
    expect(shown()).toEqual([page(0), page(1), page(2), page(3)]);
    expect(document.querySelector(".viewer-detail")?.textContent).toBe("PDF · 6 pages");
    // The rest load once the end of the pages comes near the view.
    expect(document.querySelector(".viewer-more")).not.toBeNull();
    near();
    await flush();
    expect(call).toHaveBeenLastCalledWith("pdf_pages", { path: "/Users/me/deck.pdf", from: 4, count: 4 });
    expect(shown()).toHaveLength(6);
    expect(document.querySelector(".viewer-more")).toBeNull();
    expect(document.querySelector<HTMLElement>(".viewer-note")!.hidden).toBe(true);
    // Tab stays inside: Close, then the scrollable pages.
    const dialog = document.querySelector<HTMLElement>(".image-dialog")!;
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement?.classList.contains("viewer-pages")).toBe(true);
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close PDF");
  });

  it("says how much shows when a later batch fails, or comes back empty", async () => {
    openViewer({ name: "deck.pdf", picture: page(0), pdf: { path: "/Users/me/deck.pdf" } });
    await flush();
    call.mockRejectedValueOnce({ kind: "invalid", message: "Couldn't read that PDF." });
    near();
    await flush();
    expect(shown()).toHaveLength(4);
    expect(document.querySelector(".viewer-note")?.textContent).toBe("Showing pages 1–4 of 6. Couldn't read that PDF.");
    expect(document.querySelector(".viewer-more")).toBeNull();
    document.body.replaceChildren();
    openViewer({ name: "deck.pdf", picture: page(0), pdf: { path: "/Users/me/deck.pdf" } });
    await flush();
    call.mockResolvedValueOnce({ total: 6, pages: [] });
    near();
    await flush();
    expect(document.querySelector(".viewer-note")?.textContent).toBe("Showing pages 1–4 of 6. The rest couldn't be drawn.");
  });

  it("drops pages that arrive after it closed", async () => {
    let answer!: (p: unknown) => void;
    call.mockReturnValueOnce(new Promise((r) => (answer = r)));
    openViewer({ name: "deck.pdf", picture: page(0), pdf: { path: "/Users/me/deck.pdf" } });
    await flush();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    answer({ total: 6, pages: [page(0), page(1)] });
    await flush();
    expect(document.querySelector(".image-scrim")).toBeNull();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("says why only the first page shows when the rest can't be read", async () => {
    call.mockRejectedValueOnce({ kind: "invalid", message: "/tmp/x.pdf isn't on this Mac." });
    openViewer({ name: "x.pdf", picture: page(0), pdf: { path: "/tmp/x.pdf" } });
    await flush();
    expect(shown()).toEqual([page(0)]);
    expect(document.querySelector(".viewer-note")?.textContent).toBe("Showing the first page only. /tmp/x.pdf isn't on this Mac.");
    document.body.replaceChildren();
    host = false;
    openViewer({ name: "x.pdf", picture: page(0), pdf: { path: "/tmp/x.pdf" } });
    await flush();
    expect(document.querySelector(".viewer-note")?.textContent).toBe("Showing the first page only. The PDF is on the project owner's Mac.");
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe("attachment thumbnails", () => {
  afterEach(() => document.body.replaceChildren());

  it("tag a PDF, keep the bottom right corner free, and open the larger picture", () => {
    const tile = document.body.appendChild(attachmentTile({ name: "deck.pdf", picture: page(9), large: page(0), pdf: true, path: "/Users/me/deck.pdf" }));
    expect(tile.querySelector(".attach-kind")?.textContent).toBe("PDF");
    expect(tile.querySelector(".attach-actions-slot")?.childElementCount).toBe(0);
    tile.querySelector<HTMLButtonElement>(".attach-open")!.click();
    expect(document.querySelector(".image-dialog.pdf .viewer-pages img")?.getAttribute("src")).toBe(page(0));
  });

  it("in a sent message, show pictures as thumbnails and other files by name", () => {
    const strip = sentAttachmentStrip([
      { path: "/a/shot.png", name: "shot.png", picture: page(1), pdf: false },
      { path: "/a/notes.txt", name: "notes.txt", pdf: false },
    ], "p");
    expect([...strip.children].map((c) => [!!c.querySelector(".attach-tile"), c.textContent])).toEqual([[true, "shot.png"], [false, "notes.txt"]]);
    expect(strip.querySelector(".attach-kind")).toBeNull();
  });

  it("opens a sent screenshot from its kept image and keeps other attachments on the regular viewer", () => {
    const viewScreenshot = vi.fn();
    const strip = document.body.appendChild(sentAttachmentStrip([
      { path: "/tmp/yoke-shots/Screenshot-1.png", name: "Screenshot-1.png", picture: page(1), pdf: false },
      { path: "/Users/me/photo.png", name: "photo.png", picture: page(2), pdf: false },
    ], "p", false, "msg", undefined, viewScreenshot));
    const [shot, photo] = strip.querySelectorAll<HTMLButtonElement>(".attach-open");
    shot.click();
    expect(viewScreenshot).toHaveBeenCalledWith({ name: "Screenshot-1.png", picture: page(1) }, expect.any(Function), null);
    const opener = viewScreenshot.mock.calls[0][1] as () => HTMLElement;
    expect(opener()).toBe(shot);
    photo.click();
    expect(viewScreenshot).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".image-dialog img")?.getAttribute("src")).toBe(page(2));
  });

  /** Every path-like string a person could see or hear: text, tooltips and labels. */
  const seen = (el: HTMLElement) => [el.textContent ?? "", ...[...el.querySelectorAll("*")].flatMap((e) => ["title", "aria-label", "alt"].map((a) => e.getAttribute(a) ?? ""))].join("\n");
  const files = () => [
    { path: "/private/var/folders/x/Screenshot-1.png", name: "Screenshot-1.png", picture: page(1), pdf: false },
    { path: "/private/var/folders/x/deck.pdf", name: "deck.pdf", picture: page(2), pdf: true },
    { path: "/private/var/folders/x/notes.txt", name: "notes.txt", pdf: false },
  ];

  it("in a sent message, never show a file's path; the host's file names show the file in Finder", async () => {
    const revealed: string[] = [];
    useReveal(async (path) => { revealed.push(path); });
    const strip = document.body.appendChild(sentAttachmentStrip(files(), "p", true));
    expect(seen(strip)).not.toContain("/private");
    const names = [...strip.querySelectorAll<HTMLButtonElement>("button.attach-caption")];
    expect(names.map((b) => b.textContent)).toEqual(["Screenshot-1.png", "deck.pdf"]);
    names[1].click();
    await flush();
    expect(revealed).toEqual(["/private/var/folders/x/deck.pdf"]);
  });

  it("show a guest the file names as plain text, with nothing to click", () => {
    const strip = sentAttachmentStrip(files(), "p", false);
    expect(seen(strip)).not.toContain("/private");
    expect(strip.querySelector("button.attach-caption")).toBeNull();
    expect([...strip.querySelectorAll(".attach-caption")].map((c) => c.textContent)).toEqual(["Screenshot-1.png", "deck.pdf"]);
  });

  it("say why Finder didn't show the file: Stop's own words, else a plain line, never a raw error", async () => {
    for (const [err, said] of [
      [{ kind: "stopped", message: "Everything is stopped. Resume to show a file in Finder." }, "Everything is stopped. Resume to show a file in Finder."],
      [{ kind: "refused", message: "That file isn't on this Mac" }, "That file isn't on this Mac"],
      [{ kind: "failed", message: "open: /usr/bin/open exited 1" }, "Finder couldn't show that file."],
    ] as const) {
      useReveal(async () => { throw err; });
      document.body.replaceChildren(sentAttachmentStrip(files(), "p", true));
      document.querySelector<HTMLButtonElement>("button.attach-caption")!.click();
      await flush();
      expect(document.querySelector(".toast")?.textContent).toBe(said);
    }
  });
});
