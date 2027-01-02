// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: [] as unknown[], projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
const openLive = vi.fn();
vi.mock("./liveView", () => ({ openLive, liveCook: () => null, liveView: () => null }));
afterEach(async () => {
 app.state.status.clear(); app.state.projects = []; openLive.mockClear();
 const { chat } = await import("../chat"); chat.threads.delete("p");
 chat.beadClaims.delete("p"); chat.beadColumns.delete("p"); chat.beadNeedsYou.delete("p");
});
const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
it("renders agent references in sent and reply prose and rechecks the current project's roster on redraw", async () => {
 const { chat } = await import("../chat");
 const { chatView } = await import("./threadTestHelpers");
 app.state.projects = [project];
 app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "cx-g", role: "cook", backend: "codex", state: "idle", active: null }] });
 app.state.status.set("other", { kitchen_id: "other", agents: [{ name: "AP", role: "cook", backend: "claude", state: "idle", active: null }] });
 chat.threads.set("p", [{ type: "sent", id: "ask-agents", at: 1, text: "Ask **cx-g** and AP", to: "p", label: "AD" }, { type: "reply", id: "ask-agents", at: 2, file: "ask-agents.md", seq: null, is_final: true, text: "- cx-g replied\n- AP is elsewhere" }] as never);
 const view = chatView(project);
 const sent = view.querySelector<HTMLButtonElement>('[data-msg="ask-agents"] strong .agent-pill');
 const reply = view.querySelector<HTMLButtonElement>('[data-msg="ask-agents#0"] li .agent-pill');
 expect(sent?.textContent).toBe("cx-g"); expect(reply?.textContent).toBe("cx-g");
 expect(view.querySelectorAll(".agent-pill")).toHaveLength(2);
 reply!.click(); expect(openLive).not.toHaveBeenCalled(); expect((await import("./agentPanel")).agentPanelFor("p")).toEqual({ project: "p", cook: "cx-g" });
 app.state.status.set("p", { kitchen_id: "k", agents: [] });
 expect(chatView(project).querySelector(".agent-pill")).toBeNull();
 app.state.status.delete("p");
 expect(chatView(project).querySelector(".agent-pill")).toBeNull();
 app.state.status.set("p", { kind: "unreachable", message: "Offline" });
 expect(chatView(project).querySelector(".agent-pill")).toBeNull();
});

it("refreshes pill status colors from the same task and live state as the agents panel", async () => {
 const { chat } = await import("../chat");
 const { chatView } = await import("./threadTestHelpers");
 const { markColor } = await import("./agentColor");
 const agent = { name: "cx-g", role: "cook" as const, backend: "codex", state: "busy" as const, active: null };
 app.state.projects = [project];
 app.state.status.set("p", { kitchen_id: "k", agents: [agent] });
 chat.threads.set("p", [{ type: "sent", id: "status", at: 1, text: "cx-g", to: "p", label: "AD" }] as never);
 const color = () => {
  const pill = chatView(project).querySelector<HTMLButtonElement>(".agent-pill")!;
  const live = app.state.status.get("p").agents[0];
  expect(pill.title).toBe(markColor(project as never, live).why);
  expect(pill.title).not.toBe("");
  expect(pill.getAttribute("aria-label")).toBe(`Details for cx-g: ${pill.title}`);
  return pill.className;
 };
 expect(markColor(project as never, agent).color).toBe("green");
 expect(color()).toContain("mark-green");
 chat.beadClaims.set("p", new Map([["cx-g", "yoke-work"]]));
 chat.beadColumns.set("p", new Map([["yoke-work", "blocked"]]));
 expect(markColor(project as never, agent).color).toBe("amber");
 expect(color()).toContain("mark-amber");
 chat.beadColumns.set("p", new Map([["yoke-work", "in_progress"]]));
 chat.beadNeedsYou.set("p", new Set(["yoke-work"]));
 expect(markColor(project as never, agent).color).toBe("red");
 expect(color()).toContain("mark-red");
 chat.beadClaims.delete("p"); chat.beadColumns.delete("p"); chat.beadNeedsYou.delete("p");
 app.state.status.set("p", { kitchen_id: "k", agents: [{ ...agent, state: "idle" }] });
 expect(color()).toContain("mark-gray");
});

