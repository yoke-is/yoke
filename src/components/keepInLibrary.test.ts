// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const item = { id: "01K", kind: "text", title: "The plan", mime: "text/plain", size: 8, excerpt: "The plan", added_by: "AD", added_at: 1 };
const PNG = "data:image/png;base64,iVBORw0KGgo=";
let fail: string | null = null;
const call = vi.fn(async (cmd: string) => {
  if (fail) throw { kind: "invalid", message: fail };
  if (cmd === "chat_image") return PNG;
  return cmd === "library_add_attachment" ? { ...item, kind: "file", title: "shot.png" } : item;
});
const app = { call, render: vi.fn(), state: { role: "host", joined: [] as { room: string; access: string }[] } };
vi.mock("../app", () => app);
let browserGuest = false;
vi.mock("../platform", () => ({ get browserGuest() { return browserGuest; } }));
const toasts: string[] = [];
vi.mock("./toast", () => ({ toast: (t: string) => toasts.push(t) }));
const kept = vi.fn();
vi.mock("./libraryView", () => ({ keptInLibrary: kept }));

const { keepAttachmentButton, keepMessageAction } = await import("./keepInLibrary");
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  fail = null;
  browserGuest = false;
  call.mockClear();
  kept.mockClear();
  toasts.length = 0;
  app.state = { role: "host", joined: [] };
});

describe("keeping chat in the Library", () => {
  it("keeps a reply as text titled by its first line, and says so", async () => {
    keepMessageAction("p1", "t1#0", () => "## The plan\n\nDo it.")!();
    await flush();
    expect(call).toHaveBeenCalledWith("library_add", { id: "p1", item: { kind: "text", title: "The plan", text: "## The plan\n\nDo it." }, message: "t1#0" });
    expect(kept).toHaveBeenCalledWith("p1", item);
    expect(toasts).toEqual(["Kept The plan in the Library."]);
  });

  it("keeps a message with its pictures, not the window's references to them", async () => {
    const text = (picture: string) => `Look\n![shot](${picture})\nDone`;
    keepMessageAction("p1", "t2#0", () => text(`yoke-image:p1.5.0.${PNG.length}.4.3`))!();
    await flush();
    expect(call).toHaveBeenCalledWith("library_add", { id: "p1", item: { kind: "text", title: "Look", text: text(PNG) }, message: "t2#0" });
    expect(toasts).toEqual(["Kept The plan in the Library."]);
  });

  it("keeps nothing when one of its pictures can't be read, and says so", async () => {
    fail = "That image isn't in this project.";
    keepMessageAction("p1", "t3#0", () => "Look\n![shot](yoke-image:p1.6.0.40)")!();
    await flush();
    expect(call).not.toHaveBeenCalledWith("library_add", expect.anything());
    expect(toasts[0]).toMatch(/^Couldn't keep Look in the Library/);
  });

  it("offers the action to a desktop Collaborator, but not to a Viewer or browser guest", () => {
    app.state = { role: "guest", joined: [{ room: "p1", access: "viewer" }] };
    expect(keepMessageAction("p1", "t1#0", () => "x")).toBeNull();
    app.state = { role: "guest", joined: [{ room: "p1", access: "collaborator" }] };
    expect(keepMessageAction("p1", "t1#0", () => "x")).not.toBeNull();
    browserGuest = true;
    expect(keepMessageAction("p1", "t1#0", () => "x")).toBeNull();
  });

  it("keeps an attachment by its message and path", async () => {
    const b = keepAttachmentButton("p1", "m1", "/Users/ad/shot.png", "shot.png");
    expect(b.getAttribute("aria-label")).toBe("Keep shot.png in the Library");
    b.click();
    await flush();
    expect(call).toHaveBeenCalledWith("library_add_attachment", { id: "p1", msg: "m1", path: "/Users/ad/shot.png" });
    expect(toasts).toEqual(["Kept shot.png in the Library."]);
  });

  it("keeps one copy however often it's clicked while keeping", async () => {
    const b = keepAttachmentButton("p1", "m1", "/Users/ad/shot.png", "shot.png");
    b.click();
    b.click();
    await flush();
    expect(call).toHaveBeenCalledTimes(1);
    b.click();
    await flush();
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("says why a file wasn't kept, and keeps nothing", async () => {
    fail = "That file isn't on this Mac any more.";
    keepAttachmentButton("p1", "m1", "/gone.png", "gone.png").click();
    await flush();
    expect(kept).not.toHaveBeenCalled();
    expect(toasts).toEqual(["Couldn't keep gone.png in the Library: That file isn't on this Mac any more."]);
  });
});
