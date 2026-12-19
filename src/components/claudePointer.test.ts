// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({ offer: true, fail: false, calls: [] as [string, unknown][] }));
vi.mock("../app", async (orig) => ({
  ...(await orig<typeof import("../app")>()),
  call: vi.fn(async (cmd: string, args?: unknown) => {
    backend.calls.push([cmd, args]);
    if (cmd === "claude_pointer_offer") return backend.offer;
    if (cmd === "point_claude_md" && backend.fail) throw { message: "Yoke couldn't write CLAUDE.md in this project's folder." };
    if (cmd === "point_claude_md") return { id: "A1", kind: "claude_pointer", project: "p", summary: "Wrote CLAUDE.md", undone: false };
    return null;
  }),
}));

const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  document.body.replaceChildren();
  backend.offer = true;
  backend.fail = false;
  backend.calls = [];
});

async function addAgent(host: string, tile: string) {
  const { state } = await import("../app");
  state.projects = [{ id: "p", name: "Project", folder: "/p", kitchen: { host, name: "p" } }] as never;
  state.selected = "p";
  const { openDialog, dialogOverlay } = await import("./dialogs");
  openDialog("bots", "p");
  const el = dialogOverlay()!;
  document.body.append(el);
  el.querySelector<HTMLButtonElement>(".where-here")!.click();
  [...el.querySelectorAll<HTMLButtonElement>(".type-tile")].find((b) => b.textContent?.includes(tile))!.click();
  await settle();
  return el;
}

const pointButton = (el: HTMLElement) => [...el.querySelectorAll("button")].find((b) => b.textContent === "Point CLAUDE.md at AGENTS.md");

it("offers the pointer for a Claude agent when the folder has only AGENTS.md, and writes it on press", async () => {
  const el = await addAgent("local", "Claude");
  expect(el.textContent).toContain("Claude agents read CLAUDE.md, not AGENTS.md");
  pointButton(el)!.click();
  await settle();
  expect(backend.calls).toContainEqual(["point_claude_md", { id: "p" }]);
  expect(el.textContent).toContain("Wrote CLAUDE.md with one line, @AGENTS.md. Undo is at the top of the project's chat.");
  expect(pointButton(el)).toBeUndefined();
});

it("shows no offer when Yoke finds a CLAUDE.md already there", async () => {
  backend.offer = false;
  const el = await addAgent("local", "Claude");
  expect(pointButton(el)).toBeUndefined();
});

it("never offers it for a Codex agent, which reads AGENTS.md, or on another Mac", async () => {
  expect(pointButton(await addAgent("local", "Codex"))).toBeUndefined();
  expect(pointButton(await addAgent("imac", "Claude"))).toBeUndefined();
  expect(backend.calls.some(([c]) => c === "claude_pointer_offer")).toBe(false);
});

it("says why a write failed and lets the person try again", async () => {
  backend.fail = true;
  const el = await addAgent("local", "Claude");
  pointButton(el)!.click();
  await settle();
  expect(el.textContent).toContain("Yoke couldn't write CLAUDE.md in this project's folder.");
  expect(pointButton(el)!.disabled).toBe(false);
});
