// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setCmdReturnSends } from "../sendKey";
import { openViewer } from "./attachmentViewer";

const picture = "data:image/png;base64,cGljdHVyZQ==";
const flush = () => new Promise((r) => setTimeout(r, 0));
const send = vi.fn(async (..._a: unknown[]) => "Sent to otter.");
const otter = { cook: "otter", label: "otter", kind: "Codex", now: "working" as const };
const fern = { cook: "fern", label: "fern", kind: "Claude Code" };
const open = () => openViewer({ name: "Selection", picture }, null, {
  copy: vi.fn(), download: vi.fn(), chat: vi.fn(), send: { choices: () => [otter, fern], placeholder: "Look at this.", send },
})!;
const press = (key: string, init = {}) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));

describe("Send to agent in the viewer", () => {
  beforeEach(() => void send.mockReset().mockResolvedValue("Sent to otter."));
  afterEach(() => document.body.replaceChildren());

  it("sends the picture shown and the words to the agent picked, then says where it went", async () => {
    const viewer = open();
    const trigger = viewer.querySelector<HTMLButtonElement>('[aria-label="Send to agent"]')!;
    const panel = viewer.querySelector<HTMLElement>(".viewer-send-options")!;
    trigger.click();
    const who = panel.querySelector("select")!;
    expect([...who.options].map((o) => o.textContent)).toEqual(["otter · Codex · working", "fern · Claude Code"]);
    expect(document.activeElement).toBe(who);
    who.value = "fern";
    const words = panel.querySelector("textarea")!;
    words.value = "Fix the spacing";
    words.focus();
    press("Enter", { shiftKey: true });
    expect(send).not.toHaveBeenCalled();
    press("Enter");
    press("Enter");
    await flush();
    expect(send.mock.calls).toEqual([[fern, "Fix the spacing", picture]]);
    expect(viewer.querySelector(".viewer-note")!.textContent).toBe("Sent to otter.");
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    // The agent picked stays picked, and a sent note isn't sent again.
    trigger.click();
    expect([who.value, words.value]).toEqual(["fern", ""]);
  });

  it("follows the key chosen to send messages", async () => {
    onTestFinished(() => setCmdReturnSends(false));
    setCmdReturnSends(true);
    const viewer = open();
    viewer.querySelector<HTMLButtonElement>('[aria-label="Send to agent"]')!.click();
    viewer.querySelector<HTMLElement>(".viewer-send-options textarea")!.focus();
    press("Enter");
    await flush();
    expect(send).not.toHaveBeenCalled();
    press("Enter", { metaKey: true });
    await flush();
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps the words and says why when it doesn't go", async () => {
    send.mockRejectedValue({ kind: "send", message: "Couldn't reach imac." });
    const viewer = open();
    viewer.querySelector<HTMLButtonElement>('[aria-label="Send to agent"]')!.click();
    const panel = viewer.querySelector<HTMLElement>(".viewer-send-options")!;
    panel.querySelector("select")!.value = "otter";
    panel.querySelector("textarea")!.value = "Fix";
    panel.querySelector("button")!.click();
    await flush();
    expect(viewer.querySelector(".viewer-note")!.textContent).toBe("Couldn't send it to otter: Couldn't reach imac.");
    expect([panel.hidden, panel.querySelector("textarea")!.value, panel.querySelector("button")!.disabled]).toEqual([false, "Fix", false]);
  });

  it("closes on Escape before the viewer does, and holds Tab with the panel open", () => {
    const viewer = open();
    const trigger = viewer.querySelector<HTMLButtonElement>('[aria-label="Send to agent"]')!;
    const panel = viewer.querySelector<HTMLElement>(".viewer-send-options")!;
    trigger.click();
    const tabbed = [0, 1, 2, 3, 4].map(() => { press("Tab"); return document.activeElement!.tagName + (document.activeElement!.getAttribute("aria-label") ?? ""); });
    expect(tabbed).toEqual(["TEXTAREA", "BUTTON", "BUTTONZoom in", "BUTTONZoom out", "BUTTONClose image"]);
    press("Escape");
    expect([panel.hidden, viewer.isConnected]).toEqual([true, true]);
    press("Escape");
    expect(viewer.isConnected).toBe(false);
  });

  it("closes when the picture is zoomed, and keeps the words", () => {
    const viewer = open();
    const trigger = viewer.querySelector<HTMLButtonElement>('[aria-label="Send to agent"]')!;
    const panel = viewer.querySelector<HTMLElement>(".viewer-send-options")!;
    const img = viewer.querySelector("img")!;
    Object.defineProperty(img, "offsetWidth", { value: 100 });
    trigger.click();
    panel.querySelector("textarea")!.value = "Fix the spacing";
    // happy-dom's own wheel event leaves out the keys held.
    img.dispatchEvent(Object.assign(new Event("wheel", { bubbles: true, cancelable: true }), { ctrlKey: true, deltaY: -30 }));
    expect(viewer.querySelector(".image-dialog")!.classList.contains("zoomed")).toBe(true);
    expect([panel.hidden, trigger.getAttribute("aria-expanded"), panel.querySelector("textarea")!.value]).toEqual([true, "false", "Fix the spacing"]);
    expect(document.activeElement).toBe(trigger);
  });
});
