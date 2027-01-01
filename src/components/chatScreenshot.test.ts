// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../logic";
import type { Viewed } from "./attachmentViewer";
import { openChatScreenshot } from "./chatScreenshot";

const { call, selectedProject, isGuestIn, openViewer, pngViewerActions, openPopover, contextBlock } = vi.hoisted(() => ({
  call: vi.fn(),
  selectedProject: vi.fn<() => Project | undefined>(),
  isGuestIn: vi.fn<(id: string) => boolean>(),
  openViewer: vi.fn(),
  pngViewerActions: vi.fn((_name: string, chat: (picture: string) => void) => ({ chat })),
  openPopover: vi.fn(),
  contextBlock: vi.fn(() => "[Selected screenshot in Yoke]"),
}));
vi.mock("../app", () => ({ call, selectedProject }));
vi.mock("../role", () => ({ isGuestIn }));
vi.mock("./attachmentViewer", () => ({ openViewer }));
vi.mock("./pngViewerActions", () => ({ pngViewerActions }));
vi.mock("../drag/popover", () => ({ openPopover }));
vi.mock("../drag/selection", () => ({ contextBlock }));

const project: Project = { id: "remote", name: "Yoke", folder: "/work", kitchen: { host: "imac", name: "yoke" } };
const png = "data:image/png;base64,a2VwdA==";
const screenshot: Viewed = { name: "Screenshot-1.png", picture: png };
type Prepare = (text: string) => Promise<string>;
let closePopover: (() => Promise<void>) | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  call.mockReset();
  selectedProject.mockReturnValue(project);
  isGuestIn.mockReturnValue(false);
  openPopover.mockImplementation((_project, _anchor, _block, onClose: () => void) => {
    const el = document.body.appendChild(document.createElement("div"));
    el.innerHTML = '<div class="sel-tag"></div><div class="yk-pop-composer"></div>';
    const close = vi.fn(async () => {
      if (!el.isConnected) return;
      el.remove();
      closePopover = undefined;
      onClose();
    });
    closePopover = close;
    return { el, close };
  });
});

afterEach(async () => {
  await closePopover?.();
  document.body.replaceChildren();
});

function invokeChat(picture = png) {
  pngViewerActions.mock.calls[0][1](picture);
  return openPopover.mock.calls[0][4] as Prepare;
}

