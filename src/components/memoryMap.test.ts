// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { mapGraph } from "../memoryMapLogic";
import { savedItems } from "../memoryLogic";
import { memoryMap, disposeMemoryMap } from "./memoryMap";

const items = savedItems([{ key: "limit", text: "A complete saved thought", priority: null, said: null }], new Set());
afterEach(() => { disposeMemoryMap(); document.body.replaceChildren(); });
it("exposes the focused thought and destination pill separately from refocus", () => {
  const graph = mapGraph(items, [], [], []);
  const nav = { focus: "item:mem:limit", history: [] as string[], contextOnly: false };
  const select = vi.fn();
  const destination = vi.fn();
  const pane = memoryMap(graph, nav, select, () => {}, () => {
    const b = document.createElement("button"); b.textContent = "mem-limit"; b.onclick = destination; return b;
  });
  document.body.append(pane);
  expect(pane.getAttribute("aria-hidden")).not.toBe("true");
  expect(pane.querySelector('[aria-current="true"]')?.textContent).toContain("A complete saved thought");
  const pill = [...pane.querySelectorAll("button")].find((b) => b.textContent === "mem-limit")!;
  pill.click();
  expect(destination).toHaveBeenCalledOnce();
  expect(select).not.toHaveBeenCalled();
  expect(pane.querySelector<HTMLButtonElement>('[aria-label="Back through Memory connections"]')?.disabled).toBe(true);
});

it("restores the same map control after a polling redraw without stealing new focus", async () => {
  const graph = mapGraph(items, [], [], []);
  const nav = { focus: "item:mem:limit", history: [] as string[], contextOnly: false };
  const draw = () => memoryMap(graph, nav, () => {}, () => {}, () => document.createElement("button"));
  const old = draw(); document.body.append(old);
  old.querySelector<HTMLButtonElement>('.mem-thought-select')!.focus();
  const next = draw(); document.body.replaceChildren(next);
  await vi.waitFor(() => expect(document.activeElement).toBe(next.querySelector('.mem-thought-select')));
  const fresh = draw();
  const other = document.createElement("button");
  document.body.replaceChildren(fresh, other); other.focus();
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(document.activeElement).toBe(other);
});

it("distinguishes an unavailable recorded source from a memory with no source", () => {
  const withSource = { ...items[0], message: "gone" };
  const graph = mapGraph([withSource], [], [], []);
  const nav = { focus: `item:${withSource.id}`, history: [] as string[], contextOnly: false };
  const pane = memoryMap(graph, nav, () => {}, () => {}, () => document.createElement("button"));
  document.body.append(pane);
  expect(pane.querySelector('.mem-map-sources .mem-map-empty')?.textContent).toBe("Source message unavailable");
});
