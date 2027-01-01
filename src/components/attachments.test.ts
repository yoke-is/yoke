// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const app = { call, render: vi.fn(), state: { role: "host" as string } };
vi.mock("../app", () => app);
const open = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));

const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });

const here = { id: "A", name: "Yoke", folder: "/Users/me/yoke", kitchen: { host: "local", name: "yoke" } };
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const calls = (cmd: string) => call.mock.calls.filter(([c]) => c === cmd);

describe("composer attachments", () => {
  let at: typeof import("./attachments");
  let access = "granted";
  let shot: string | null = "/tmp/yoke-shots/Screenshot-1.png";

  beforeEach(async () => {
    vi.resetModules();
    store.clear();
    app.state.role = "host";
    access = "granted";
    shot = "/tmp/yoke-shots/Screenshot-1.png";
    open.mockReset();
    call.mockReset();
    call.mockImplementation(async (cmd: string, a: { path?: string }) => {
      if (cmd === "screenshot_access") return access;
      if (cmd === "screenshot_request_access") return access;
      if (cmd === "screenshot_take") {
        if (access === "not_granted") throw { kind: "screen-denied", message: "Yoke doesn't have Screen Recording." };
        return shot;
      }
      if (cmd === "chat_attach") return { path: `/there${a.path}`, name: a.path!.split("/").pop() };
      return null;
    });
    at = await import("./attachments");
    app.render.mockImplementation(() => {
      document.body.replaceChildren(...[at.attachmentNote(here as never), at.attachmentChips(here as never)].filter((x) => x !== null));
    });
  });
  afterEach(() => {
    at.resetAttachments();
    document.body.replaceChildren();
  });

  const icons = () => at.attachIcons(() => here as never);
  const chips = () => [...document.querySelectorAll(".attach-name")].map((e) => e.textContent);

  it("sit in the composer as Attach a file and Take a screenshot", () => {
    expect(icons().map((b) => b.getAttribute("aria-label"))).toEqual(["Attach a file", "Take a screenshot", "Draw on a canvas"]);
    expect(icons().every((b) => b.classList.contains("vc-tool"))).toBe(true);
  });

  it("attach the files picked, by the path the project's agents can read, and send them with the words", async () => {
    open.mockResolvedValue(["/Users/me/a.txt", "/Users/me/b c.pdf"]);
    icons()[0].click();
    await flush();
    expect(open).toHaveBeenCalledWith({ multiple: true, directory: false });
    expect(calls("chat_attach").map(([, a]) => a)).toEqual([
      { id: "A", path: "/Users/me/a.txt" },
      { id: "A", path: "/Users/me/b c.pdf" },
    ]);
    expect(chips()).toEqual(["a.txt", "b c.pdf"]);
    expect(at.messageFor("A", "Look").message).toBe("Look\n\nAttached:\n- /there/Users/me/a.txt\n- /there/Users/me/b c.pdf");
    // Another project's message carries none of them.
    expect(at.messageFor("B", "Look").message).toBe("Look");
    at.sentWith("A", at.messageFor("A", "Look"));
    expect(at.messageFor("A", "Again").message).toBe("Again");
  });

  it("show an image as its thumbnail, named for screen readers, and anything else by name", async () => {
    call.mockImplementation(async (cmd: string, a: { path?: string }) =>
      cmd === "chat_attach" ? { path: a.path, name: a.path!.split("/").pop(), ...(a.path!.endsWith(".png") ? { thumb: "data:image/png;base64,AAAA" } : {}) } : null,
    );
    open.mockResolvedValue(["/Users/me/shot.png", "/Users/me/AGENTS.md"]);
    icons()[0].click();
    await flush();
    const img = document.querySelector<HTMLImageElement>(".attach-strip .attach-image img.attach-thumb")!;
    expect([img.getAttribute("src"), img.alt]).toEqual(["data:image/png;base64,AAAA", "shot.png"]);
    expect(chips()).toEqual(["AGENTS.md"]);
    // The thumbnail's own remove button takes it off.
    document.querySelector<HTMLButtonElement>(".attach-image .attach-x")!.click();
    expect(document.querySelector(".attach-image")).toBeNull();
    expect(at.messageFor("A", "Look").message).toBe("Look\n\nAttached:\n- /Users/me/AGENTS.md");
  });

  it("keep what was attached while a message was on its way", async () => {
    open.mockResolvedValue(["/Users/me/a.txt"]);
    icons()[0].click();
    await flush();
    const out = at.messageFor("A", "first");
    open.mockResolvedValue(["/Users/me/later.txt"]);
    icons()[0].click();
    await flush();
    at.sentWith("A", out);
    app.render();
    expect(chips()).toEqual(["later.txt"]);
    expect(at.messageFor("A", "next").message).toBe("next\n\nAttached:\n- /there/Users/me/later.txt");
  });

  it("let the person take one off before sending", async () => {
    open.mockResolvedValue(["/Users/me/a.txt", "/Users/me/b.txt"]);
    icons()[0].click();
    await flush();
    document.querySelector<HTMLButtonElement>('[aria-label="Remove a.txt"]')!.click();
    expect(chips()).toEqual(["b.txt"]);
    expect(at.messageFor("A", "x").message).toBe("x\n\nAttached:\n- /there/Users/me/b.txt");
  });

  it("do nothing when the picker is cancelled", async () => {
    open.mockResolvedValue(null);
    icons()[0].click();
    await flush();
    expect(calls("chat_attach")).toEqual([]);
  });

  it("say why a file couldn't be attached", async () => {
    open.mockResolvedValue(["/Users/me/big.bin"]);
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "chat_attach") throw { kind: "invalid", message: "big.bin is too big to send to imac: at most 20 MB." };
      return null;
    });
    icons()[0].click();
    await flush();
    expect(document.querySelector(".attach-note.error")?.textContent).toBe("Couldn't attach that: big.bin is too big to send to imac: at most 20 MB.");
    expect(at.messageFor("A", "x").message).toBe("x");
  });

  it("take a region screenshot straight away once Yoke may capture the screen", async () => {
    icons()[1].click();
    await flush();
    expect(calls("screenshot_take")).toHaveLength(1);
    expect(chips()).toEqual(["Screenshot-1.png"]);
    expect(document.querySelector(".attach-note")).toBeNull();
  });

  /** The one line and its buttons: what the person sees when Yoke can't capture the screen. */
  const deniedCard = () => {
    const card = document.querySelector(".attach-note.permission")!;
    return { text: card.querySelector("p")!.textContent, buttons: [...card.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent) };
  };

  it("without Screen Recording, ask macOS itself (so Yoke is listed), capture nothing, and show one line and a button to System Settings", async () => {
    access = "not_granted";
    icons()[1].click();
    await flush();
    expect(calls("screenshot_request_access")).toHaveLength(1);
    expect(calls("screenshot_take")).toEqual([]);
    expect(document.querySelector(".attach-note.permission")!.getAttribute("role")).toBe("status");
    expect(deniedCard()).toEqual({ text: "Turn on Screen Recording for Yoke, then reopen Yoke.", buttons: ["Open System Settings", "Not now"] });
    [...document.querySelectorAll<HTMLButtonElement>(".attach-note button")].find((b) => b.textContent === "Open System Settings")!.click();
    expect(calls("screenshot_open_settings")).toHaveLength(1);
    expect(calls("screenshot_take")).toEqual([]);
  });

  it("capture straight away when macOS grants Screen Recording on asking", async () => {
    call.mockImplementation(async (cmd: string, a: { path?: string }) => {
      if (cmd === "screenshot_access") return "not_granted";
      if (cmd === "screenshot_request_access") return "granted";
      if (cmd === "screenshot_take") return shot;
      if (cmd === "chat_attach") return { path: `/there${a.path}`, name: a.path!.split("/").pop() };
      return null;
    });
    icons()[1].click();
    await flush();
    expect(calls("screenshot_take")).toHaveLength(1);
    expect(chips()).toEqual(["Screenshot-1.png"]);
    expect(document.querySelector(".attach-note")).toBeNull();
  });

  it("show the card, not a capture, when asking macOS fails", async () => {
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "screenshot_access") return "not_granted";
      if (cmd === "screenshot_request_access") throw { kind: "failed", message: "no answer" };
      return null;
    });
    icons()[1].click();
    await flush();
    expect(calls("screenshot_take")).toEqual([]);
    expect(deniedCard().text).toBe("Turn on Screen Recording for Yoke, then reopen Yoke.");
  });

  it("drop a shot macOS blanked, and point to System Settings", async () => {
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "screenshot_access") return "granted";
      if (cmd === "screenshot_take") throw { kind: "screen-denied", message: "Yoke doesn't have Screen Recording." };
      return null;
    });
    icons()[1].click();
    await flush();
    expect(calls("screenshot_take")).toHaveLength(1);
    expect(calls("chat_attach")).toEqual([]);
    expect(deniedCard().buttons).toEqual(["Open System Settings", "Not now"]);
  });

  it("say only that everything is stopped when the stop refuses the capture", async () => {
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "screenshot_access") return "granted";
      if (cmd === "screenshot_take") throw { kind: "stopped", message: "Everything is stopped. Resume to take a screenshot." };
      return null;
    });
    icons()[1].click();
    await flush();
    expect(calls("chat_attach")).toEqual([]);
    expect(document.querySelector(".attach-note.error")!.textContent).toBe("Everything is stopped. Resume to take a screenshot.");
  });

  it("clear a note the message went out under, but not one raised while it was on its way", async () => {
    open.mockResolvedValue(["/Users/me/big.bin"]);
    call.mockImplementation(async () => {
      throw { kind: "invalid", message: "too big" };
    });
    icons()[0].click();
    await flush();
    // Built under the first error; a second failure comes while the message is on its way.
    const out = at.messageFor("A", "hi");
    icons()[0].click();
    await flush();
    at.sentWith("A", out);
    app.render();
    expect(document.querySelector(".attach-note.error")).not.toBeNull();
    at.sentWith("A", at.messageFor("A", "again"));
    app.render();
    expect(document.querySelector(".attach-note")).toBeNull();
  });

  it("clear an old error when the next file is picked", async () => {
    open.mockResolvedValue(["/Users/me/big.bin"]);
    call.mockImplementationOnce(async () => {
      throw { kind: "invalid", message: "too big" };
    });
    icons()[0].click();
    await flush();
    expect(document.querySelector(".attach-note.error")).not.toBeNull();
    open.mockResolvedValue(null);
    icons()[0].click();
    await flush();
    expect(document.querySelector(".attach-note.error")).toBeNull();
  });

  it("let the person put the Screen Recording card away without capturing", async () => {
    access = "not_granted";
    icons()[1].click();
    await flush();
    document.querySelector<HTMLButtonElement>('.attach-note button[aria-label="Not now"]')!.click();
    expect(document.querySelector(".attach-note")).toBeNull();
    expect(calls("screenshot_take")).toEqual([]);
  });

  it("start no second capture while the first is still being dragged out", async () => {
    let done = (_: string | null) => {};
    call.mockImplementation(async (cmd: string, a: { path?: string }) => {
      if (cmd === "screenshot_access") return "granted";
      if (cmd === "screenshot_take") return new Promise((r) => (done = r));
      if (cmd === "chat_attach") return { path: `/there${a.path}`, name: a.path!.split("/").pop() };
      return null;
    });
    void at.screenshot(here as never);
    await flush();
    void at.screenshot(here as never);
    await flush();
    expect(calls("screenshot_take")).toHaveLength(1);
    done("/tmp/yoke-shots/Screenshot-1.png");
    await flush();
    expect(chips()).toEqual(["Screenshot-1.png"]);
    void at.screenshot(here as never);
    await flush();
    expect(calls("screenshot_take")).toHaveLength(2);
  });

  it("attach nothing when the person presses Esc during the capture", async () => {
    shot = null;
    icons()[1].click();
    await flush();
    expect(calls("chat_attach")).toEqual([]);
    expect(at.messageFor("A", "x").message).toBe("x");
  });

  it("are forgotten with a removed project", async () => {
    open.mockResolvedValue(["/Users/me/a.txt"]);
    icons()[0].click();
    await flush();
    at.dropAttachments(new Set(["B"]));
    expect(at.messageFor("A", "x").message).toBe("x");
  });
});

describe("sketchName", () => {
  it("names a sketch's picture for its name, else its note", async () => {
    const { sketchName } = await import("./attachments");
    expect(sketchName({ scene: "", note: "Move the button", name: " Login page " })).toBe("Login page");
    expect(sketchName({ scene: "", note: "Move the button", name: "  " })).toBe("Move the button");
    expect(sketchName({ scene: "", note: "" })).toBe("Sketch feedback");
  });
});
