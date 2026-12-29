// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../app", () => ({ setView: vi.fn(), call: vi.fn(), render: vi.fn(), state: { projects: [], selected: "p", view: "board", mode: { kind: "view" } } }));
vi.mock("../board", () => ({ openBead: vi.fn() }));
afterEach(async () => {
  const { chat } = await import("../chat");
  for (const value of Object.values(chat)) if (value instanceof Map) value.delete("p");
  vi.clearAllMocks();
});
it("shows kind, priority and size together for both task and epic references", async () => {
  const { noteBeads } = await import("../chat");
  const { beadChip } = await import("./beadChip");
  const { openBead } = await import("../board");
  for (const kind of ["task", "epic"]) {
    const id = `yoke-${kind}`;
    noteBeads("p", [{ id, issue_type: kind, status: "open", priority: 1, labels: ["size:XS"], title: kind, description: "", parent: null, assignee: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }] as never);
    const pill = beadChip(id, "p");
    expect(pill.classList.contains("task-id-pill")).toBe(true);
    expect(pill.querySelector(".pill-id")?.textContent).toBe(`${kind}-${kind}`);
    expect(pill.querySelector(".prio")?.textContent).toBe("P1");
    expect(pill.querySelector(".prio")?.nextElementSibling?.textContent).toBe("XS");
    pill.querySelector<HTMLButtonElement>(".pill-open")!.click();
    expect(openBead).toHaveBeenCalledWith(id);
  }
});
it("refreshes size-only metadata and clears it after a failed metadata read", async () => {
  const { chat, noteBeads, loadBeadIds } = await import("../chat");
  const b = { id: "yoke-size", issue_type: "task", status: "open", priority: 1, labels: ["size:S"], title: "Size", description: "", parent: null, assignee: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };
  noteBeads("p", [b] as never);
  expect(noteBeads("p", [{ ...b, labels: ["size:XL"] }] as never)).toBe(true);
  expect(chat.beadSizes.get("p")?.get(b.id)).toBe("XL");
  const { call } = await import("../app");
  vi.mocked(call).mockRejectedValueOnce(new Error("offline"));
  await loadBeadIds("p");
  expect(chat.beadSizes.has("p")).toBe(false);
});

it("goes on reading task- and epic- when the tasks can no longer be read", async () => {
  const { noteBeads, loadBeadIds } = await import("../chat");
  const { beadChip } = await import("./beadChip");
  const b = { status: "open", priority: 1, labels: [], title: "", description: "", parent: null, assignee: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };
  noteBeads("p", [{ ...b, id: "yoke-6r31b", issue_type: "task" }, { ...b, id: "yoke-760w", issue_type: "epic" }] as never);
  const { call } = await import("../app");
  vi.mocked(call).mockRejectedValueOnce(new Error("offline"));
  await loadBeadIds("p");
  const shown = ["yoke-6r31b", "yoke-760w"].map((id) => beadChip(id, "p")).map((pill) => [pill.textContent, pill.title]);
  expect(shown).toEqual([["task-6r31b", "task-6r31b · open task details"], ["epic-760w", "epic-760w · open task details"]]);
});

it("reads task- or epic- before its status is known, never the tracker's own id", async () => {
  const { taskIdPill } = await import("./taskIdPill");
  const words = (data: { id: string; epic?: boolean }) => {
    const pill = taskIdPill(data, vi.fn());
    return [pill.textContent, pill.title, pill.querySelector("button")!.getAttribute("aria-label")];
  };
  expect(words({ id: "yoke-6r31b" })).toEqual(["task-6r31b", "task-6r31b · open on the board", "task-6r31b · Open on the board"]);
  expect(words({ id: "yoke-760w", epic: true })).toEqual(["epic-760w", "epic-760w · open on the board", "epic-760w · Open on the board"]);
});

it("keeps passive excerpts honest and leaves the surrounding control in charge", async () => {
  const { taskIdPill } = await import("./taskIdPill");
  const open = vi.fn();
  const pill = taskIdPill({ id: "yoke-one", mark: { epic: false, color: "gray", words: "Backlog" }, priority: 1, size: "S" }, open, { passive: true });
  expect(pill.querySelector("button")).toBeNull();
  expect(pill.title).not.toContain("open on the board");
  expect(pill.getAttribute("aria-label")).toContain("task-one");
  expect(pill.querySelector(".pill-badges")?.getAttribute("aria-hidden")).toBe("true");
  pill.click(); expect(open).not.toHaveBeenCalled();
});

it("keeps the priority editor accessible without opening the task", async () => {
  const { taskIdPill } = await import("./taskIdPill");
  const open = vi.fn();
  const editor = document.createElement("button"); editor.textContent = "P1";
  const pill = taskIdPill({ id: "yoke-one", priority: 1, size: "M" }, open, { priorityControl: editor });
  expect(pill.querySelector("button button")).toBeNull();
  expect(editor.closest('[aria-hidden="true"]')).toBeNull();
  editor.click(); expect(open).not.toHaveBeenCalled();
  pill.querySelector<HTMLButtonElement>(".pill-open")!.click(); expect(open).toHaveBeenCalledOnce();
});
