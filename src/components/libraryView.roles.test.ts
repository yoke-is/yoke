// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const item = { id: "01ITEM", kind: "text", title: "Meeting notes", mime: "text/plain", size: 13, excerpt: "meeting notes", file: "01ITEM.txt", added_by: "Marlow", added_at: 1 };
/** The host's answers unless a test swaps in its own. */
const answer = async (cmd: string) => (cmd === "library_list" ? [item] : null) as unknown;
const call = vi.fn(answer);
const app = {
  call,
  render: vi.fn(),
  state: { role: "host", joined: [] as { room: string; access: string }[] },
};
vi.mock("../app", () => app);
let browserGuest = false;
vi.mock("../platform", () => ({ get browserGuest() { return browserGuest; } }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

/** The Library page once its list has loaded, as `who` sees it. */
async function page(role: "host" | "guest", access?: string) {
  vi.resetModules();
  app.state.role = role;
  app.state.joined = access ? [{ room: "p", access }] : [];
  const { libraryView, leaveLibrary } = await import("./libraryView");
  // Its list is read again every 10 seconds until it is left, so in a later test too.
  onTestFinished(leaveLibrary);
  libraryView(p as never);
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("library_list", { id: "p" }));
  await new Promise((r) => setTimeout(r));
  return libraryView(p as never);
}

describe("the Library page at each role", () => {
  // A test that swaps in its own answers can't leak them into the next, even when it fails.
  beforeEach(() => {
    call.mockReset().mockImplementation(answer);
    browserGuest = false;
  });

  it.each(["owner", "collaborator", "viewer"])("only reads in the web app, for an invited %s", async (access) => {
    browserGuest = true;
    const el = await page("guest", access);
    expect(el.textContent).toContain("Meeting notes");
    for (const gone of [".lib-adders", '[aria-label^="Remove"]', '[aria-label^="Edit"]', '[aria-label^="Download"]']) expect(el.querySelector(gone)).toBeNull();
    expect(el.querySelector(".lib-guest")?.textContent).toBe("Kept on the project owner's Mac.");
  });

  it("gives a Viewer the items to look at, with nothing to add or remove", async () => {
    const el = await page("guest", "viewer");
    expect(el.textContent).toContain("Meeting notes");
    expect(el.querySelector(".lib-adders")).toBeNull();
    expect(el.querySelector('[aria-label^="Remove"]')).toBeNull();
    expect(el.querySelector('[aria-label^="Edit"]')).toBeNull();
    // A guest can't open a file (a PDF or spreadsheet shows only its kind), so the note says nothing of opening.
    expect(el.querySelector(".lib-guest")?.textContent).not.toMatch(/\bopen\b/i);
    // Open and Download act on the host's Mac: not a guest's.
    expect(el.querySelector('[aria-label^="Download"]')).toBeNull();
    expect(el.querySelector('[aria-label="Open Meeting notes"]')).toBeNull();
  });

  it("lets a Collaborator add but leaves removing to the host", async () => {
    const el = await page("guest", "collaborator");
    expect(el.querySelector(".lib-adders")).not.toBeNull();
    expect(el.querySelector('[aria-label^="Remove"]')).toBeNull();
    expect(el.querySelector('[aria-label^="Edit"]')).toBeNull();
    expect(el.textContent).toContain("saved there under your name");
  });

  it("lets an Owner add, edit and remove", async () => {
    const el = await page("guest", "owner");
    expect(el.querySelector(".lib-adders")).not.toBeNull();
    expect([...el.querySelectorAll(".help-ask-host")].map((host) => [host.className, host.querySelector("button.help-ask")?.getAttribute("aria-label")]), "a ? on the add buttons and on View").toEqual([
      ["lib-adders help-ask-host", "Ask about adding to the Library"], ["lib-tools help-ask-host", "Ask about the Library's views"],
    ]);
    expect(el.querySelector('[aria-label="Edit Meeting notes"]')).not.toBeNull();
    expect(el.querySelector('[aria-label="Remove Meeting notes"]')).not.toBeNull();
    expect(el.textContent).toContain("as an Admin you can also edit and remove items");
  });

  it.each([
    ["viewer", "Kept on the project owner's Mac."],
    ["collaborator", "Kept on the project owner's Mac. What you add is saved there under your name."],
    ["owner", "Kept on the project owner's Mac. What you add is saved there under your name; as an Admin you can also edit and remove items."],
  ])("tells an invited %s where the Library is kept, naming the project owner", async (access, note) => {
    const el = await page("guest", access);
    expect(el.querySelector(".lib-guest")?.textContent).toBe(note);
  });

  it("gives the host everything, with no guest note", async () => {
    const el = await page("host");
    expect(el.querySelector(".lib-adders")).not.toBeNull();
    expect(el.querySelector('[aria-label="Remove Meeting notes"]')).not.toBeNull();
    expect(el.querySelector('[aria-label="Download Meeting notes"]')).not.toBeNull();
    expect(el.querySelector(".lib-guest")).toBeNull();
  });

  it("offers finding memories only to the host when the project is enabled", async () => {
    call.mockImplementation(async (cmd) => cmd === "library_memory_available" ? true : answer(cmd));
    const guest = await page("guest", "owner");
    expect(call).not.toHaveBeenCalledWith("library_memory_available", { id: "p" });
    expect(guest.querySelector(".lib-find")).toBeNull();

    const host = await page("host");
    expect(host.querySelector(".lib-find")).not.toBeNull();

    call.mockImplementation(answer);
    const disabled = await page("host");
    expect(disabled.querySelector(".lib-find")).toBeNull();
  });

  it("reports the Library save even when finding memories fails", async () => {
    call.mockImplementation(async (cmd) => {
      if (cmd === "library_memory_available") return true;
      if (cmd === "library_add") return item;
      if (cmd === "library_make_memories") throw { message: "Sparkle timed out." };
      return answer(cmd);
    });
    const el = await page("host");
    const { observeStop } = await import("../stopSignal");
    observeStop(false);
    el.querySelector<HTMLButtonElement>('.lib-adders button[aria-expanded="false"]')!.click();
    const { libraryView } = await import("./libraryView");
    const panel = libraryView(p as never);
    panel.querySelector<HTMLTextAreaElement>('.lib-paste')!.value = "meeting notes";
    panel.querySelector<HTMLInputElement>(".lib-title")!.value = "Meeting notes";
    [...panel.querySelectorAll<HTMLButtonElement>(".lib-panel button")].find((button) => button.textContent === "Add and find memories")!.click();
    await vi.waitFor(() => expect(libraryView(p as never).querySelector('[role="alert"]')?.textContent).toContain("Added Meeting notes to the Library. Finding memories failed. Sparkle timed out."));
    // The title the person typed is marked as theirs, so agents may see it.
    expect(call).toHaveBeenCalledWith("library_add", { id: "p", item: { kind: "text", title: "Meeting notes", titled: true, text: "meeting notes" } });
  });

  it("edits a text item's title and words, and Undo puts both back", async () => {
    const words = (t: string) => ({ mime: "text/plain", data: btoa(t) });
    call.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "library_list") return [item];
      if (cmd === "library_content") return words("meeting notes");
      if (cmd === "library_edit") {
        const { change } = args as { change: { title?: string; text?: string } };
        return { ...item, title: change.title ?? item.title, excerpt: change.text ?? item.excerpt, file: "01ITEM.edited.txt" };
      }
      if (cmd === "library_restore") return item;
      return null;
    });
    let el = await page("host");
    app.render.mockClear();
    el.querySelector<HTMLButtonElement>('[aria-label="Edit Meeting notes"]')!.click();
    el = (await import("./libraryView")).libraryView(p as never);
    const box = () => el.querySelector<HTMLTextAreaElement>('.lib-editor textarea[aria-label="Words"]')!;
    const save = () => [...el.querySelectorAll<HTMLButtonElement>(".lib-editor button")].find((b) => b.textContent === "Save")!;
    await vi.waitFor(() => expect(box().value).toBe("meeting notes"));
    // Opening the editor redraws, and so does the words coming in, so Save is offered.
    await vi.waitFor(() => expect(app.render).toHaveBeenCalledTimes(2));
    el = (await import("./libraryView")).libraryView(p as never);
    expect(save().disabled).toBe(false);
    el.querySelector<HTMLInputElement>('.lib-editor input[aria-label="Title"]')!.value = "Kickoff notes";
    box().value = "new notes";
    save().click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("library_edit", { id: "p", item: "01ITEM", change: { title: "Kickoff notes", text: "new notes", expected: { title: "Meeting notes", file: "01ITEM.txt" } } }));
    await new Promise((r) => setTimeout(r));
    el = (await import("./libraryView")).libraryView(p as never);
    expect(el.querySelector(".lib-editor")).toBeNull();
    expect(el.textContent).toContain("Kickoff notes");
    const undo = [...el.querySelectorAll<HTMLButtonElement>(".lib-status button")].find((b) => b.textContent === "Undo")!;
    expect(undo.parentElement!.textContent).toContain("Changed Meeting notes.");
    undo.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("library_restore", { id: "p", item: "01ITEM", edit: { before: { title: "Meeting notes", file: "01ITEM.txt" }, expected: { title: "Kickoff notes", file: "01ITEM.edited.txt" } } }));
  });
});

