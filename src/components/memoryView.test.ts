// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../logic";

const calls: [string, Record<string, unknown> | undefined][] = [];
let memory: unknown = { state: "off" };
let listFails = false;
let holdSave: Promise<void> | null = null;
let saveFails = false;
let saved = [{ key: "crawl-cap", text: "Cap srch-44 at 4x", priority: 1 }, { key: "never-idle", text: "No agent is idle", priority: null }];
const setMode = vi.fn();
vi.mock("../app", () => ({
  call: vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
    calls.push([cmd, a]);
    if (cmd === "memory_read") return memory;
    if (cmd === "memories_list") {
      if (listFails) throw { kind: "failed", message: "bd is busy" };
      return saved;
    }
    if (cmd === "memory_save") {
      if (holdSave) await holdSave;
      if (saveFails) throw { kind: "failed", message: "bd is locked" };
      saved = saved.map((m) => (m.key === a?.key ? { key: m.key, text: String(a?.text), priority: (a?.priority as number | null) ?? null } : m));
      return null;
    }
    if (cmd === "beads_list") return [{ id: "srch-44", title: "Raise the crawl rate", issue_type: "task", parent: null, description: "", status: "open", priority: 2, assignee: null, labels: [], dependencies: [], created_at: null, updated_at: null, closed_at: null }];
    return null;
  }),
  render: vi.fn(),
  setMode: (m: unknown) => setMode(m),
}));

const { focusMemory, memoryView, resetMemory } = await import("./memoryView");
const p: Project = { id: "p1", name: "Search", folder: "/x", kitchen: { host: "local", name: "search" } };
const flush = () => new Promise((r) => setTimeout(r, 0));
const moment = (id: string, kind: string, text: string, key: string, at: number) => ({ id, kind, title: null, text, speaker: { key, name: key.split(":")[1] }, at, turn_ids: [] });

/** Draw, let the reads land, draw again (as the app's render would). */
async function drawn(): Promise<HTMLElement> {
  memoryView(p);
  await flush();
  const el = memoryView(p);
  document.body.replaceChildren(el);
  return el;
}

afterEach(() => {
  resetMemory();
  calls.length = 0;
  document.body.replaceChildren();
});

