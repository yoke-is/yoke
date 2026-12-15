// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { instructionUpdatesSection, waitingLine, type InstructionUpdate } from "./instructionUpdates";

const flush = () => new Promise((r) => setTimeout(r, 0));
const button = (el: HTMLElement, aria: string) => el.querySelector<HTMLButtonElement>(`button[aria-label="${aria}"]`);

const update = (n: number, over: Partial<InstructionUpdate> = {}): InstructionUpdate => ({
  id: `s1#${n}`,
  scan: "s1",
  target: "Instructions for new agents",
  replace: null,
  text: `Text ${n}.`,
  why: `Why ${n}.`,
  source: `https://example.com/${n}`,
  state: "pending",
  ...over,
});

describe("Settings > Agents: recommended updates", () => {
  it("shows missing-key setup even before any recommendations exist", async () => {
    const call = vi.fn(async (cmd: string) => cmd === "instruction_scan_status"
      ? { state: "missing-key", message: "The weekly scan needs an Exa API key in your Yoke vault." } : []);
    const el = instructionUpdatesSection(call as never, () => {});
    await flush();
    expect(el.hidden).toBe(false);
    expect(el.textContent).toContain("The weekly scan needs an Exa API key in your Yoke vault.");
    expect(call).toHaveBeenCalledWith("instruction_scan_status");
  });

  it("says nothing about the scan on a Mac where it isn't set up", async () => {
    const call = vi.fn(async (cmd: string) => cmd === "instruction_scan_status" ? { state: "not-set-up", message: "" } : []);
    const el = instructionUpdatesSection(call as never, () => {});
    await flush();
    expect(el.hidden).toBe(true);
    expect(el.querySelector("[data-scan-status]")).toBeNull();
  });

  it("keeps recommendations reviewable when the scan status can't be read, without a vault error", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "instruction_scan_status") throw new Error("private vault detail");
      return [update(1)];
    });
    const el = instructionUpdatesSection(call as never, () => {});
    await flush();
    expect(el.textContent).not.toContain("vault");
    expect(el.querySelector("[data-scan-status]")).toBeNull();
    expect(button(el, "Accept update 1")).not.toBeNull();
  });

  it("shows each update with what it changes, why, and its source, and counts only those waiting", async () => {
    const list = [update(1), update(2, { target: "~/code/yoke/AGENTS.md", replace: "Old line." }), update(3, { state: "skipped" })];
    const el = instructionUpdatesSection(vi.fn(async () => list) as never, () => {});
    await flush();
    expect(el.hidden).toBe(false);
    expect(el.textContent).toContain("2 recommended updates");
    const rows = el.querySelectorAll("li");
    expect(rows[0].textContent).toContain("Add:");
    expect(rows[0].textContent).toContain("Why: Why 1.");
    expect(rows[0].querySelector("a")).toBeNull();
    expect(button(el, "Open the source of update 1")!.textContent).toBe("https://example.com/1");
    expect(rows[1].textContent).toContain("~/code/yoke/AGENTS.md");
    expect(rows[1].textContent).toContain("Replace:Old line.with:Text 2.");
    expect(button(el, "Accept update 3")).toBeNull();
    expect(button(el, "Undo update 3")).not.toBeNull();
  });

  it("accepts one update by its id, then tells the editor above when the default changed", async () => {
    const calls: [string, unknown][] = [];
    const call = vi.fn(async (cmd: string, args?: unknown) => {
      if (cmd !== "instruction_scan_status") calls.push([cmd, args]);
      if (cmd === "instruction_updates") return [update(1), update(2, { target: "~/r/AGENTS.md" })];
      if (cmd === "instruction_update_accept") return [update(1, { state: "accepted" }), update(2, { target: "~/r/AGENTS.md" })];
      return [update(1, { state: "accepted" }), update(2, { target: "~/r/AGENTS.md", state: "skipped" })];
    }) as never;
    const changed = vi.fn();
    const el = instructionUpdatesSection(call, changed);
    await flush();
    button(el, "Accept update 1")!.click();
    await flush();
    expect(calls[1]).toEqual(["instruction_update_accept", { id: "s1#1" }]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain("Applied update 1 to Instructions for new agents.");
    expect(el.textContent).toContain("1 recommended update to");
    button(el, "Skip update 2")!.click();
    await flush();
    expect(calls[2]).toEqual(["instruction_update_skip", { id: "s1#2" }]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain("No recommended updates are waiting.");
  });

  it("shows why an accept was refused and leaves the update waiting", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "instruction_updates") return [update(1, { replace: "Gone." })];
      throw { kind: "invalid", message: "The text this update replaces isn't in the instructions for new agents exactly once anymore." };
    }) as never;
    const changed = vi.fn();
    const el = instructionUpdatesSection(call, changed);
    await flush();
    button(el, "Accept update 1")!.click();
    await flush();
    expect(el.textContent).toContain("exactly once anymore");
    expect(button(el, "Accept update 1")!.disabled).toBe(false);
    expect(button(el, "Accept update 1")!.closest("details")!.open).toBe(true);
    expect(changed).not.toHaveBeenCalled();
  });

  it("words the count for one, many and none", () => {
    expect(waitingLine([update(1)])).toBe("1 recommended update to your agents' instructions. Nothing changes until you accept one.");
    expect(waitingLine([update(1), update(2)])).toContain("2 recommended updates");
    expect(waitingLine([update(1, { state: "accepted" })])).toBe("No recommended updates are waiting.");
  });

  it("opens a source in the browser, and shows no link for one that isn't a web address", async () => {
    const calls: [string, unknown][] = [];
    const call = vi.fn(async (cmd: string, args?: unknown) => {
      if (cmd !== "instruction_scan_status") calls.push([cmd, args]);
      return cmd === "instruction_updates" ? [update(1), update(2, { source: "" })] : null;
    }) as never;
    const el = instructionUpdatesSection(call, () => {});
    await flush();
    button(el, "Open the source of update 1")!.click();
    expect(calls[1]).toEqual(["open_url", { url: "https://example.com/1" }]);
    expect(button(el, "Open the source of update 2")).toBeNull();
    expect(el.querySelectorAll("li")[1].textContent).not.toContain("Source:");
  });
});

it.each(["pending", "accepted", "skipped"] as const)("keeps %s proposals reviewable, with pending actions expanded", async (state) => {
  const el = instructionUpdatesSection(vi.fn(async () => [update(1, { state })]) as never, () => {});
  await flush();
  const disclosure = el.querySelector<HTMLDetailsElement>("li details")!;
  expect(disclosure.open).toBe(state === "pending");
  expect(disclosure.querySelector("blockquote")?.textContent).toBe("Text 1.");
  expect(button(el, state === "pending" ? "Accept update 1" : "Undo update 1")?.closest("details")).toBe(disclosure);
});
