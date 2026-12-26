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
    // Like the app, which draws into its own root: a dialog open on the page stays through a render.
    app.render.mockImplementation(() => {
      const open = [...document.querySelectorAll(".draw-scrim")];
      document.body.replaceChildren(...[at.attachmentNote(here as never), at.attachmentChips(here as never)].filter((x) => x !== null), ...open);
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

  describe("the Canvas", () => {
    let onChange: (s: { text: string; empty: boolean }) => void = () => {};
    let toolActive = false;
    const destroy = vi.fn();
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: "image/png" });
    beforeEach(() => {
      destroy.mockReset();
      at.useCanvasAdapter(async () => ({
        mount: (_host, initial, change) => {
          expect(initial).toBeNull();
          onChange = change;
          return { destroy, toPng: async () => png, toScene: () => "", takesEscape: () => toolActive };
        },
        preview: async () => png,
      }));
      const base = call.getMockImplementation()!;
      call.mockImplementation(async (cmd: string, a: { path?: string; png?: string }) => {
        if (cmd === "drawing_save") return "/tmp/yoke-shots/Drawing-1.png";
        if (cmd === "chat_attach") return { path: a.path, name: "Drawing-1.png", thumb: "data:image/png;base64,AAAA" };
        return base(cmd, a);
      });
    });
    const dialog = () => document.querySelector<HTMLElement>(".draw-scrim [role=dialog]");
    const btn = (label: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;

    it("opens a canvas; Done, once something is drawn, attaches the drawing as a thumbnail", async () => {
      icons()[2].click();
      await flush();
      expect(dialog()!.getAttribute("aria-label")).toBe("Canvas");
      expect(btn("Done").disabled).toBe(true);
      onChange({ text: "{}", empty: false });
      expect(btn("Done").disabled).toBe(false);
      // Everything erased again: nothing to attach.
      onChange({ text: "{}", empty: true });
      expect(btn("Done").disabled).toBe(true);
      onChange({ text: "{}", empty: false });
      btn("Done").click();
      await flush();
      // The PNG's own bytes go to the Mac, then it is attached like a screenshot.
      expect(calls("drawing_save").map(([, a]) => a)).toEqual([{ png: btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 1, 2, 3)) }]);
      expect(calls("chat_attach").map(([, a]) => a)).toEqual([{ id: "A", path: "/tmp/yoke-shots/Drawing-1.png" }]);
      expect(dialog()).toBeNull();
      expect(destroy).toHaveBeenCalled();
      expect(document.querySelector<HTMLImageElement>(".attach-strip img.attach-thumb")!.alt).toBe("Drawing-1.png");
      expect(at.messageFor("A", "This").message).toBe("This\n\nAttached:\n- /tmp/yoke-shots/Drawing-1.png");
    });

    it("Cancel, the close button or Escape outside the drawing drop it, asking first once something is drawn", async () => {
      const escape = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const close = () => dialog()!.querySelector<HTMLButtonElement>(".dialog-x")!.click();
      const cancel = () => dialog()!.querySelector<HTMLButtonElement>(".draw-foot .btn:not(.primary)")!.click();
      for (const how of [cancel, close]) {
        // Nothing drawn: gone at once.
        icons()[2].click();
        await flush();
        how();
        expect(dialog()).toBeNull();
        // Something drawn: the first asks, the second throws it away.
        icons()[2].click();
        await flush();
        onChange({ text: "{}", empty: false });
        how();
        expect(dialog()).not.toBeNull();
        expect(dialog()!.querySelector(".draw-status")!.textContent).toBe("Throw this drawing away?");
        expect(btn("Discard")).toBeTruthy();
        how();
        expect(dialog()).toBeNull();
      }
      const outside = () => document.querySelector<HTMLElement>(".draw-scrim")!.click();
      const asked = () => document.querySelector<HTMLDialogElement>("dialog.confirm-dialog");
      for (const how of [escape, outside]) {
        icons()[2].click();
        await flush();
        how();
        expect(dialog()).toBeNull();
        icons()[2].click();
        await flush();
        onChange({ text: "{}", empty: false });
        how();
        expect(asked()!.querySelector("h2")!.textContent).toBe("Throw this drawing away?");
        expect(dialog()).not.toBeNull();
        asked()!.querySelector<HTMLButtonElement>(".confirm-dialog-yes")!.click();
        expect(dialog()).toBeNull();
      }
      expect(destroy).toHaveBeenCalledTimes(8);
      expect(calls("drawing_save")).toHaveLength(0);
      expect(at.messageFor("A", "This").message).toBe("This");
    });

    it("drawing again takes the question back; Escape in the canvas is its own only while a tool or popup is open", async () => {
      icons()[2].click();
      await flush();
      onChange({ text: "{}", empty: false });
      btn("Cancel").click();
      onChange({ text: "{}", empty: false });
      expect([btn("Cancel"), dialog()!.querySelector(".draw-status")!.textContent]).toEqual([expect.anything(), ""]);
      toolActive = true;
      const pop = document.body.appendChild(Object.assign(document.createElement("div"), { className: "excalidraw-modal-container" }));
      for (const at of [dialog()!.querySelector(".draw-host")!, pop]) {
        at.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        at.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }
      expect([dialog(), document.querySelector("dialog.confirm-dialog")]).toEqual([expect.anything(), null]);
      pop.remove();
      // With the tool ended, the same key in the same place leaves.
      toolActive = false;
      dialog()!.querySelector(".draw-host")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-yes")!.click();
      expect(dialog()).toBeNull();
    });

    it("leaves the drawing alone while it is being attached, and ignores a held Escape", async () => {
      let saved: (path: string) => void = () => {};
      const base = call.getMockImplementation()!;
      call.mockImplementation(async (cmd: string, a: unknown) => (cmd === "drawing_save" ? new Promise((r) => (saved = r)) : base(cmd, a)));
      icons()[2].click();
      await flush();
      onChange({ text: "{}", empty: false });
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, repeat: true }));
      expect(dialog()!.querySelector(".draw-status")!.textContent).toBe("");
      btn("Done").click();
      await flush();
      dialog()!.querySelector<HTMLButtonElement>(".dialog-x")!.click();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(dialog()!.querySelector(".draw-status")!.textContent).toBe("Attaching…");
      expect(btn("Cancel")).toBeTruthy();
      saved("/tmp/yoke-shots/Drawing-1.png");
      await flush();
      expect(dialog()).toBeNull();
      expect(calls("chat_attach")).toHaveLength(1);
    });

    it("keeps the drawing open and says why when it can't be attached", async () => {
      const base = call.getMockImplementation()!;
      call.mockImplementation(async (cmd: string, a: unknown) => {
        if (cmd === "drawing_save") throw { kind: "invalid", message: "That drawing is too big to attach: at most 20 MB." };
        return base(cmd, a);
      });
      icons()[2].click();
      await flush();
      onChange({ text: "{}", empty: false });
      btn("Done").click();
      await flush();
      expect(dialog()!.querySelector(".draw-status")!.textContent).toBe("Couldn't attach the drawing: That drawing is too big to attach: at most 20 MB.");
      expect(btn("Done").disabled).toBe(false);
      expect(destroy).not.toHaveBeenCalled();
      expect(calls("chat_attach")).toHaveLength(0);
      btn("Cancel").click();
      btn("Discard").click();
    });

    it("keeps the drawing open when the saved picture can't reach the project, and Done tries again", async () => {
      const base = call.getMockImplementation()!;
      let reachable = false;
      call.mockImplementation(async (cmd: string, a: unknown) => {
        if (cmd === "chat_attach" && !reachable) throw { kind: "unreachable", message: "Couldn't reach imac." };
        return base(cmd, a);
      });
      icons()[2].click();
      await flush();
      onChange({ text: "{}", empty: false });
      btn("Done").click();
      await flush();
      expect(dialog()).not.toBeNull();
      expect(destroy).not.toHaveBeenCalled();
      expect(dialog()!.querySelector(".draw-status")!.textContent).toBe("Couldn't attach the drawing: couldn't reach the project's Mac. Try again once it's reachable.");
      expect(btn("Done").disabled).toBe(false);
      expect(document.querySelector(".attach-strip img.attach-thumb")).toBeNull();
      // The picture is already on this Mac: trying again attaches it, without saving another.
      reachable = true;
      btn("Done").click();
      await flush();
      expect(calls("drawing_save")).toHaveLength(1);
      expect(calls("chat_attach").map(([, a]) => a)).toEqual([
        { id: "A", path: "/tmp/yoke-shots/Drawing-1.png" },
        { id: "A", path: "/tmp/yoke-shots/Drawing-1.png" },
      ]);
      expect(dialog()).toBeNull();
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(document.querySelector<HTMLImageElement>(".attach-strip img.attach-thumb")!.alt).toBe("Drawing-1.png");
    });

    it("keeps strokes drawn while the drawing was being attached, and says what went", async () => {
      const base = call.getMockImplementation()!;
      let took: () => void = () => {};
      let first = true;
      call.mockImplementation(async (cmd: string, a: unknown) => {
        if (cmd === "chat_attach" && first) {
          first = false;
          await new Promise<void>((r) => (took = r));
        }
        return base(cmd, a);
      });
      icons()[2].click();
      await flush();
      onChange({ text: "{}", empty: false });
      btn("Done").click();
      await flush();
      onChange({ text: "{\"more\":1}", empty: false });
      took();
      await flush();
      expect(dialog()).not.toBeNull();
      expect(destroy).not.toHaveBeenCalled();
      expect(dialog()!.querySelector(".draw-status")!.textContent).toBe("Attached it as it was when you pressed Done. Your later changes are still here.");
      expect(document.querySelectorAll(".attach-strip img.attach-thumb")).toHaveLength(1);
      // Done attaches the newer drawing too, saved afresh.
      btn("Done").click();
      await flush();
      expect(calls("drawing_save")).toHaveLength(2);
      expect(dialog()).toBeNull();
    });

    it("doesn't offer Done again for a drawing erased while its attach failed", async () => {
      const base = call.getMockImplementation()!;
      let fail: (e: unknown) => void = () => {};
      call.mockImplementation(async (cmd: string, a: unknown) => {
        if (cmd === "chat_attach") return new Promise((_, no) => (fail = no));
        return base(cmd, a);
      });
      icons()[2].click();
      await flush();
      onChange({ text: "{}", empty: false });
      btn("Done").click();
      await flush();
      onChange({ text: "{}", empty: true });
      fail({ kind: "unreachable", message: "Couldn't reach imac." });
      await flush();
      expect(btn("Done").disabled).toBe(true);
      btn("Cancel").click();
    });

    it("saves the drawing again when it changed while an attach that failed was under way", async () => {
      const base = call.getMockImplementation()!;
      let done: (p: string) => void = () => {};
      let reachable = false;
      call.mockImplementation(async (cmd: string, a: unknown) => {
        if (cmd === "drawing_save" && calls("drawing_save").length === 1) return new Promise((r) => (done = r));
        if (cmd === "chat_attach" && !reachable) throw { kind: "unreachable", message: "Couldn't reach imac." };
        return base(cmd, a);
      });
      icons()[2].click();
      await flush();
      onChange({ text: "{}", empty: false });
      btn("Done").click();
      await flush();
      onChange({ text: "{\"more\":1}", empty: false });
      done("/tmp/yoke-shots/Drawing-1.png");
      await flush();
      reachable = true;
      btn("Done").click();
      await flush();
      expect(calls("drawing_save")).toHaveLength(2);
      expect(dialog()).toBeNull();
    });

    it("saves the drawing again when it changed after an attach that failed", async () => {
      const base = call.getMockImplementation()!;
      let reachable = false;
      call.mockImplementation(async (cmd: string, a: unknown) => {
        if (cmd === "chat_attach" && !reachable) throw { kind: "unreachable", message: "Couldn't reach imac." };
        return base(cmd, a);
      });
      icons()[2].click();
      await flush();
      onChange({ text: "{}", empty: false });
      btn("Done").click();
      await flush();
      onChange({ text: "{\"more\":1}", empty: false });
      reachable = true;
      btn("Done").click();
      await flush();
      expect(calls("drawing_save")).toHaveLength(2);
      expect(dialog()).toBeNull();
    });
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
