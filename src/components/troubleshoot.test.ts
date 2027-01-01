// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const diagnostics = "Yoke 0.1.3\nmacos 15.1 aarch64\n\nRecent log (1 lines, secrets removed):\nyoke: token «redacted»";
const call = vi.hoisted(() => vi.fn());
vi.mock("../app", () => ({ call }));
import { openTroubleshoot } from "./troubleshoot";

const writeText = vi.fn(async (_: string) => {});
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const copy = () => dialog()!.querySelector<HTMLButtonElement>("button.copy")!;

beforeEach(() => {
  document.body.replaceChildren(Object.assign(document.createElement("button"), { textContent: "Troubleshoot in Claude Code" }));
  document.querySelector("button")!.focus();
  call.mockReset().mockResolvedValue({ version: "0.1.3", os: "", diagnostics });
  writeText.mockClear();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
});

it("holds one read-only text, what is wrong and the report form's diagnostics, and copies exactly that", async () => {
  openTroubleshoot({ failed: false, otherMac: false });
  expect([dialog()!.getAttribute("aria-label"), dialog()!.querySelector("h2")!.textContent, copy().disabled]).toEqual(["Troubleshoot", "Troubleshoot", true]);
  await vi.waitFor(() => expect(copy().disabled).toBe(false));
  expect(call.mock.calls).toEqual([["report_preview"]]);
  const text = dialog()!.querySelector("pre")!.textContent!;
  expect(text).toContain("My project's agents aren't running, and Kitchen on their Mac is too old to restart them safely from Yoke.");
  expect(text).toContain("starting these agents again can replace a saved one with a new one.");
  expect(text.endsWith(`\n${diagnostics}`)).toBe(true);
  expect(dialog()!.querySelectorAll("input, textarea")).toHaveLength(0);
  copy().click();
  await vi.waitFor(() => expect(copy().getAttribute("aria-label")).toBe("Copied"));
  expect(writeText.mock.calls).toEqual([[text]]);
});

it.each([
  [{ failed: true, otherMac: false }, "Yoke couldn't start my project's agents again,"],
  [{ failed: false, otherMac: true }, "My project's agents on this Mac aren't running,"],
])("says what is wrong for %o", async (o, says) => {
  openTroubleshoot(o);
  await vi.waitFor(() => expect(dialog()!.querySelector("pre")!.textContent).toContain(says));
  expect(dialog()!.querySelector("pre")!.textContent).toContain(o.otherMac ? "Diagnostics from Yoke, which I run on another Mac:" : "Diagnostics from Yoke on this Mac:");
  expect(dialog()!.querySelector(".help")!.textContent!.endsWith("folder on the Mac those agents are on.")).toBe(o.otherMac);
});

it.each([
  [null, "My project's agents aren't running.\n"],
  ["The disk is full.", "My project's agents aren't running. I pressed Start agents, and Yoke said: \"The disk is full.\"\n"],
])("where Yoke can start them, says what the last press came to: %s", async (tried, says) => {
  openTroubleshoot({ failed: false, otherMac: false, tried });
  await vi.waitFor(() => expect(dialog()!.querySelector("pre")!.textContent).toContain(says));
  expect(dialog()!.querySelector("pre")!.textContent).not.toContain("too old to restart them safely");
});

it("still gives the words when the diagnostics can't be collected", async () => {
  call.mockRejectedValue(new Error("no"));
  openTroubleshoot({ failed: false, otherMac: false });
  await vi.waitFor(() => expect(copy().disabled).toBe(false));
  expect(dialog()!.querySelector("pre")!.textContent).toMatch(/aren't running[^]*\(Yoke couldn't collect them\.\)$/);
});

it.each([
  ["Escape", () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }))],
  ["the X", () => dialog()!.querySelector<HTMLElement>(".dialog-x")!.click()],
  ["a click outside", () => dialog()!.parentElement!.click()],
])("%s closes it and gives focus back", (_, leave) => {
  openTroubleshoot({ failed: false, otherMac: false });
  expect(dialog()!.contains(document.activeElement)).toBe(true);
  leave();
  expect(dialog()).toBeNull();
  expect(document.activeElement!.textContent).toBe("Troubleshoot in Claude Code");
});
