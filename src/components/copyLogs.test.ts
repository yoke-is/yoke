// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

type Held = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
let answer: Held;
// Each link command waits on its own deferred answer, so a test can act while one is on its way.
const pending: Record<string, Held[]> = {};
let saved: { url: string; expires_at: string }[] = [];
const call = vi.fn((cmd: string, _args?: unknown) => {
  if (cmd === "log_links") return Promise.resolve(saved);
  return new Promise((resolve, reject) => {
    const held = { resolve, reject };
    if (cmd === "log_copy_text") answer = held;
    (pending[cmd] ??= []).push(held);
  });
});
vi.mock("../app", () => ({ call, render: vi.fn() }));

// The app's WebKit takes a pending item; it holds what the click will write once it is ready.
class Item {
  constructor(public data: Record<string, Promise<Blob>>) {}
}
let written: string | null;
let refuse: boolean;
vi.stubGlobal("ClipboardItem", Item);
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    writeText: vi.fn(),
    write: vi.fn(async ([item]: Item[]) => {
      const text = await (await item.data["text/plain"]).text();
      if (refuse) throw new Error("NotAllowedError");
      written = text;
    }),
  },
});

const LOG = "Yoke 1.0\nmacos\n\nyoke: [name] left project-1";

async function opened() {
  vi.resetModules();
  const mod = await import("./copyLogs");
  mod.openCopyLogs();
  return mod;
}
const press = (mod: typeof import("./copyLogs")) => mod.copyLogsModal()!.querySelector<HTMLButtonElement>("button.copy-logs-copy")!.click();
const text = (mod: typeof import("./copyLogs")) => mod.copyLogsModal()!.textContent;

