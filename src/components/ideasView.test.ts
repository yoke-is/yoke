// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Idea } from "../ideasLogic";
import type { Project } from "../logic";

const p = { id: "p1", name: "Garden", folder: "/g", kitchen: { host: "local" } } as unknown as Project;
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), select: vi.fn(), setView: vi.fn(), state: { selected: "p1", view: "ideas", mode: { kind: "view" }, projects: [] as Project[] } }));
const board = vi.hoisted(() => ({ closeIdeaSketch: vi.fn(async () => true), pauseIdeaPages: vi.fn() }));
vi.mock("../app", () => app);
vi.mock("../board", () => board);
const noteIdeas = vi.hoisted(() => vi.fn());
vi.mock("../chat", () => ({ chat: { threads: new Map() }, noteIdeas, threadTurns: () => [] }));
vi.mock("../role", () => ({ viewerIn: () => ({ name: "Ana Lee" }) }));
vi.mock("./boardView", () => ({ ideaDetailsView: (_: Project, id: string) => Object.assign(document.createElement("div"), { className: "details", textContent: id }) }));
vi.mock("./chatTaskPanel", () => ({ openChatTask: vi.fn() }));
vi.mock("./status", () => ({ noticeLine: () => null }));

const idea = (id: string, title: string, over: Partial<Idea> = {}): Idea => ({ id, title, words: "", by: "Ana Lee", created_at: "2026-12-20T09:00:00Z", comments: 0, set_aside: false, ...over });
let stored: Idea[];
let view: HTMLElement;
let ideas: typeof import("./ideasView");
const deferred = <T>() => {
  let settle!: { resolve(v: T): void; reject(e: unknown): void };
  const promise = new Promise<T>((resolve, reject) => (settle = { resolve, reject }));
  return { promise, ...settle };
};
const flush = () => new Promise((r) => setTimeout(r, 0));
const press = (name: string) => {
  const b = [...view.querySelectorAll("button")].find((x) => x.textContent!.trim() === name || x.querySelector(".idea-row-title")?.textContent === name);
  if (!b) throw new Error(`no ${name} in ${view.textContent}`);
  b.click();
  return b;
};
const heading = () => view.querySelector(".idea-page-side h2")?.textContent;
const said = () => view.querySelector(".idea-said")?.textContent;
const titles = () => [...view.querySelectorAll(".idea-row-title")].map((x) => x.textContent);
/** What answers a change; `ideas_list` answers `stored`. */
let change: (cmd: string, args: Record<string, string>) => Promise<unknown>;

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  document.body.replaceChildren();
  stored = [idea("y-1", "Water less"), idea("y-2", "Grow figs", { created_at: "2026-12-19T09:00:00Z" })];
  change = async () => null;
  app.state.view = "ideas";
  app.state.projects = [p];
  app.setView.mockReset().mockImplementation((v: string) => { app.state.view = v; app.render(); });
  app.call.mockReset().mockImplementation((cmd: string, args: Record<string, string>) => (cmd === "ideas_list" ? Promise.resolve(structuredClone(stored)) : change(cmd, args)));
  board.closeIdeaSketch.mockReset().mockResolvedValue(true);
  ideas = await import("./ideasView");
  app.render.mockReset().mockImplementation(() => document.body.replaceChildren((view = ideas.ideasView(p))));
  app.render();
  await flush();
});
afterEach(() => ideas.leaveIdeas());

const write = (title: string, words = "") => {
  press("New idea");
  const t = view.querySelector<HTMLInputElement>("[name=idea-title]")!;
  t.value = title;
  t.dispatchEvent(new Event("input"));
  view.querySelector<HTMLTextAreaElement>("[name=idea-words]")!.value = words;
};

it("shows the ideas with the first one open, and the empty state with none", async () => {
  expect(titles()).toEqual(["Water less", "Grow figs"]);
  expect([heading(), view.querySelector(".details")!.textContent]).toEqual(["Water less", "y-1"]);
  expect(view.className).toBe("ideas");
  ideas.leaveIdeas();
  stored = [];
  app.render();
  await flush();
  expect(view.querySelector(".idea-empty h2")!.textContent).toBe("No ideas yet");
});

it("opens the idea pressed, and that one again after a reload", async () => {
  press("Grow figs");
  await flush();
  expect([heading(), view.className]).toEqual(["Grow figs", "ideas idea-picked"]);
  ideas.leaveIdeas();
  vi.resetModules();
  ideas = await import("./ideasView");
  app.render();
  await flush();
  expect(heading()).toBe("Grow figs");
});

it("opens an idea named in the chat, one added since the list was read included", async () => {
  expect(noteIdeas).toHaveBeenLastCalledWith("p1", [expect.objectContaining({ id: "y-1", title: "Water less" }), expect.objectContaining({ id: "y-2", title: "Grow figs" })]);
  ideas.leaveIdeas();
  app.state.view = "chat";
  ideas.openIdea("p1", "y-2");
  await flush();
  expect([app.state.view, heading()]).toEqual(["ideas", "Grow figs"]);

  ideas.leaveIdeas();
  app.state.view = "chat";
  const list = deferred<Idea[]>();
  app.call.mockImplementation(() => list.promise);
  ideas.openIdea("p1", "y-3");
  await flush();
  expect(heading()).toBeUndefined();
  list.resolve([...stored, idea("y-3", "Plant beans")]);
  await flush();
  expect([app.state.view, heading()]).toEqual(["ideas", "Plant beans"]);
});