it("colours an agent red while its prompt waits on the person, one not taking tickets included", async () => {
  const { prompts } = await import("../agentPrompts");
  const { markColor } = await import("./agentColor");
  const stalled = { name: "app", role: "cook" as const, state: "idle" as const, active: null, blocked: { reason: "Claude stopped picking up tickets; restart the cook." } };
  const mark = (prompt: object | null, a: object = stalled) => {
    if (prompt) prompts.open.set("p", [{ id: "p1", project: "p", agent: "app", question: "Do you want to proceed?", ...prompt }]);
    else prompts.open.delete("p");
    return markColor(project as never, a as never);
  };
  try {
    expect(mark(null)).toEqual({ color: "amber", why: "not taking tickets" });
    expect(mark({ route: { at: "escalated", doing: "Buy it.", why: "Money.", recommendation: "Yes." } })).toEqual({ color: "red", why: "not taking tickets, waiting on your answer" });
    expect(mark({})).toEqual({ color: "red", why: "not taking tickets, waiting on your answer" });
    expect(mark({ route: { at: "lead" } })).toEqual({ color: "amber", why: "not taking tickets" });
    expect(mark({ optional: true })).toEqual({ color: "amber", why: "not taking tickets" });
    expect(mark({}, { ...stalled, state: "stopped" }).color).toBe("gray");
  } finally {
    prompts.open.delete("p");
  }
});

it("colours a remote row's mark by the task it borrows from the panel's board", async () => {
  const { chat } = await import("../chat");
  const { markColor } = await import("./agentColor");
  const remote = { ...project, id: "imac" };
  const agent = { name: "app", role: "cook" as const, backend: "codex", state: "busy" as const, active: null };
  chat.beadColumns.set("p", new Map([["yoke-7k2.5", "blocked"]]));
  try {
    expect(markColor(remote as never, agent).color).toBe("green");
    expect(markColor(remote as never, agent, { bead: "yoke-7k2.5", project: "p" }).color).toBe("amber");
  } finally {
    chat.beadColumns.delete("p");
  }
});