describe("a screenshot sent in chat", () => {
  it.each([["data-host-only", 1], ["data-other", 0]])("its question window hides only the line that names it, and only for a row only the host sees (%s)", (mark, hidden) => {
    const row = document.body.appendChild(document.createElement("div"));
    row.setAttribute(mark, "");
    const button = row.appendChild(document.createElement("button"));
    openChatScreenshot(project, "message-1", screenshot, () => button);
    invokeChat();
    expect(document.querySelectorAll(".sel-tag[data-host-only]")).toHaveLength(hidden);
    expect(document.querySelectorAll("[data-host-only]")).toHaveLength(hidden * 2);
  });

  it("opens the kept PNG in the shared viewer without reading a source file", () => {
    const button = document.body.appendChild(document.createElement("button"));
    const opener = () => button;
    openChatScreenshot(project, "m1", screenshot, opener);

    expect(pngViewerActions).toHaveBeenCalledWith(screenshot.name, expect.any(Function));
    expect(openViewer).toHaveBeenCalledWith(screenshot, opener, pngViewerActions.mock.results[0].value, null);
    expect(openPopover).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it("shows a normalized PNG and sends the room's kept JPEG in invited Chat", async () => {
    const button = document.body.appendChild(document.createElement("button"));
    const opener = () => button;
    const jpeg = { ...screenshot, picture: "data:image/jpeg;base64,anBlZw==" };
    isGuestIn.mockReturnValue(true);
    const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue();
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    const data = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(png);
    try {
      openChatScreenshot(project, "m1", jpeg, opener);
      await vi.waitFor(() => expect(openViewer).toHaveBeenCalled());
      expect(pngViewerActions).toHaveBeenCalledWith(screenshot.name, expect.any(Function));
      expect(openViewer).toHaveBeenCalledWith(screenshot, opener, pngViewerActions.mock.results[0].value, null);
      expect(await invokeChat()("What is this?")).toBe(`What is this?\n\n![Screenshot](${jpeg.picture})`);
      expect(call).not.toHaveBeenCalled();
    } finally {
      decode.mockRestore();
      context.mockRestore();
      data.mockRestore();
    }
  });

  it.each([png, "data:image/png;base64,ZWRpdGVk"])("reattaches the displayed screenshot in owned Chat (%s)", async (displayed) => {
    const button = document.body.appendChild(document.createElement("button"));
    const saved = "/tmp/yoke-shots/Drawing-new.png";
    const remoteCopy = "/remote/yoke-attach-new-Drawing-new.png";
    call.mockResolvedValueOnce(saved).mockResolvedValueOnce({
      path: remoteCopy, name: "Drawing-new.png", image: displayed,
    });
    const withOriginalPath = { ...screenshot, path: "/tmp/a path supplied by the message.png" };
    openChatScreenshot(project, "m1", withOriginalPath, () => button);
    const prepare = invokeChat(displayed);
    expect(openPopover).toHaveBeenCalledWith(
      project, expect.any(Object), "[Selected screenshot in Yoke]", expect.any(Function), prepare, "screenshot",
    );
    expect(contextBlock).toHaveBeenCalledWith(
      [{ kind: "region", text: "Screenshot-1.png from msg-m1" }], "Yoke", "screenshot",
    );
    expect(call).not.toHaveBeenCalled();

    const message = await prepare("What should change here?");
    expect(call.mock.calls).toEqual([
      ["drawing_save", { png: displayed.split(",")[1] }],
      ["chat_attach", { id: "remote", path: saved }],
    ]);
    expect(message).toBe(
      "What should change here?\n\nAttached:\n- " + remoteCopy + "\n\n![Screenshot-1.png](" + displayed + ")",
    );
  });

  it.each([
    [png, "Screenshot"],
    ["data:image/png;base64,ZWRpdGVk", "Screenshot-1.png"],
  ])("uses the displayed image inline for an invited project (%s)", async (displayed, alt) => {
    const button = document.body.appendChild(document.createElement("button"));
    isGuestIn.mockReturnValue(true);
    openChatScreenshot(project, "m1", screenshot, () => button);

    expect(await invokeChat(displayed)("What is this?")).toBe(`What is this?\n\n![${alt}](${displayed})`);
    expect(isGuestIn).toHaveBeenCalledWith("remote");
    expect(call).not.toHaveBeenCalled();
  });

  it("re-encodes an edited PNG that would overflow an invited message", async () => {
    const button = document.body.appendChild(document.createElement("button"));
    isGuestIn.mockReturnValue(true);
    const oversized = "data:image/png;base64," + "A".repeat(200 * 1024);
    const jpeg = "data:image/jpeg;base64,anBlZw==";
    const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue();
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ fillRect: vi.fn(), drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    const data = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(jpeg);
    try {
      openChatScreenshot(project, "m1", screenshot, () => button);
      expect(await invokeChat(oversized)("What is this?")).toBe(`What is this?\n\n![Screenshot-1.png](${jpeg})`);
      expect(call).not.toHaveBeenCalled();
    } finally {
      decode.mockRestore();
      context.mockRestore();
      data.mockRestore();
    }
  });

  it("closes chat on Escape and focuses the redrawn thumbnail", () => {
    let button = document.body.appendChild(document.createElement("button"));
    openChatScreenshot(project, "m1", screenshot, () => button);
    invokeChat();
    const popover = openPopover.mock.results[0].value;
    const replacement = document.createElement("button");
    button.replaceWith(replacement);
    button = replacement;

    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    popover.el.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(popover.close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(replacement);

    const nextEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    replacement.dispatchEvent(nextEscape);
    expect(nextEscape.defaultPrevented).toBe(false);
  });
});