it("stays on an idea whose drawing isn't kept yet", async () => {
  board.closeIdeaSketch.mockResolvedValue(false);
  press("Grow figs");
  await flush();
  expect(heading()).toBe("Water less");
});

it("adds an idea and opens it, with an Undo that sets it aside", async () => {
  const answer = deferred<string>();
  change = () => answer.promise;
  write(" Keep bees ", "Two hives");
  press("Add idea");
  expect(app.call).toHaveBeenCalledWith("idea_create", { id: "p1", title: "Keep bees", words: "Two hives" });
  // While it is being added: no second add, no Cancel, and the words hold still.
  press("Adding…");
  press("Cancel");
  view.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(view.querySelector<HTMLInputElement>("[name=idea-title]")!.readOnly).toBe(true);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "idea_create")).toHaveLength(1);
  stored = [idea("y-3", "Keep bees", { words: "Two hives", created_at: "2026-12-23T09:00:00Z" }), ...stored];
  answer.resolve("y-3");
  await flush();
  expect([heading(), said(), titles().length]).toEqual(["Keep bees", "Added “Keep bees”. Undo", 3]);
  change = async () => { stored[0].set_aside = true; return null; };
  press("Undo");
  await flush();
  expect(app.call).toHaveBeenCalledWith("idea_undo", { id: "p1", idea: "y-3" });
  expect(said()).toBe("Undone. “Keep bees” is set aside.");
  expect(view.querySelector("header button")!.textContent).toBe("Reopen");
});

it("keeps the words when an idea can't be added, and says when that isn't known", async () => {
  change = async () => { throw { kind: "refused", message: "No room." }; };
  write("Keep bees", "Two hives");
  press("Add idea");
  await flush();
  expect(view.querySelector("form [role=alert]")!.textContent).toMatch(/^Couldn't add it: .*No room\.$/);
  expect(view.querySelector<HTMLInputElement>("[name=idea-title]")!.value).toBe("Keep bees");
  change = async () => { throw { kind: "unconfirmed", message: "slow" }; };
  press("Add idea");
  await flush();
  expect(view.querySelector("form [role=alert]")!.textContent).toBe("Yoke can't tell whether this idea was added. Look for it in the list before you add it again.");
});

it("leaves someone who went to another idea there when the add ends", async () => {
  for (const ends of ["added", "refused"] as const) {
    const answer = deferred<string>();
    change = () => answer.promise;
    write("Keep bees");
    press("Add idea");
    press("Grow figs");
    await flush();
    expect(heading()).toBe("Grow figs");
    if (ends === "refused") {
      answer.reject({ kind: "refused", message: "No room." });
      await flush();
      expect([heading(), said()]).toEqual(["Grow figs", "“Keep bees” may not have been added. Its words are under New idea."]);
      press("New idea");
      expect(view.querySelector<HTMLInputElement>("[name=idea-title]")!.value).toBe("Keep bees");
    } else {
      stored = [idea("y-3", "Keep bees"), ...stored];
      answer.resolve("y-3");
      await flush();
      expect([heading(), said()]).toEqual(["Grow figs", "Added “Keep bees”. Undo"]);
    }
  }
});

it("drops a list read before a change ended", async () => {
  const old = deferred<Idea[]>();
  let reads = 0;
  app.call.mockImplementation((cmd: string) => (cmd !== "ideas_list" ? Promise.resolve(null) : reads++ ? Promise.resolve(structuredClone(stored)) : old.promise));
  ideas.leaveIdeas();
  app.render();
  press("Set aside");
  await flush();
  const before = structuredClone(stored);
  stored[0].set_aside = true;
  old.resolve(before);
  await flush();
  expect(reads).toBe(2);
  expect(view.querySelector("header button")!.textContent).toBe("Reopen");
});

it("sets an idea aside once, and a refusal leaves it as it was", async () => {
  const answer = deferred<null>();
  change = () => answer.promise;
  // The second press comes before the redraw that disables the button.
  press("Set aside").click();
  expect(press("Set aside").disabled).toBe(true);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "idea_set_aside")).toEqual([["idea_set_aside", { id: "p1", idea: "y-1" }]]);
  press("Grow figs");
  await flush();
  answer.reject({ kind: "refused", message: "Everything is stopped." });
  await flush();
  expect([heading(), said()]).toEqual(["Grow figs", expect.stringMatching(/^Couldn't change “Water less”: .*stopped\.$/)]);
  press("Water less");
  await flush();
  expect([view.querySelector("header button")!.textContent, said()]).toEqual(["Set aside", undefined]);
  change = async () => { stored[0].set_aside = true; return null; };
  press("Set aside");
  await flush();
  expect(said()).toBe("Set “Water less” aside. Its words and discussion are kept. Undo");
});

it("says the ideas can't be read, and keeps the ones it has", async () => {
  app.call.mockRejectedValue({ kind: "failed", message: "bd broke" });
  ideas.leaveIdeas();
  app.render();
  await flush();
  expect(titles()).toEqual(["Water less", "Grow figs"]);
  expect(said()).toMatch(/^Couldn't read the ideas again: /);
});
