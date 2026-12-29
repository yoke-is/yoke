// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LiveEvent } from "../liveTalk";
import type { Project } from "../logic";

const project = (id: string, name: string) => ({ id, name, folder: "/y", kitchen: { host: "local", name: "yoke" } }) as unknown as Project;
const garden = project("g", "Garden");
const other = project("o", "Other");
const render = vi.fn();
const call = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => null);
vi.mock("../app", () => ({ render, state: { projects: [garden, other], selected: "o", joined: [], role: "host" }, call }));

const live = await import("../liveTalk");
const { liveTalkView } = await import("./liveTalkView");
const { observeStop } = await import("../stopSignal");

let tell: (e: LiveEvent) => void;
const $ = (main: HTMLElement, sel: string) => main.querySelector<HTMLElement>(sel)!;
const go = (main: HTMLElement) => $(main, ".live-head button") as HTMLButtonElement;
const start = async (main: HTMLElement) => { go(main).click(); await vi.waitFor(() => expect(go(main).textContent).toBe("Leave")); await Promise.resolve(); };
const drew = (src: string): LiveEvent => ({ type: "made", id: "map", agent: "Wren", title: "Map", content: { kind: "picture", src, alt: "A map" } });

beforeEach(() => {
  observeStop(false);
  live.setLiveSource({ offered: () => true, join: async (_p, t) => { tell = t; return { leave: () => {} }; } });
  render.mockClear();
});
afterEach(() => { live.setLiveSource(null); document.body.replaceChildren(); });

it("shows what the agents make as they make it, in the same box, without a redraw of the window", async () => {
  const main = liveTalkView(garden);
  document.body.append(main);
  expect($(main, ".live-works").hidden).toBe(true);
  await start(main);
  await vi.waitFor(() => expect($(main, ".live-line").textContent).toBe("Agents are listening."));
  tell({ type: "people", people: [{ id: "p", name: "Priya" }, { id: "s", name: "Sam" }] });
  tell({ type: "speaking", who: "p" });
  expect([...main.querySelectorAll(".live-people li")].map((l) => l.textContent)).toEqual(["Priya is speaking", "Sam"]);
  render.mockClear();
  tell({ type: "making", id: "map", agent: "Wren", title: "Map" });
  const box = $(main, ".live-work");
  expect([box.getAttribute("aria-label"), $(main, ".live-now").textContent, box.querySelector("img")]).toEqual(["Map, by Wren", "Working on it", null]);
  tell(drew("data:image/png;base64,AA"));
  expect([$(main, ".live-work") === box, box.querySelector("img")!.alt, $(main, "[role=status]").textContent]).toEqual([true, "A map", "Wren made Map"]);
  tell(drew("data:image/png;base64,BB"));
  expect([main.querySelectorAll(".live-work").length, box.querySelector("img")!.getAttribute("src"), $(main, ".live-now").textContent, $(main, "[role=status]").textContent])
    .toEqual([1, "data:image/png;base64,BB", "Version 2", "Wren updated Map, version 2"]);
  tell({ type: "made", id: "plan", agent: "Maple", title: "Plan", content: { kind: "page", text: "**Saturday**\n\n- Bring pots" } });
  expect([$(main, ".live-page strong").textContent, $(main, ".live-page li").textContent]).toEqual(["Saturday", "Bring pots"]);
  expect([...main.querySelectorAll(".live-work")].map((w) => w.classList.contains("latest"))).toEqual([false, true]);
  expect(render).not.toHaveBeenCalled();
  go(main).click();
  expect([$(main, ".live-line").textContent, main.querySelectorAll(".live-work").length, go(main).textContent]).toEqual(["What the agents made stays here until Yoke restarts.", 2, "Start talking"]);
});

it("keeps its element, and the box's, across the window's redraws", async () => {
  const main = liveTalkView(garden);
  document.body.append(main);
  const body = $(main, ".live-talk");
  main.prepend(document.createElement("nav"));
  expect([liveTalkView(garden) === main, main.firstElementChild === body, main.children.length]).toEqual([true, true, 1]);
});

it("loads no picture from elsewhere", async () => {
  const main = liveTalkView(garden);
  await start(main);
  for (const src of ["https://example.com/a.png", "file:///etc/a.png", "data:text/html,hi"]) {
    tell(drew(src));
    expect([main.querySelector("img"), $(main, ".live-body").textContent], src).toEqual([null, "This picture can't be shown."]);
  }
});

it("opens a page's file link in the talk's project, whichever one is selected", async () => {
  const main = liveTalkView(garden);
  document.body.append(main);
  await start(main);
  tell({ type: "made", id: "plan", agent: "Maple", title: "Plan", content: { kind: "page", text: "See [the plan](docs/plan.md)" } });
  main.querySelector<HTMLElement>(".live-page a, .live-page button")!.click();
  await vi.waitFor(() => expect(call.mock.calls.map(([, args]) => args)).toContainEqual(expect.objectContaining({ id: "g", path: "docs/plan.md" })));
});

it("asks for a redraw when a talk starts and ends, for the tab's dot", async () => {
  const main = liveTalkView(garden);
  await start(main);
  expect(render).toHaveBeenCalledTimes(1);
  go(main).click();
  expect(render).toHaveBeenCalledTimes(2);
});

it("says which project's talk to leave before joining another", async () => {
  await start(liveTalkView(garden));
  const main = liveTalkView(other);
  expect([$(main, ".live-line").textContent, go(main).disabled]).toEqual(["You're live in Garden. Leave there first.", true]);
  live.leaveLive();
  expect(go(liveTalkView(other)).disabled).toBe(false);
});

it("says why it couldn't join", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  live.setLiveSource({ offered: () => true, join: async () => { throw new Error("no server"); } });
  const main = liveTalkView(garden);
  go(main).click();
  await vi.waitFor(() => expect($(main, ".live-problem").textContent).toBe("Couldn't join. Try again."));
  expect([$(main, ".live-problem").hidden, go(main).textContent]).toEqual([false, "Start talking"]);
  log.mockRestore();
});