describe("the Library's items for another view", () => {
  beforeEach(() => call.mockReset().mockImplementation(answer));

  it("reads the host's own Library, and again when asked fresh", async () => {
    vi.resetModules();
    app.state.role = "host";
    app.state.joined = [];
    const { libraryItemsIn } = await import("./libraryView");
    expect(libraryItemsIn(p as never)).toBe("loading");
    await vi.waitFor(() => expect(libraryItemsIn(p as never)).toEqual([item]));
    expect(call.mock.calls.filter(([c]) => c === "library_list")).toHaveLength(1);
    libraryItemsIn(p as never, true);
    expect(call.mock.calls.filter(([c]) => c === "library_list")).toHaveLength(2);
  });

  it("takes an answer that isn't a list as a failed read, which other views say", async () => {
    vi.resetModules();
    app.state.role = "host";
    app.state.joined = [];
    call.mockImplementation(async () => null);
    const { libraryItemsIn } = await import("./libraryView");
    libraryItemsIn(p as never);
    await vi.waitFor(() => expect(libraryItemsIn(p as never)).toBe("Yoke couldn't read the Library."));
  });

  it("never asks the host's app from an invited person's window, where the Library isn't open", async () => {
    vi.resetModules();
    app.state.role = "guest";
    app.state.joined = [{ room: "p", access: "collaborator" }];
    const { libraryItemsIn } = await import("./libraryView");
    expect(libraryItemsIn(p as never, true)).toBe("unread");
    expect(call).not.toHaveBeenCalledWith("library_list", expect.anything());
  });
});