describe("copy logs", () => {
  beforeEach(() => {
    written = null;
    refuse = false;
    saved = [];
    for (const k of Object.keys(pending)) delete pending[k];
    call.mockClear();
  });

  it("opens without asking for the logs, and copies only on the press", async () => {
    const mod = await opened();
    expect(call).not.toHaveBeenCalledWith("log_copy_text");
    expect(call).not.toHaveBeenCalledWith("log_link_make");
    expect(mod.copyLogsModal()!.querySelector("pre")).toBeNull();
    press(mod);
    expect(call).toHaveBeenCalledWith("log_copy_text");
    // The clipboard write starts inside the press, before the text is ready.
    expect(navigator.clipboard.write).toHaveBeenCalled();
  });

  it("while the Mac cleans, says so and takes no second press; then shows exactly what was copied", async () => {
    const mod = await opened();
    press(mod);
    expect(text(mod)).toContain("Cleaning and copying…");
    expect(mod.copyLogsModal()!.querySelector<HTMLButtonElement>("button.copy-logs-copy")!.disabled).toBe(true);
    press(mod);
    expect(call.mock.calls.filter(([c]) => c === "log_copy_text")).toHaveLength(1);
    expect(mod.copyLogsModal()!.querySelector("pre")).toBeNull();
    answer.resolve(LOG);
    await vi.waitFor(() => expect(mod.copyLogsModal()!.querySelector("pre")?.textContent).toBe(LOG));
    expect(written).toBe(LOG);
    expect(text(mod)).toContain("Your Yoke logs have been copied to your clipboard.");
    expect(mod.copyLogsModal()!.querySelector("button.copy-logs-copy")!.textContent).toBe("Copy again");
  });

  it("when the Mac can't clean the logs, says why and shows and copies nothing", async () => {
    const mod = await opened();
    press(mod);
    answer.reject("Couldn't read this Mac's chat to clean the logs, so nothing was copied.");
    await vi.waitFor(() => expect(text(mod)).toContain("Couldn't read this Mac's chat to clean the logs, so nothing was copied."));
    expect(written).toBeNull();
    expect(mod.copyLogsModal()!.querySelector("pre")).toBeNull();
    expect(mod.copyLogsModal()!.querySelector(".status.error")).not.toBeNull();
  });

  it("when the clipboard refuses, says so and shows nothing as copied", async () => {
    refuse = true;
    const mod = await opened();
    press(mod);
    answer.resolve(LOG);
    await vi.waitFor(() => expect(text(mod)).toContain("Couldn't put the logs on the clipboard. Try again."));
    expect(mod.copyLogsModal()!.querySelector("pre")).toBeNull();
    expect(text(mod)).not.toContain("have been copied");
  });

  it("closed while cleaning, stays closed when the text arrives", async () => {
    const mod = await opened();
    press(mod);
    expect(mod.escapeCopyLogs()).toBe(true);
    answer.resolve(LOG);
    await vi.waitFor(() => expect(written).toBe(LOG));
    expect(mod.copyLogsModal()).toBeNull();
    expect(mod.escapeCopyLogs()).toBe(false);
  });

  const LINK = { url: `https://yoke.is/logs/${"ab".repeat(24)}`, expires_at: "2026-12-28T10:00:00.000Z" };
  const find = (mod: typeof import("./copyLogs"), sel: string) => mod.copyLogsModal()!.querySelector<HTMLButtonElement>(sel);
  async function copied() {
    const mod = await opened();
    press(mod);
    answer.resolve(LOG);
    await vi.waitFor(() => expect(mod.copyLogsModal()!.querySelector("pre")).not.toBeNull());
    return mod;
  }

  it("offers a link only once something was copied, and says what it uploads before the press", async () => {
    const mod = await opened();
    expect(find(mod, "button.copy-logs-make-link")).toBeNull();
    press(mod);
    expect(find(mod, "button.copy-logs-make-link")).toBeNull();
    answer.resolve(LOG);
    await vi.waitFor(() => expect(find(mod, "button.copy-logs-make-link")).not.toBeNull());
    expect(text(mod)).toContain(
      "Uploads exactly the text above to yoke.is, where anyone with the link can read it. It expires in 7 days, and you can delete it sooner.",
    );
    expect(text(mod)).toContain("Copying sends nothing anywhere.");
    expect(call).not.toHaveBeenCalledWith("log_link_make");
  });

  it("while the link is made, takes no second press or copy; then shows it with Copy link and Delete link", async () => {
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    expect(text(mod)).toContain("Making the link…");
    expect(find(mod, "button.copy-logs-make-link")!.disabled).toBe(true);
    expect(find(mod, "button.copy-logs-copy")!.disabled).toBe(true);
    find(mod, "button.copy-logs-make-link")!.click();
    press(mod);
    // A second call from anywhere else (a key, a stale handler) is refused as well.
    mod.makeLink();
    expect(pending.log_link_make).toHaveLength(1);
    expect(pending.log_copy_text).toHaveLength(1);
    pending.log_link_make[0].resolve(LINK);
    await vi.waitFor(() => expect(text(mod)).toContain(LINK.url));
    expect(find(mod, "button.copy-logs-link-copy")).not.toBeNull();
    expect(find(mod, "button.copy-logs-link-delete")).not.toBeNull();
    find(mod, "button.copy-logs-link-copy")!.click();
    await vi.waitFor(() => expect(written).toBe(LINK.url));
    expect(text(mod)).toContain("The link is on your clipboard.");
  });

  it("when yoke.is refuses, says why and lists no link", async () => {
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    pending.log_link_make[0].reject("You have 20 live log links. Delete one, then try again.");
    await vi.waitFor(() => expect(text(mod)).toContain("You have 20 live log links. Delete one, then try again."));
    expect(find(mod, "button.copy-logs-link-delete")).toBeNull();
    expect(find(mod, "button.copy-logs-make-link")!.disabled).toBe(false);
  });

  it("closed while the link is made, stays closed; reopened, lists the link from this Mac", async () => {
    const mod = await copied();
    find(mod, "button.copy-logs-make-link")!.click();
    mod.escapeCopyLogs();
    saved = [LINK];
    pending.log_link_make[0].resolve(LINK);
    await Promise.resolve();
    expect(mod.copyLogsModal()).toBeNull();
    mod.openCopyLogs();
    await vi.waitFor(() => expect(text(mod)).toContain(LINK.url));
    expect(find(mod, "button.copy-logs-make-link")).toBeNull();
  });

  it("a delete on its way takes no second press; done, the link goes; refused, it stays and says why", async () => {
    saved = [LINK];
    const mod = await opened();
    await vi.waitFor(() => expect(text(mod)).toContain(LINK.url));
    find(mod, "button.copy-logs-link-delete")!.click();
    expect(text(mod)).toContain("Deleting…");
    expect(find(mod, "button.copy-logs-link-delete")!.disabled).toBe(true);
    find(mod, "button.copy-logs-link-delete")!.click();
    mod.deleteLink(LINK.url);
    expect(pending.log_link_delete).toHaveLength(1);
    expect(call).toHaveBeenCalledWith("log_link_delete", { url: LINK.url });
    pending.log_link_delete[0].reject("Couldn't reach yoke.is, so the link still works. Try again.");
    await vi.waitFor(() => expect(text(mod)).toContain("Couldn't reach yoke.is, so the link still works. Try again."));
    expect(text(mod)).toContain(LINK.url);
    find(mod, "button.copy-logs-link-delete")!.click();
    pending.log_link_delete[1].resolve("deleted");
    await vi.waitFor(() => expect(text(mod)).not.toContain(LINK.url));
  });

  it("a link list this Mac can't read says so, never \"no links\"", async () => {
    call.mockImplementationOnce(() => Promise.reject("Couldn't read this Mac's list of log links."));
    const mod = await opened();
    await vi.waitFor(() => expect(text(mod)).toContain("Couldn't read this Mac's list of log links."));
    // A copy afterwards doesn't take the warning away.
    press(mod);
    answer.resolve(LOG);
    await vi.waitFor(() => expect(mod.copyLogsModal()!.querySelector("pre")).not.toBeNull());
    expect(text(mod)).toContain("Couldn't read this Mac's list of log links.");
  });

  it("a copy that fails takes the link button away, so no link holds less than what is shown", async () => {
    const mod = await copied();
    press(mod);
    expect(find(mod, "button.copy-logs-make-link")).toBeNull();
    answer.reject("Couldn't read this Mac's chat to clean the logs, so nothing was copied.");
    await vi.waitFor(() => expect(text(mod)).toContain("so nothing was copied"));
    expect(find(mod, "button.copy-logs-make-link")).toBeNull();
  });
});
