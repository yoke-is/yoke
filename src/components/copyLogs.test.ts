// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

let answer: { resolve: (t: string) => void; reject: (e: unknown) => void };
const call = vi.fn((cmd: string) =>
  cmd === "log_copy_text" ? new Promise<string>((resolve, reject) => (answer = { resolve, reject })) : Promise.resolve(null),
);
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
    call.mockClear();
  });

  it("opens without asking for the logs, and copies only on the press", async () => {
    const mod = await opened();
    expect(call).not.toHaveBeenCalled();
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
    expect(call).toHaveBeenCalledTimes(1);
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
});
