// @vitest-environment happy-dom
import { memoryId } from "../memoryIdLogic";
import { describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", mode: { kind: "view" }, view: "chat", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
const openBead = vi.fn();
vi.mock("../board", () => ({ openBead }));
const openIdea = vi.fn();
vi.mock("./ideasView", () => ({ openIdea }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

describe("bead pills in a reply", () => {
  it("shows a known id (dotted child ids too) as a pill with its status dot that opens the card; unknown ids stay text", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { chatTask, clearChatTask } = await import("./chatTaskPanel");
    app.state.projects = [p];
    chat.beadIds.set("p", new Set(["yoke-1v8", "yoke-1v8.4"]));
    chat.beadMarks.set("p", new Map(["yoke-1v8", "yoke-1v8.4"].map((id) => [id, { epic: false, color: "gray", words: "Task" }])));
    chat.beadColumns.set("p", new Map([["yoke-1v8", "backlog"], ["yoke-1v8.4", "in_progress"]]));
    chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: "status?", to: "p", label: "Concierge" },
      { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "yoke-1v8.4 is underway (epic yoke-1v8); yoke-zzz isn't a bead." },
    ] as never);
    const el = chatView(p as never);
    const pills = [...el.querySelectorAll<HTMLButtonElement>(".bead-pill")];
    expect(pills.map((b) => b.textContent)).toEqual(["task-1v8.4", "task-1v8"]);
    expect(pills[0].querySelector(".dot")?.classList).toContain("col-in_progress");
    expect(el.textContent).toContain("yoke-zzz isn't a bead.");
    pills[0].click();
    expect(chatTask(p.id)).toBe("yoke-1v8.4");
    expect(app.setView).not.toHaveBeenCalled();
    clearChatTask();
  });

  it("shows a known id in a sent message as a pill too, beside an @mention", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const { chatTask, clearChatTask } = await import("./chatTaskPanel");
    app.state.projects = [p];
    chat.beadIds.set("p", new Set(["yoke-1v8"]));
    chat.threads.set("p", [{ type: "sent", id: "m3", at: 1, text: "re: yoke-1v8 can @AD land this? yoke-zzz too", to: "p", label: "Concierge" }] as never);
    const bubble = chatView(p as never).querySelector('[data-msg="m3"] .bubble')!;
    expect([...bubble.querySelectorAll(".bead-pill")].map((b) => b.textContent)).toEqual(["task-1v8"]);
    expect(bubble.textContent).toContain("yoke-zzz too");
    bubble.querySelector<HTMLButtonElement>(".bead-pill")!.click();
    expect(chatTask(p.id)).toBe("yoke-1v8");
    clearChatTask();
  });

  it("shows an idea named in the chat as an idea that opens in Ideas, read when the chat names one", async () => {
    const { chat, namedIds, noteIdeas } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    chat.beadIds.set("p", new Set(["yoke-1v8"]));
    chat.threads.set("p", [{ type: "sent", id: "m9", at: 1, text: "re: idea-i1 who joins first? See task-1v8", to: "p", label: "Concierge" }] as never);
    const pills = () => [...chatView(p as never).querySelectorAll<HTMLElement>('[data-msg="m9"] .bubble .bead-pill')];
    expect(pills().map((b) => b.textContent)).toEqual(["task-1v8"]);
    expect(noteIdeas("p", [{ id: "yoke-i1", title: "Video calls" }])).toBe(true);
    expect(noteIdeas("p", [{ id: "yoke-i1", title: "Video calls" }])).toBe(false);
    expect(namedIds("p")).toBe(namedIds("p"));
    const [idea, task] = pills();
    expect([idea.textContent, task.textContent]).toEqual(["idea-i1", "task-1v8"]);
    expect(idea.querySelector("button")!.getAttribute("aria-label")).toBe("idea-i1 · Open in Ideas · Video calls");
    expect(idea.querySelector(".dot")).toBeNull();
    // Nothing that counts tasks sees it.
    expect(chat.beadIds.get("p")).toEqual(new Set(["yoke-1v8"]));
    idea.querySelector("button")!.click();
    await vi.waitFor(() => expect(openIdea).toHaveBeenCalledWith("p", "yoke-i1"));
    chat.ideas.delete("p");
  });

  it("uses the selected Remix glyph for saved-memory pills", async () => {
    const { memoryChip } = await import("./threadTestHelpers");
    app.state.role = "guest";
    try {
      const pill = memoryChip("deploys-no-approval", "p");
      expect(pill.querySelector("svg path")?.getAttribute("d")).toContain("M19.5 4.7832V7.6709");
      expect(pill.querySelector("svg")?.getAttribute("fill")).toBe("currentColor");
    } finally {
      app.state.role = "host";
    }
  });

  it("resolves a displayed memory id in chat to the stored memory", async () => {
    const { resetMemory } = await import("./memoryView");
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    resetMemory();
    app.call.mockResolvedValue([{ key: "site-matches-app", text: "Keep the site aligned with the app", priority: null, said: null }] as never);
    const shown = memoryId({ project: "p", source: "saved", storageId: "site-matches-app" });
    try {
      chat.threads.set("p", [{ type: "sent", id: "ref", at: 1, text: `see ${shown}`, to: "p", label: "Concierge" }] as never);
      chatView(p as never);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const pill = chatView(p as never).querySelector<HTMLButtonElement>("button.mem-pill")!;
      expect(pill.textContent).toBe(shown);
      expect(pill.dataset.memoryKey).toBe("site-matches-app");
      expect(pill.title).toContain("Keep the site aligned with the app");
    } finally {
      resetMemory();
      app.call.mockResolvedValue(null);
    }
  });

  it("says Memory saved only for a confirmed saved memory", async () => {
    const { resetMemory } = await import("./memoryView");
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    resetMemory();
    app.call.mockResolvedValue([{ key: "confirmed", text: "Saved", priority: null, said: null }] as never);
    try {
      chat.threads.set("p", [{ type: "sent", id: "saved", at: 1, text: "remember", to: "p", label: "Concierge" }, { type: "reply", id: "saved", at: 2, file: "saved.md", seq: null, is_final: true, text: "Saved as mem:confirmed and per mem:confirmed. mem:missing and mem-leak" }] as never);
      chatView(p as never);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const view = chatView(p as never);
      const id = (storageId: string) => memoryId({ project: "p", source: "saved", storageId });
      expect(view.textContent).toContain(`Memory saved ${id("confirmed")}`);
      expect(view.textContent).not.toContain(`Memory saved ${id("missing")}`);
      expect(view.querySelector('.mem-pill[data-memory-key="missing"]')).not.toBeNull();
      expect(view.textContent).toContain(`per ${id("confirmed")}`);
      expect(view.querySelector('.mem-pill[data-memory-key="leak"]')).toBeNull();
    } finally {
      resetMemory();
      app.call.mockResolvedValue(null);
    }
  });

  it("shows mem:<key> as a memory pill that opens the Memory view; a guest's is only a label", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    app.state.projects = [p];
    chat.threads.set("p", [
      { type: "sent", id: "m2", at: 1, text: "remember that", to: "p", label: "Concierge" },
      { type: "reply", id: "m2", at: 2, file: "m2.md", seq: null, is_final: true, text: "Got it, added to memory mem:deploys-no-approval. Also mem:yoke-1v8 for yoke-1v8." },
    ] as never);
    const el = chatView(p as never);
    const pill = el.querySelector<HTMLButtonElement>("button.mem-pill")!;
    expect(pill.textContent).toBe(memoryId({ project: "p", source: "saved", storageId: "deploys-no-approval" }));
    // A key that is a bead id stays a memory pill; the same id on its own is still a bead pill.
    expect([...el.querySelectorAll("button.mem-pill")].map((b) => b.textContent)).toEqual(["deploys-no-approval", "yoke-1v8"].map((storageId) => memoryId({ project: "p", source: "saved", storageId })));
    expect([...el.querySelectorAll(".bead-pill")].map((b) => b.textContent)).toContain("task-1v8");
    expect(pill.querySelector("svg")).not.toBeNull();

    expect(pill.title).toContain("deploys-no-approval");
    expect(pill.nextSibling?.textContent).toMatch(/^\. Also/);
    pill.click();
    expect(app.setView).toHaveBeenCalledWith("memory");

    const { memoryChip } = await import("./threadTestHelpers");
    app.state.role = "guest";
    try {
      const guest = memoryChip("deploys-no-approval", "p");
      expect(guest.tagName).toBe("SPAN");
      expect(guest.textContent).toBe(memoryId({ project: "p", source: "saved", storageId: "deploys-no-approval" }));
    } finally {
      app.state.role = "host";
    }
  });
});

describe("message references in chat", () => {
  it("uses a chat icon and short label and jumps to the exact message", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    const id = "01M9R1DFEHMFYJGSZP7BT3DPGM";
    app.state.projects = [p];
    chat.threads.set("p", [
      { type: "sent", id, at: 1, text: "Original ask", to: "p", label: "Concierge" },
      { type: "sent", id: "reply", at: 2, text: `See Yoke msg ${id}.`, to: "p", label: "Concierge" },
    ] as never);
    const view = chatView(p as never);
    const pill = view.querySelector<HTMLButtonElement>(".msg-pill")!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toBe("msg-BT3DPGM");
    expect(pill.querySelector("svg")).not.toBeNull();
    expect(pill.querySelector(".dot")).toBeNull();
    pill.click();
    expect(app.setView).toHaveBeenCalledWith("chat");
    const again = chatView(p as never);
    await Promise.resolve();
    expect(again.querySelector(`[data-msg="${id}"]`)?.classList.contains("shown")).toBe(true);
  });
});
