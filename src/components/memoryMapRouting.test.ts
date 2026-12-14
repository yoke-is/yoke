// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { Project } from "../logic";
import type { SavedMemory } from "../memoryLogic";
const render = vi.fn();
let saved: SavedMemory[] = [{ key: "saved", text: "An existing memory", priority: null, said: null }];
vi.mock("../app", () => ({
  call: vi.fn(async (cmd: string) => cmd === "memory_read" ? { state: "ready", moments: [{ id: "found", kind: "memory", title: null, text: "A found thought", speaker: { key: "person:Pat", name: "Pat" }, at: 2, turn_ids: [] }] } : cmd === "memories_list" ? saved : cmd === "beads_list" ? [] : null),
  render, setView: vi.fn(() => render()), setMode: vi.fn(), state: { role: "host", projects: [] },
}));
const { memoryView, focusMemory, leaveMemory, resetMemory } = await import("./memoryView");
const project: Project = { id: "p", name: "Test", folder: "/test", kitchen: { host: "local", name: "test" } };
const draw = async (p = project) => { memoryView(p); await new Promise((resolve) => setTimeout(resolve, 0)); const pane = memoryView(p); document.body.replaceChildren(pane); return pane; };
/** Close the side panel's editor so the panel shows the thought's read-only detail and its pill. */
const readOnly = (pane: HTMLElement) => { [...pane.querySelectorAll<HTMLButtonElement>(".side-panel .mem-edit button")].find((b) => b.textContent === "Cancel")!.click(); const next = memoryView(project); document.body.replaceChildren(next); return next; };
const active = (pane: HTMLElement) => pane.querySelector('[aria-current="true"]')?.closest<HTMLElement>("[data-node]")?.dataset.node;
afterEach(() => { resetMemory(); document.body.replaceChildren(); render.mockClear(); saved = [{ key: "saved", text: "An existing memory", priority: null, said: null }]; });

it("focuses a found-memory request from a chat pill", async () => {
  focusMemory("saved");
  await draw();
  focusMemory("found");
  expect(active(await draw())).toBe("item:found");
});
it("does not retain an unresolved request across later reads or projects", async () => {
  focusMemory("future");
  await draw();
  saved.push({ key: "future", text: "A later unrelated save", priority: null, said: null });
  leaveMemory();
  expect(active(await draw({ ...project, id: "other" }))).not.toBe("item:mem:future");
});
it("opens a map memory destination with one render", async () => {
  focusMemory("saved");
  const pane = readOnly(await draw());
  render.mockClear();
  pane.querySelector<HTMLButtonElement>('.mem-map-detail .mem-pill')!.click();
  expect(render).toHaveBeenCalledTimes(1);
});

it("does not claim a requested found memory is missing while its read is pending", async () => {
  focusMemory("saved");
  await draw();
  leaveMemory();
  focusMemory("found");
  const loading = memoryView(project);
  try { expect(loading.textContent).not.toContain("Nothing is saved as mem:found"); }
  finally { await new Promise((resolve) => setTimeout(resolve, 0)); }
});

it("does not carry a pending request into a direct project switch", async () => {
  focusMemory("future");
  memoryView(project);
  saved = [...saved, { key: "future", text: "Another project's save", priority: null, said: null }];
  expect(active(await draw({ ...project, id: "other" }))).not.toBe("item:mem:future");
});

it("reveals a map Memory destination even when its author is filtered out of history", async () => {
  focusMemory("saved");
  let pane = await draw();
  [...pane.querySelectorAll<HTMLButtonElement>(".mem-filter button")].find((button) => button.textContent === "Agents")!.click();
  pane = readOnly(memoryView(project));
  expect(pane.querySelector('.mem-edit')).toBeNull();
  pane.querySelector<HTMLButtonElement>('.mem-map-detail .mem-pill')!.click();
  expect(memoryView(project).querySelector('.side-panel .mem-edit[data-id="mem:saved"]')).not.toBeNull();
});

it("keeps the selected history filter when the destination already matches it", async () => {
  saved = [{ key: "saved", text: "Pat's memory", priority: null, said: { by: "Pat", at: 1, message: null } }];
  focusMemory("saved");
  let pane = await draw();
  [...pane.querySelectorAll<HTMLButtonElement>(".mem-filter button")].find((button) => button.textContent === "People")!.click();
  pane = readOnly(memoryView(project));
  pane.querySelector<HTMLButtonElement>('.mem-map-detail .mem-pill')!.click();
  expect(memoryView(project).querySelector('.mem-filter [aria-pressed="true"]')?.textContent).toBe("People");
});