describe("an agent's @name", () => {
 const agent = (name: string) => ({ name, role: "cook", backend: "claude", state: "idle", active: null });
 const ask = (text: string) => ({ type: "sent", id: "m", at: 1, text, to: "p", label: "AD" });
 const receipt = { type: "reply", id: "m", at: 2, file: "m.1.md", seq: 1, is_final: false, text: "<!-- yoke:front-desk-receipt -->@researcher-1 is on it." };
 const answer = (text: string) => ({ type: "reply", id: "m", at: 3, file: "m.md", seq: null, is_final: true, text });
 const record = (activity: string, from: string, to: string, project = "p") => ({ type: "agent_chat", id: `${activity}-${from}-${to}`, at: 0, activity, from: { name: from, project }, to: { name: to, project }, text: "Look into it" });
 const draw = async (agents: unknown[], events: unknown[]) => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  app.state.projects = [project];
  app.state.status.set("p", { kitchen_id: "k", agents });
  chat.threads.set("p", events as never);
  return chatView(project);
 };
 const pills = (el: Element) => [...el.querySelectorAll(".agent-pill")].map((x) => x.textContent);

 it("is a pill in Yoke's own line that it has the message, and opens the agent", async () => {
  await draw([agent("researcher-1")], [ask("Why is it slow?"), receipt]);
  // The open thread, where the line is before any answer.
  const { threadMessages } = await import("./chatView");
  const line = threadMessages(project, "m")!.replies.find((n) => n.textContent?.includes("is on it")) as HTMLElement;
  expect(line.textContent).toBe("@researcher-1 is on it.");
  line.querySelector<HTMLButtonElement>("button.agent-pill")!.click();
  expect((await import("./agentPanel")).agentPanelFor("p")).toEqual({ project: "p", cook: "researcher-1" });
 });

 it("stays a pill, one that opens nothing, once the agent has left", async () => {
  const view = await draw([agent("hazel")], [record("ticket", "AD", "researcher-1"), ask("Did @researcher-1 finish?"), receipt, answer("Yes, @researcher-1 did.")]);
  expect(pills(view.querySelector('[data-msg="m"]')!)).toEqual(["@researcher-1"]);
  expect(pills(view.querySelector(".working.note:has(.agent-pill)")!)).toEqual(["@researcher-1"]);
  expect(pills(view.querySelector('[data-msg="m#0"], [data-msg="m#1"]')!)).toEqual(["@researcher-1"]);
  expect(view.querySelector("button.agent-pill")).toBeNull();
 });

 it("is the pill of an Owner's own agent that has the name of one that left", async () => {
  const joined = app.state.joined;
  app.state.joined = [{ room: "p", member: "m1", name: "Sam", outbox: [] }];
  const left = [record("ticket", "AD", "finch"), ask("Did @finch finish?")];
  const icons = (el: Element) => el.querySelectorAll('[data-msg="m"] .agent-pill .kind').length;
  try {
   expect(icons(await draw([agent("hazel")], left))).toBe(0);
   app.state.status.set("p", { kitchen_id: "k", agents: [agent("hazel")], owner_agents: [{ member: "m-dana", owner: "Dana", name: "finch", runtime: "codex" }] });
   const { chatView } = await import("./threadTestHelpers");
   const view = chatView(project);
   expect(pills(view)).toEqual(["@finch"]);
   expect(icons(view)).toBe(1);
  } finally {
   app.state.joined = joined;
  }
 });

 it("stays a pill by the name the agent was given, once it has left", async () => {
  const { agents } = await import("../agents");
  agents.aliases.p = { "cx-9": "Hazel" };
  const view = await draw([agent("wren")], [record("report", "cx-9", "AD"), ask("Did @hazel finish?"), answer("@Hazel did, as @cx-9.")]);
  delete agents.aliases.p;
  expect(pills(view)).toEqual(["@Hazel", "@Hazel", "@cx-9"]);
  expect(view.querySelector("button.agent-pill")).toBeNull();
 });

 it("takes a left agent's whole name when it has a space, and the longest name there is", async () => {
  const { agents } = await import("../agents");
  agents.aliases.p = { "cx-9": "Fern Helper", "cx-8": "Fern" };
  const left = [record("report", "cx-9", "AD"), record("report", "cx-8", "AD")];
  const receipt9 = { ...receipt, text: "<!-- yoke:front-desk-receipt -->@Fern Helper is on it." };
  // Read before the next draw, which takes the nodes it can keep from this one.
  const read = async (...drawn: Parameters<typeof draw>) => {
   const view = await draw(...drawn);
   return { all: pills(view), open: pills(view).filter((_, i) => view.querySelectorAll(".agent-pill")[i].matches("button")) };
  };
  const asked = ask("Did @Fern Helper or @Fern finish?");
  const gone = await read([agent("wren")], [...left, asked, receipt9, answer("@Fern Helper did.")]);
  // One still here whose name starts another's that left, and the other way round.
  const fern = await read([agent("cx-8")], [...left, asked]);
  const helper = await read([agent("cx-9")], [...left, asked]);
  delete agents.aliases.p;
  expect(gone).toEqual({ all: ["@Fern Helper", "@Fern", "@Fern Helper", "@Fern Helper"], open: [] });
  expect(fern).toEqual({ all: ["@Fern Helper", "@Fern"], open: ["@Fern"] });
  expect(helper).toEqual({ all: ["@Fern Helper", "@Fern"], open: ["@Fern Helper"] });
 });

 it("draws a whole name with a space as that agent's, when another's own name is its first word", async () => {
  const { agents } = await import("../agents");
  agents.aliases.p = { "cx-9": "Fern Helper" };
  const left = [record("report", "cx-9", "AD"), record("report", "Fern", "AD")];
  const asked = ask("Did @Fern Helper, **@fern helper** _or @Fern Helper_ finish? Ask @Fern, `@Fern Helper` or @Fern Helpers.");
  // Each pill's words, in the agent's own spelling, and the agent it opens, or null for one that opens nothing.
  const read = async (here: unknown[], events: unknown[]) => [...(await draw(here, events)).querySelectorAll<HTMLElement>(".agent-pill")].map((x) => [x.textContent, x.dataset.agent ?? null]);
  const answered = answer("@Fern Helper did, not @Fern.");
  const both = await read([agent("Fern"), agent("cx-9")], [asked, answered]);
  const helperLeft = await read([agent("Fern")], [...left, asked, answered]);
  const fernLeft = await read([agent("cx-9")], [...left, asked, answered]);
  delete agents.aliases.p;
  const drawn = (helper: string | null, fern: string | null) => [
   ["@Fern Helper", helper], ["@Fern Helper", helper], ["@Fern Helper", helper], ["@Fern", fern], ["@Fern", fern],
   ["@Fern Helper", helper], ["@Fern", fern],
  ];
  expect(both).toEqual(drawn("cx-9", "Fern"));
  expect(helperLeft).toEqual(drawn(null, "Fern"));
  expect(fernLeft).toEqual(drawn("cx-9", null));
 });

 it("is a pill with Chinese, Japanese or Korean written straight after it, and not inside a longer word", async () => {
  const { agents } = await import("../agents");
  agents.aliases.p = { "cx-9": "Fern Helper", "cx-8": "Hazel" };
  const said = "@Hazel帮我看看, @Hazelさん, @Fern Helper에게, not @Hazelnut, @Hazel2 or Hazel帮";
  const here = pills(await draw([agent("cx-8"), agent("cx-9")], [ask(said), answer(said)]));
  const gone = pills(await draw([agent("wren")], [record("report", "cx-9", "AD"), record("report", "cx-8", "AD"), ask(said), answer(said)]));
  delete agents.aliases.p;
  const drawn = ["@Hazel", "@Hazel", "@Fern Helper"];
  expect(here).toEqual([...drawn, ...drawn]);
  expect(gone).toEqual([...drawn, ...drawn]);
 });

 it("leaves words that only look like a name as text", async () => {
  const view = await draw([agent("hazel")], [record("ticket", "outside", "researcher-1"), ask("Ask @nobody or @outside, not researcher-1, about @types/node and me@researcher-1.com"), answer("`@researcher-1` is code; @nobody isn't here.")]);
  expect(pills(view)).toEqual([]);
 });
});

it("keeps an agent that will restart by itself red while its prompt waits on the person", async () => {
  const { markColor } = await import("./agentColor");
  const { prompts } = await import("../agentPrompts");
  const reason = "eng1's Claude is still in a turn it began before kitchen's update, so it can't take tickets yet. Kitchen restarts it on the delivery mod, with its conversation, when the turn ends.";
  const agent = { name: "eng1", role: "cook" as const, backend: "claude", state: "blocked" as const, active: null, blocked: { kind: "startup", reason } };
  expect(markColor(project as never, agent).color).toBe("amber");
  prompts.open.set("p", [{ id: "q", project: "p", agent: "eng1", question: "Do you want to proceed?", options: ["Yes", "No"] }]);
  try {
    expect(markColor(project as never, agent)).toEqual({ color: "red", why: "waiting to restart, waiting on your answer" });
  } finally {
    prompts.open.delete("p");
  }
});