describe("the Memory view", () => {
  it("says Sparkle is off and points to Settings, and still shows saved memories", async () => {
    memory = { state: "off" };
    const el = await drawn();
    expect(el.querySelector(".mem-notice")!.textContent).toContain("Sparkle is off for this project");
    expect([...el.querySelectorAll(".mem-saved .mem-text")].map((t) => t.textContent)).toEqual(["Cap srch-44 at 4x", "No agent is idle"]);
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Open Settings")!.click();
    expect(setMode).toHaveBeenCalledWith({ kind: "settings" });
  });

  it("graphs and lists decisions, memories and actions, credited, with a filter for people or agents", async () => {
    memory = {
      state: "ready",
      moments: [
        moment("d", "decision", "Start srch-44 with 500 sites", "person:Marcus Webb", 2_000),
        moment("a", "request.do", "I'll start srch-44 once approved", "agent:crawler", 3_000),
        moment("m", "memory", "Infra caps the crawl at 4x", "person:Marcus Webb", 1_000),
        moment("q", "question.open", "Why?", "person:Dev Okafor", 4_000),
      ],
    };
    const el = await drawn();
    expect(el.querySelectorAll(".mem-hub")).toHaveLength(1);
    expect([...el.querySelectorAll(".mem-timeline .mem-row .mem-text")].map((t) => t.textContent)).toEqual(["I'll start srch-44 once approved", "Start srch-44 with 500 sites", "Infra caps the crawl at 4x"]);
    expect(el.querySelector(".mem-timeline .mem-row")!.textContent).toContain("crawler");
    // A saved memory that names a task is in the graph too, marked as saved; Sparkle's memory as found.
    const saved = el.querySelector<HTMLElement>('.mem-node[data-id="mem:crawl-cap"]')!;
    expect(saved.textContent).toContain("Saved");
    expect(el.querySelector<HTMLElement>('.mem-node[data-id="m"]')!.textContent).toContain("Found");

    [...el.querySelectorAll(".mem-filter button")].find((b) => b.textContent === "Agents")!.dispatchEvent(new Event("click"));
    const agents = memoryView(p);
    expect([...agents.querySelectorAll(".mem-timeline .mem-row .mem-text")].map((t) => t.textContent)).toEqual(["I'll start srch-44 once approved"]);
    expect(agents.querySelectorAll(".mem-saved .mem-row")).toHaveLength(0);
  });

  it("credits Sparkle with a link to sparkle.ai, opened outside the app", async () => {
    memory = { state: "ready", moments: [] };
    const el = await drawn();
    const by = el.querySelector<HTMLAnchorElement>(".mem-by")!;
    expect(by.textContent).toBe("Powered by Sparkle");
    by.click();
    expect(calls).toContainEqual(["open_url", { url: "https://sparkle.ai" }]);
  });

  it("asks the core again each time the view is entered, not on every redraw", async () => {
    memory = { state: "no_key" };
    await drawn();
    memoryView(p);
    expect(calls.filter(([c]) => c === "memory_read")).toHaveLength(1);
    const { leaveMemory } = await import("./memoryView");
    leaveMemory();
    await drawn();
    expect(calls.filter(([c]) => c === "memory_read")).toHaveLength(2);
  });

  it("opens a memory a chat pill asked for, ready to edit, and saves its text and priority", async () => {
    memory = { state: "no_key" };
    focusMemory("never-idle");
    const el = await drawn();
    const editor = el.querySelector<HTMLElement>('.mem-edit[data-id="mem:never-idle"]')!;
    expect(editor).not.toBeNull();
    const text = editor.querySelector("textarea")!;
    expect(text.value).toBe("No agent is idle");
    text.value = "No agent is ever idle";
    editor.querySelector("select")!.value = "0";
    [...editor.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
    await flush();
    expect(calls).toContainEqual(["memory_save", { id: "p1", key: "never-idle", text: "No agent is ever idle", priority: 0 }]);
    const after = memoryView(p);
    expect(after.querySelector(".mem-edit")).toBeNull();
    expect(after.querySelector('.mem-saved [data-id="mem:never-idle"]')!.textContent).toContain("P0");
  });

  it("says so when a pill names a memory the project doesn't have", async () => {
    memory = { state: "no_key" };
    focusMemory("gone");
    const el = await drawn();
    expect(el.textContent).toContain("Nothing is saved as mem:gone in this project.");
  });

  it("keeps what's typed in the editor when the window redraws", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    const text = el.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!;
    text.value = "Cap srch-44 at 3x";
    text.dispatchEvent(new Event("input"));
    const select = el.querySelector<HTMLSelectElement>(".mem-edit select")!;
    select.value = "2";
    select.dispatchEvent(new Event("change"));
    const again = memoryView(p);
    expect(again.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe("Cap srch-44 at 3x");
    expect(again.querySelector<HTMLSelectElement>(".mem-edit select")!.value).toBe("2");
  });

  it("closes the editor after a save whose list reload fails, keeping the list and saying so", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    listFails = true;
    try {
      [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
      await flush();
      const after = memoryView(p);
      expect(after.querySelector(".mem-edit")).toBeNull();
      expect(after.querySelectorAll(".mem-saved .mem-row")).toHaveLength(2);
      expect(after.textContent).toContain("Saved, but couldn't reload the list: bd is busy");
    } finally {
      listFails = false;
    }
  });

  it("a save that lands late leaves the editor the person has moved on to open", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    let land = () => {};
    holdSave = new Promise((r) => (land = r));
    try {
      [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
      focusMemory("never-idle");
      const next = memoryView(p);
      const text = next.querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:never-idle"] textarea')!;
      text.value = "Half typed";
      text.dispatchEvent(new Event("input"));
      land();
      await flush();
      expect(calls.filter(([c]) => c === "memories_list")).toHaveLength(2);
      const after = memoryView(p);
      expect(after.querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:never-idle"] textarea')!.value).toBe("Half typed");
    } finally {
      holdSave = null;
    }
  });

  it("a save that fails after the person moved on says so on the list, not in the editor they're in", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    let land = () => {};
    holdSave = new Promise((r) => (land = r));
    saveFails = true;
    try {
      [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
      focusMemory("never-idle");
      land();
      await flush();
      const after = memoryView(p);
      expect(after.querySelector(".mem-edit .mem-error")).toBeNull();
      expect(after.querySelector(".mem-saved")!.textContent).toContain(`Couldn't save mem:crawl-cap ("Cap srch-44 at 4x"): bd is locked`);
      // Saving another memory doesn't clear it: only crawl-cap saving does.
      saveFails = false;
      holdSave = null;
      [...after.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
      await flush();
      expect(memoryView(p).querySelector(".mem-saved")!.textContent).toContain("Couldn't save mem:crawl-cap");
    } finally {
      holdSave = null;
      saveFails = false;
    }
  });
});
