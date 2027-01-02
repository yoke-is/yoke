// @vitest-environment happy-dom
import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { Person } from "../signin";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), inboxShown: () => app.state.mode.kind === "inbox", selectedProject: () => p, state: { role: "host", projects: [p], selected: "p", view: "chat", joined: [] as { member: string }[], mode: { kind: "view" }, status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
const session = { person: null as Person | null };
vi.mock("../signin", () => ({ signedInPerson: () => session.person }));

/** The agent-to-agent chat log, opened for the test project. */
async function logPanel() {
  const log = await import("./agentChatLogPanel");
  log.openAgentChatLog("p");
  return (project: unknown) => log.agentChatLogPanel(project as never)!;
}

// The chat view's first import takes seconds on a loaded Mac. Loaded here, under its own limit,
// it can't time out a test, or leave the next one a half-loaded module.
beforeAll(async () => {
  await import("./threadTestHelpers");
}, 60_000);

beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) });
  vi.clearAllMocks();
  session.person = null;
  app.state.role = "host";
  app.state.joined = [];
  document.body.replaceChildren();
});

it("keeps routine agent lines out of the project chat and shows both directions in the agent-to-agent chat log", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const agentChatLogPanel = await logPanel();
  chat.threads.set("p", [
    { type: "sent", id: "human", at: 1, to: "p", label: "AD", text: "Coordinate this" },
    { type: "agent_chat", id: "a", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check **delivery**" },
    { type: "reply", id: "human", at: 3, file: "answer.md", seq: null, is_final: true, text: "Checking" },
    { type: "agent_chat", id: "b", at: 4, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: "Done" },
    { type: "posted", id: "post", at: 5, file: "update.md", text: "Update for you" },
  ]);
  const ids = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("[data-msg]")].map((n) => n.dataset.msg);
  const view = chatView(p as never);
  expect(ids(view)).toEqual(["human", "human#0", "post#0"]);
  expect(view.textContent).not.toContain("Agents exchanged");
  expect(view.textContent).not.toContain("Check delivery");
  const panel = agentChatLogPanel(p as never);
  expect(panel.querySelector(".side-panel-head h3")?.textContent).toBe("Agent-to-agent chat log");
  // The newest line is at the top.
  expect(ids(panel)).toEqual(["b", "a"]);
  expect([...panel.querySelectorAll('.agent-chat .chat-agent-pill')].map((p) => p.textContent)).toEqual(["AP", "AD", "AD", "AP"]);
  document.body.replaceChildren(panel);
  const firstAgent = panel.querySelector<HTMLDetailsElement>('details[data-msg="a"]')!;
  firstAgent.open = true;
  firstAgent.dispatchEvent(new Event("toggle"));
  expect(panel.querySelector('.agent-chat strong')?.textContent).toBe("delivery");
  expect(panel.querySelector('.agent-chat .cancel')).toBeNull();
  expect(chat.threads.get("p")).toHaveLength(5);
});

it("opens the log, and closes it by X and by Escape, back to the project's row", async () => {
  const log = await import("./agentChatLogPanel");
  const { closeSidePanel } = await import("./sidePanel");
  log.dropAgentChatLogs(new Set());
  const row = document.createElement("button");
  row.className = "proj";
  row.setAttribute("aria-current", "true");
  const side = document.createElement("nav");
  side.className = "side";
  side.append(row);
  document.body.replaceChildren(side);
  expect(log.agentChatLogPanel(p as never)).toBeNull();
  log.openAgentChatLog("p");
  expect(app.render).toHaveBeenCalled();
  const open = log.agentChatLogPanel(p as never)!;
  document.body.append(open);
  expect(open.getAttribute("aria-label")).toBe("Agent-to-agent chat log");
  expect(open.querySelector(".side-panel-head")?.firstElementChild?.tagName.toLowerCase()).toBe("svg");
  expect(open.querySelector(".side-panel-resize")).not.toBeNull();
  // The panel stays the same element across redraws, so focus and a drag survive a poll.
  expect(log.agentChatLogPanel(p as never)).toBe(open);
  open.querySelector<HTMLButtonElement>('button[aria-label="Close Agent-to-agent chat log"]')!.click();
  expect(log.agentChatLogPanel(p as never)).toBeNull();
  expect(document.activeElement).toBe(row);
  row.blur();
  log.openAgentChatLog("p");
  document.body.append(log.agentChatLogPanel(p as never)!);
  // The app's one Escape handler (shortcuts.ts closePanel) closes the newest side panel.
  expect(closeSidePanel()).toBe(true);
  expect(log.agentChatLogPanel(p as never)).toBeNull();
  expect(document.activeElement).toBe(row);
  // A project that is gone takes its open log with it.
  log.openAgentChatLog("p");
  log.dropAgentChatLogs(new Set());
  expect(log.agentChatLogOpen("p")).toBe(false);
});

it("separates unsigned guests from the local host", async () => {
  const { chatPreferencePerson } = await import("../agentChatPreference");
  expect(chatPreferencePerson()).toBe("local-host");
  app.state.role = "guest";
  app.state.joined = [{ member: "guest-1" }];
  expect(chatPreferencePerson()).toBe("guest:guest-1");
});

it("keeps overlapping human turns grouped with agent conversations out of the chat", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  chat.threads.set("p", [
    { type: "sent", id: "first", at: 1, to: "p", label: "AD", text: "First question" },
    { type: "sent", id: "second", at: 3, to: "p", label: "AD", text: "Second question" },
    { type: "reply", id: "first", at: 5, file: "first.md", seq: null, is_final: true, text: "First answer" },
    { type: "reply", id: "second", at: 6, file: "second.md", seq: null, is_final: true, text: "Second answer" },
    { type: "agent_chat", id: "agent", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check it" },
  ]);
  const order = () => [...chatView(p as never).querySelectorAll<HTMLElement>("[data-msg]")].map((n) => n.dataset.msg);
  expect(order()).toEqual(["first", "first#0", "second", "second#0"]);
});

it("collapses routine activity to a native one-line summary and retains expansion through redraw", async () => {
  const { chat } = await import("../chat");
  const chatView = await logPanel();
  chat.threads.set("p", [{ type: "agent_chat", id: "collapsed", at: 1, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check **delivery**\n\nFull instructions" }]);
  document.body.replaceChildren(chatView(p as never));
  const details = document.querySelector<HTMLDetailsElement>('details.agent-chat')!;
  expect(details).not.toBeNull();
  expect(details.open).toBe(false);
  expect(details.querySelector('summary')?.textContent).toContain("Check delivery Full instructions");
  expect(details.querySelector('.agent-chat-body')?.textContent).toBe("");
  details.open = true;
  details.dispatchEvent(new Event("toggle"));
  expect(details.querySelector('.agent-chat-body strong')?.textContent).toBe("delivery");
  const summary = details.querySelector('summary')!;
  summary.focus();
  const { keepingFocus } = await import("../dom");
  keepingFocus(() => document.body.replaceChildren(chatView(p as never)));
  expect(document.querySelector('details.agent-chat')).toBe(details);
  expect(details.open).toBe(true);
  expect(document.activeElement).toBe(summary);
  session.person = { user_id: "different-person", name: "Sam", email: "", org: null, org_name: null };
  document.body.replaceChildren(chatView(p as never));
  expect(document.querySelector('details.agent-chat')).not.toBe(details);
  expect(document.querySelector<HTMLDetailsElement>('details.agent-chat')!.open).toBe(false);
  session.person = null;
  document.body.replaceChildren(chatView(p as never));
  expect(document.querySelector('details.agent-chat')).toBe(details);
  expect(details.open).toBe(true);
});

it("keeps marked needs-you agent lines expanded and full-color even when routine activity is hidden", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  chat.threads.set("p", [{ type: "agent_chat", id: "urgent", at: 1, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: `_Unreviewed: its reviewer is unavailable._\n\n${NEEDS_ANSWER_MARKER}\nAP is waiting on a permission prompt on Pool House iMac` }]);
  const view = chatView(p as never);
  expect(view.querySelector('.agent-needs-you')?.textContent).toContain("AP is waiting on a permission prompt");
  expect(view.querySelector('details.agent-needs-you')).toBeNull();
  expect(view.querySelector('.agent-needs-you')?.textContent).not.toContain("yoke:needs-answer");
  expect(view.textContent).not.toMatch(/review/i);
});

it("renders lifecycle and ticket/report labels with both Mac names in the log without changing human styling", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const agentChatLogPanel = await logPanel();
  chat.threads.set("p", [
    { type: "sent", id: "person", at: 1, to: "p", label: "AD", text: "Keep me informed" },
    ...(["ticket", "report", "hired", "clocked_out"] as const).map((activity, i) => ({ type: "agent_chat" as const, id: activity, at: i + 2, from: { name: "AD", project: "p", mac: "MacBook Pro" }, to: { name: "AP", project: "remote", mac: "Pool House iMac" }, activity, text: "Short preview\n\nFull text" })),
  ]);
  const view = chatView(p as never);
  expect(view.querySelector('details.agent-chat')).toBeNull();
  const rows = [...agentChatLogPanel(p as never).querySelectorAll('details.agent-chat')];
  expect(rows).toHaveLength(4);
  expect(rows.map((r) => r.querySelector('.agent-activity-label')?.textContent)).toEqual([undefined, undefined, "Report", "Ticket"]);
  expect(rows[1].querySelector('.agent-chat-direction')?.textContent).toBe("ADaddedAP");
  expect(rows[0].querySelector('.agent-chat-direction')?.textContent).toBe("ADstoppedAP");
  expect(rows[3].querySelector('.agent-chat-mac')?.getAttribute('title')).toBe("MacBook Pro → Pool House iMac");
  expect(view.querySelector('[data-msg="person"]')?.className).toBe("msg spoken me");
});

/** The commands called, but for the request limit's read, which drawing the chat makes itself. */
const callsButReads = () => (app.call.mock.calls as unknown[][]).filter(([command]) => command !== "request_cap");

it("marks a waiting question answered without sending anything, and Undo brings it back", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const agentChatLogPanel = await logPanel();
  chat.threads.set("p", [
    { type: "posted", id: "paused", at: 1, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: `${NEEDS_ANSWER_MARKER}\n**Agents paused, waiting for you.**` },
    { type: "agent_chat", id: "ask", at: 2, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nWhich account should I bill?` },
  ]);
  const press = (el: ParentNode, sel: string) => el.querySelector<HTMLButtonElement>(sel)!.click();
  let view = chatView(p as never);
  expect([...view.querySelectorAll(".mark-answered")].map((b) => b.textContent)).toEqual(["Mark answered", "Mark answered"]);
  // Yoke's own note: marked, it stops waiting and says so where it stands.
  // Under the answer it stands for, so it shows without hovering.
  expect(view.querySelector('[data-msg="paused#0"]')!.nextElementSibling?.matches(".mark-answered-row")).toBe(true);
  press(view, ".mark-answered-row .mark-answered");
  expect(app.render).toHaveBeenCalled();
  view = chatView(p as never);
  expect(view.querySelector(".mark-answered-row")).toBeNull();
  expect(view.querySelector(".marked-answered")?.textContent).toBe("Marked answered, nothing sent · Undo");
  // The agent's line leaves the chat for the log, where it offers its Undo.
  press(view.querySelector('[data-msg="ask"]')!, ".mark-answered");
  view = chatView(p as never);
  expect(view.querySelector('[data-msg="ask"]')).toBeNull();
  expect(view.querySelector(".agent-needs-you")).toBeNull();
  const log = agentChatLogPanel(p as never);
  expect(log.querySelector('details[data-msg="ask"] .marked-answered')?.textContent).toBe("Marked answered, nothing sent · Undo");
  expect(callsButReads()).toEqual([]);
  // Kept in the window's storage, by the keys the chat draws them as.
  expect(JSON.parse(localStorage.getItem("yoke.answered")!)).toEqual({ host: { p: ["posted|paused", "agent_chat|ask"] } });
  press(log.querySelector('details[data-msg="ask"]')!, ".mark-answered-undo");
  expect(chatView(p as never).querySelector('.agent-needs-you[data-msg="ask"]')).not.toBeNull();
});

it("marks Yoke's note on a message not started yet answered, and says nothing more of it once its agent answers", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const sent = { type: "sent" as const, id: "m1", at: 1, to: "p", label: "basil", cook: "basil", text: "Ship it" };
  const note = { type: "agent_chat" as const, id: "not-picked-up-m1", at: 2, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: "m1", is_final: false, text: `${NEEDS_ANSWER_MARKER}\nNot picked up: basil is busy and hasn't started on your message “Ship it”. Check basil's live screen.` };
  const answer = { type: "reply" as const, id: "m1", at: 3, file: "m1.md", seq: 1, is_final: true, text: "Shipped." };
  const over = () => chatView(p as never).querySelector(".agent-note-over")?.textContent;
  const draw = () => {
    chat.threads.set("p", [sent, note]);
    return chatView(p as never).querySelector('.agent-needs-you[data-msg="not-picked-up-m1"]');
  };
  // Left alone, the note says how it ended.
  expect(draw()?.querySelector(".mark-answered")?.textContent).toBe("Mark answered");
  chat.threads.set("p", [sent, note, answer]);
  expect(over()).toBe("basil has answered.");
  draw()!.querySelector<HTMLButtonElement>(".mark-answered")!.click();
  expect(draw()).toBeNull();
  chat.threads.set("p", [sent, note, answer]);
  expect(over()).toBeUndefined();
  expect(callsButReads()).toEqual([]);
});

it("takes one Mark answered for Yoke's notes on a message to two agents, and says nothing more of either", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const two = ["basil", "fern"];
  const sent = two.map((to, i) => ({ type: "sent" as const, id: `m${i}`, at: 1, to: "p", label: to, cook: to, group_id: "g", text: "Ship it" }));
  const notes = two.map((to, i) => ({ type: "agent_chat" as const, id: `not-picked-up-m${i}`, at: 2 + i, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: `m${i}`, is_final: false, text: `${NEEDS_ANSWER_MARKER}\nNot picked up: ${to} is busy and hasn't started on “Ship it”. Check ${to}'s live screen.` }));
  const draw = (...more: object[]) => {
    chat.threads.set("p", [...sent, ...notes, ...more] as never);
    return chatView(p as never);
  };
  // Seen one at a time first, so the chat would say how each ended.
  chat.threads.set("p", [...sent, notes[0]] as never);
  chatView(p as never);
  draw().querySelector<HTMLButtonElement>(".agent-needs-you .mark-answered")!.click();
  expect(draw().querySelector(".agent-needs-you")).toBeNull();
  const answers = two.map((_, i) => ({ type: "reply", id: `m${i}`, at: 5 + i, file: `m${i}.md`, seq: 1, is_final: true, text: "Shipped." }));
  expect(draw(...answers).querySelector(".agent-note-over")).toBeNull();
});

it("offers Mark answered again when a reviewer's edit rewords a question the viewer marked", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const asked = { type: "posted" as const, id: "t", at: 1, file: "t.md", text: `${NEEDS_ANSWER_MARKER}\n_Shown before review._\n\nProd?` };
  chat.threads.set("p", [asked]);
  chatView(p as never).querySelector<HTMLButtonElement>(".mark-answered-row .mark-answered")!.click();
  expect(chatView(p as never).querySelector(".marked-answered")?.textContent).toBe("Marked answered, nothing sent · Undo");
  chat.threads.set("p", [asked, { type: "posted", id: "e", at: 2, file: "e.md", text: `${NEEDS_ANSWER_MARKER}\n_Reviewer edit: asks both_\n\nProd or staging?\n\nReply check for msg-t.` }]);
  const view = chatView(p as never);
  expect(view.querySelector(".marked-answered")).toBeNull();
  view.querySelector<HTMLButtonElement>(".mark-answered-row .mark-answered")!.click();
  expect(JSON.parse(localStorage.getItem("yoke.answered")!)).toEqual({ host: { p: ["posted|t", "posted|t>posted|e"] } });
  const marked = chatView(p as never);
  expect(marked.querySelector(".marked-answered")?.textContent).toBe("Marked answered, nothing sent · Undo");
  // Undo there takes off the mark on the words it stands under, not the earlier one.
  marked.querySelector<HTMLButtonElement>(".mark-answered-undo")!.click();
  expect(JSON.parse(localStorage.getItem("yoke.answered")!)).toEqual({ host: { p: ["posted|t"] } });
  expect(chatView(p as never).querySelector(".mark-answered-row .mark-answered")?.textContent).toBe("Mark answered");
  expect(callsButReads()).toEqual([]);
});

it.each([
  ["a question in the chat", 'main [data-msg="ask"]'],
  ["the agent log's copy of it", '.agent-chat-log [data-msg="ask"]'],
  ["an opened line of the log", '.agent-chat-log [data-msg="said"] .agent-chat-body'],
])("keeps focus on a task pill in %s across a redraw", async (_, place) => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const { keepingFocus } = await import("../dom");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const agentChatLogPanel = await logPanel();
  const line = (id: string, at: number, text: string) => ({ type: "agent_chat" as const, id, at, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text });
  const said = "Should srch-44 go first, or should srch-44 wait? See https://github.com/yoke-is/yoke/pull/12";
  chat.beadIds.set("p", new Set(["srch-44"]));
  onTestFinished(() => void (chat.beadIds.delete("p"), chat.beadColumns.delete("p")));
  chat.threads.set("p", [line("ask", 1, `${NEEDS_ANSWER_MARKER}\n${said}`), line("said", 2, said)]);
  const main = document.createElement("main");
  const draw = () => {
    main.replaceChildren(chatView(p as never));
    document.body.replaceChildren(main, agentChatLogPanel(p as never));
  };
  draw();
  // Opened, the row draws its own body.
  const row = document.querySelector<HTMLDetailsElement>('details[data-msg="said"]')!;
  row.open = true;
  row.dispatchEvent(new Event("toggle"));
  // A pull request's pill, first focused once its state is read, and the More menu keep focus too.
  const link = () => document.querySelector<HTMLElement>(`${place} .pr-pill`)!;
  await vi.waitFor(() => expect(link().textContent).toContain("state unavailable"));
  for (const control of [link, () => document.querySelector<HTMLElement>(`${place} .msg-menu > summary`)!]) {
    const was = control();
    was.focus();
    keepingFocus(draw);
    expect(was.isConnected).toBe(false);
    expect(document.activeElement).toBe(control());
  }
  const pills = () => [...document.querySelectorAll<HTMLElement>(`${place} [data-bead-id] .pill-open`)];
  expect(pills()).toHaveLength(2);
  for (const i of [0, 1]) {
    const was = pills()[i];
    was.focus();
    // Its task moves on, which changes what the pill says.
    chat.beadColumns.set("p", new Map([["srch-44", i ? "done" : "in_progress"]]) as never);
    keepingFocus(draw);
    expect(was.isConnected).toBe(false);
    expect(document.activeElement).toBe(pills()[i]);
  }
});

it("clears red needs-you state when the viewer answers, leaving the line collapsed in the log", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const agentChatLogPanel = await logPanel();
  const urgent = { type: "agent_chat" as const, id: "resolved", at: 50, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nReview this prompt` };
  chat.threads.set("p", [urgent]);
  expect(chatView(p as never).querySelector('.agent-needs-you')).not.toBeNull();
  chat.threads.set("p", [urgent, { type: "sent", id: "answer", at: 0, to: "p", label: "AP", cook: "AP", text: "Reviewed" }]);
  expect(chatView(p as never).querySelector('[data-msg="resolved"]')).toBeNull();
  const view = agentChatLogPanel(p as never);
  expect(view.querySelector('.agent-needs-you')).toBeNull();
  expect(view.querySelector<HTMLDetailsElement>('details[data-msg="resolved"]')!.open).toBe(false);
});

it.each([true, false])("describes lifecycle history without inventing a requester: observed=%s", async (observed) => {
  const { chat } = await import("../chat");
  const chatView = await logPanel();
  chat.threads.set("p", (["hired", "clocked_out"] as const).map((activity, i) => ({
    type: "agent_chat" as const, id: `observed-${i}`, at: i + 1,
    from: { name: "Yoke", project: "p" }, to: { name: "eng", project: "p" },
    activity, text: "Observed roster change", ...{ observed },
  })));
  document.body.replaceChildren(chatView(p as never));
  expect([...document.querySelectorAll('.agent-chat-direction')].map((n) => n.textContent)).toEqual(["engleft the roster", "engjoined the roster"]);
  expect(document.querySelector('details.agent-chat')?.hasAttribute('open')).toBe(false);
});

/** A long project's log: `n` agent lines, oldest first. */
const longLog = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ type: "agent_chat" as const, id: `L${from + i}`, at: from + i + 1, from: { name: "AD", project: "long" }, to: { name: "AP", project: "remote" }, text: `Line **${from + i}** with a [link](https://example.com)` }));

async function openLog(id: string) {
  const log = await import("./agentChatLogPanel");
  log.openAgentChatLog(id);
  return log;
}

it("draws a bounded window of a long agent log, so a redraw costs the same at 3,000 lines as at 200", async () => {
  const { chat } = await import("../chat");
  const log = await openLog("long");
  const long = { ...p, id: "long" };
  chat.threads.set("long", longLog(3000));
  const panel = log.agentChatLogPanel(long as never)!;
  const list = panel.querySelector<HTMLElement>(".agent-chat-log")!;
  const rows = [...list.querySelectorAll<HTMLElement>("details.agent-chat")];
  expect(rows).toHaveLength(log.LOG_PAGE);
  expect(rows[0].dataset.msg).toBe("L2999");
  expect(rows.at(-1)!.dataset.msg).toBe(`L${3000 - log.LOG_PAGE}`);
  // The DOM a redraw re-attaches stays small: about a dozen nodes per drawn row.
  expect(list.getElementsByTagName("*").length).toBeLessThan(log.LOG_PAGE * 15);
  expect(list.querySelector(".agent-log-earlier")?.textContent).toBe(`Show ${log.LOG_PAGE} earlier (${3000 - log.LOG_PAGE} more)`);
});

/** happy-dom lays nothing out: lines 22px high in a 220px view. */
function laidOut(list: HTMLElement) {
  Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 220 });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(22);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const at = [...list.children].indexOf(this);
    return { top: at < 0 ? 0 : at * 22 - list.scrollTop } as DOMRect;
  });
}

it("draws earlier lines under the others on request, and keeps the reader's place as new lines arrive above", async () => {
  const { chat } = await import("../chat");
  const log = await openLog("long2");
  const long = { ...p, id: "long2" };
  chat.threads.set("long2", longLog(500));
  const ids = () => [...log.agentChatLogPanel(long as never)!.querySelectorAll<HTMLElement>("details.agent-chat")].map((r) => r.dataset.msg);
  expect(ids()).toHaveLength(log.LOG_PAGE);
  const panel = log.agentChatLogPanel(long as never)!;
  const list = panel.querySelector<HTMLElement>(".agent-chat-log")!;
  document.body.replaceChildren(panel);
  laidOut(list);
  const top = () => Math.round(list.querySelector<HTMLElement>('[data-msg="L450"]')!.getBoundingClientRect().top);
  // Reading line 450, 5px of the line above it still in view.
  list.scrollTop = 49 * 22 - 5;
  list.dispatchEvent(new Event("scroll"));
  expect(top()).toBe(5);
  chat.threads.set("long2", longLog(505));
  expect(ids()[0]).toBe("L504");
  list.scrollTop = 0; // as re-inserting the list does
  await Promise.resolve();
  expect(top()).toBe(5);
  list.querySelector<HTMLButtonElement>(".agent-log-earlier")!.click();
  expect(app.render).toHaveBeenCalled();
  let drawn = ids();
  expect(drawn.at(-1)).toBe(`L${505 - 2 * log.LOG_PAGE - 5}`);
  expect(list.lastElementChild?.className).toContain("agent-log-earlier");
  await Promise.resolve();
  expect(top()).toBe(5);
  // The last press reveals only what is left, then the button goes.
  const before = list.lastElementChild!.previousElementSibling as HTMLElement;
  list.querySelector<HTMLButtonElement>(".agent-log-earlier")!.click();
  drawn = ids();
  expect(drawn).toHaveLength(505);
  expect(list.querySelector(".agent-log-earlier")).toBeNull();
  // The pressed button is gone, so the keyboard lands on the line that took its place.
  await Promise.resolve();
  expect(document.activeElement).toBe(before.nextElementSibling!.querySelector("summary"));
  // Back at the newest line the window shrinks to one page and follows new lines.
  list.scrollTop = 0;
  list.dispatchEvent(new Event("scroll"));
  expect(ids()).toHaveLength(log.LOG_PAGE);
  chat.threads.set("long2", longLog(506));
  ids();
  await Promise.resolve();
  expect(list.scrollTop).toBe(0);
  // Unless a line there is open: new ones would push its text away while it is being read.
  list.querySelector<HTMLDetailsElement>('[data-msg="L505"]')!.open = true;
  list.dispatchEvent(new Event("scroll"));
  chat.threads.set("long2", longLog(508));
  expect(ids()[0]).toBe("L507");
  await Promise.resolve();
  expect(list.scrollTop).toBe(44);
  vi.restoreAllMocks();
});

it("gives the keyboard to the line that takes Show earlier's place, also under one that waits on the viewer", async () => {
  const { chat } = await import("../chat");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const log = await openLog("long3");
  const lines = longLog(log.LOG_PAGE + 2);
  // The oldest line of the first page, which is drawn anew each time.
  lines[2] = { ...lines[2], from: { name: "AP", project: "remote" }, to: { name: "AD", project: "long3" }, text: `${NEEDS_ANSWER_MARKER}\nMay I restart it?` };
  chat.threads.set("long3", lines);
  const draw = () => document.body.replaceChildren(log.agentChatLogPanel({ ...p, id: "long3" } as never)!);
  draw();
  const earlier = document.querySelector<HTMLButtonElement>(".agent-log-earlier")!;
  expect(earlier.previousElementSibling?.className).toContain("agent-needs-you");
  earlier.click();
  draw();
  await Promise.resolve();
  expect(document.activeElement).toBe(document.querySelector('[data-msg="L1"] > summary'));
});

it("names the Macs of a real cross-Mac exchange from its projects, and none for a same-Mac one", async () => {
  const { chat } = await import("../chat");
  const agentChatLogPanel = await logPanel();
  const pool = { id: "pool", name: "Pool House", folder: "/p", kitchen: { host: "imac", name: "pool" } };
  app.state.projects = [p, pool];
  try {
    chat.threads.set("p", [
      { type: "agent_chat", id: "out", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "pool" }, text: "Check the relay" },
      { type: "agent_chat", id: "local", at: 3, from: { name: "AD", project: "p" }, to: { name: "cook", project: "p" }, activity: "ticket", text: "Build it" },
    ]);
    const panel = agentChatLogPanel(p as never);
    const macs = [...panel.querySelectorAll("details.agent-chat")].map((r) => r.querySelector(".agent-chat-mac")?.textContent ?? null);
    expect(macs).toEqual([null, "this Mac → imac"]);
  } finally {
    app.state.projects = [p];
  }
});

it("shares the right-hand column with a task: the one opened last has it, and closing the task brings the log back", async () => {
  const log = await import("./agentChatLogPanel");
  const { openChatTask, clearChatTask } = await import("./chatTaskPanel");
  log.openAgentChatLog("p");
  openChatTask("p", "yoke-7k2", null);
  expect(log.agentChatLogPanel(p as never)).toBeNull();
  clearChatTask();
  expect(log.agentChatLogPanel(p as never)).not.toBeNull();
  log.dropAgentChatLogs(new Set());
  openChatTask("p", "yoke-7k2", null);
  expect(log.agentChatLogOpen("p")).toBe(false);
  log.openAgentChatLog("p");
  expect(log.agentChatLogOpen("p")).toBe(true);
  // The same task, opened again from a pill in the log.
  openChatTask("p", "yoke-7k2", null);
  expect(log.agentChatLogOpen("p")).toBe(false);
  clearChatTask();
});

/** One ticket to an agent in this swarm, about a task and a pull request on this board. */
async function ticketLine() {
  const { chat, noteBeads } = await import("../chat");
  (await import("./agentChatLogPanel")).dropAgentChatLogs(new Set());
  const agentChatLogPanel = await logPanel();
  app.state.status.set("p", { agents: [{ name: "cook", role: "eng", state: "busy", backend: "codex" }] });
  const task = { id: "yoke-7k2", title: "Review it", description: "", status: "in_progress", issue_type: "task", priority: 2, assignee: "cook", labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };
  noteBeads("p", [task] as never);
  const line = { type: "agent_chat" as const, id: "t", at: 1, from: { name: "AD", project: "p" }, to: { name: "cook", project: "p" }, activity: "ticket" as const, text: "yoke-7k2: Review team/app#12 for yoke-7k2, then merge team/app#12" };
  chat.threads.set("p", [line]);
  const draw = () => document.body.replaceChildren(agentChatLogPanel(p as never));
  const row = () => document.querySelector<HTMLDetailsElement>('details[data-msg="t"]')!;
  draw();
  return { chat, line, draw, row, prioritize: (priority: number) => noteBeads("p", [{ ...task, priority }] as never) };
}

it("gives a ticket's line its task's pill in place of the word Ticket, and names each thing in a pill once", async () => {
  const { chat, line, draw, row } = await ticketLine();
  expect(row().querySelector(".agent-activity-label")).toBeNull();
  expect([...row().querySelectorAll(".pill-id, .pr-label")].map((n) => n.textContent)).toEqual(["task-7k2", "team/app#12"]);
  expect(row().querySelector(".agent-chat-preview")?.textContent).toMatch(/^Review team\/app#12 .* for task-7k2, then merge team\/app#12$/);
  // The second time it is the message's own words.
  chat.threads.set("p", [line, { ...line, id: "t2", at: 2, text: "Check PR #12, then merge PR #12" }]);
  draw();
  const again = document.querySelector('[data-msg="t2"] .agent-chat-preview')!;
  expect(again.querySelectorAll(".pr-pill")).toHaveLength(1);
  expect(again.textContent).toMatch(/then merge PR #12$/);
});

it("opens what a pill in a line names, and the line only from the rest of it", async () => {
  const { row } = await ticketLine();
  const click = (el: Element) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const pr = row().querySelector<HTMLButtonElement>(".pr-pill")!;
  // Closed, a line is one stop for the Tab key; opened, its pills are stops too.
  expect(pr.tabIndex).toBe(-1);
  click(pr);
  expect(app.call).toHaveBeenCalledWith("open_url", { url: "https://github.com/team/app/pull/12" });
  const { chatTask, clearChatTask } = await import("./chatTaskPanel");
  // All of a task's pill opens it, the priority beside its name too.
  for (const part of ["button", ".prio"]) {
    click(row().querySelector(`.task-id-pill ${part}`)!);
    expect(chatTask("p")).toBe("yoke-7k2");
    expect(row().open).toBe(false);
    clearChatTask();
  }
  // An agent of this swarm opens its live screen; one elsewhere has none to open.
  const [from, to] = row().querySelector(".agent-chat-direction")!.querySelectorAll(".chat-agent-pill, .agent-pill");
  expect(from.matches("button")).toBe(false);
  expect(to.matches("button.agent-pill")).toBe(true);
  click(to);
  expect(row().open).toBe(false);
  click(row().querySelector(".agent-chat-time")!);
  expect(row().open).toBe(true);
  expect(pr.tabIndex).toBe(0);
});

it("keeps a line's pills when another line arrives, and draws them again when what they show changes", async () => {
  const { chat, line, draw, row, prioritize } = await ticketLine();
  const details = row();
  const pill = () => row().querySelector(".task-id-pill");
  const first = pill();
  chat.threads.set("p", [line, { ...line, id: "t2", at: 2 }]);
  draw();
  expect(pill()).toBe(first);
  prioritize(1);
  draw();
  expect(row()).toBe(details);
  expect(pill()).not.toBe(first);
  expect(pill()?.querySelector(".prio")?.textContent).toBe("P1");
});

it("reads an open log's pull requests again after a minute, as they change without this app", async () => {
  (await import("../stopSignal")).observeStop(false);
  const { draw } = await ticketLine();
  const reads = () => app.call.mock.calls.filter(([cmd]: unknown[]) => cmd === "pull_request").length;
  await vi.waitFor(() => expect(document.querySelector(".pr-pill")?.textContent).toContain("state unavailable"));
  const before = reads();
  draw();
  expect(reads()).toBe(before);
  const realNow = Date.now.bind(Date);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_001);
  try {
    draw();
    await vi.waitFor(() => expect(reads()).toBe(before + 1));
  } finally { clock.mockRestore(); }
});

it("makes a bare pull request number in an agent's line a pill once it is confirmed, and leaves others as text", async () => {
  const { chat } = await import("../chat");
  (await import("./agentChatLogPanel")).dropAgentChatLogs(new Set());
  const agentChatLogPanel = await logPanel();
  app.call.mockImplementation((async (cmd: string, args?: { repo: string | null; number: number }) => {
    if (cmd !== "pull_request") return null;
    // The project's repository has #955; yoke-site has #957; nothing has #956.
    const repo = args!.repo?.includes("/") ? args!.repo : args!.repo === "yoke-site" ? "team/yoke-site" : "team/app";
    const has = (args!.repo === "team/app" && args!.number === 955) || (args!.repo === "team/yoke-site" && args!.number === 957);
    return { repo, url: `https://github.com/${repo}/pull/${args!.number}`, state: has ? "open" : null };
  }) as never);
  try {
    const line = { type: "agent_chat" as const, id: "bare", at: 1, from: { name: "AD", project: "p" }, to: { name: "cook", project: "p" }, text: "Second look at #955, then #956 and yoke-site #957" };
    chat.threads.set("p", [line]);
    document.body.replaceChildren(agentChatLogPanel(p as never));
    const preview = () => document.querySelector('[data-msg="bare"] .agent-chat-preview')!;
    await vi.waitFor(() => expect(preview().querySelectorAll(".pr-pill")).toHaveLength(2));
    expect([...preview().querySelectorAll<HTMLElement>(".pr-pill")].map(b => b.dataset.href)).toEqual([
      "https://github.com/team/app/pull/955", "https://github.com/team/yoke-site/pull/957",
    ]);
    expect(preview().textContent).toContain("then #956 and yoke-site");
  } finally { app.call.mockImplementation(async () => null); }
});

it("keeps a pill that arrives in a closed line out of the Tab order until the line opens, and in it when the line is open", async () => {
  const { chat } = await import("../chat");
  (await import("./agentChatLogPanel")).dropAgentChatLogs(new Set());
  const agentChatLogPanel = await logPanel();
  let answer = () => {};
  const asked = new Promise<void>((resolve) => { answer = resolve; });
  app.call.mockImplementation((async (cmd: string, args?: { number: number }) => {
    if (cmd !== "pull_request") return null;
    await asked;
    return { repo: "team/app", url: `https://github.com/team/app/pull/${args!.number}`, state: "open" };
  }) as never);
  try {
    const line = (id: string, at: number, number: number) => ({ type: "agent_chat" as const, id, at, from: { name: "AD", project: "p" }, to: { name: "cook", project: "p" }, text: `Second look at #${number}` });
    chat.threads.set("p", [line("shut", 1, 971), line("open", 2, 972)]);
    document.body.replaceChildren(agentChatLogPanel(p as never));
    const row = (id: string) => document.querySelector<HTMLDetailsElement>(`details[data-msg="${id}"]`)!;
    const pill = (id: string) => row(id).querySelector<HTMLButtonElement>(":scope > summary .pr-pill");
    const toggle = (id: string, open: boolean) => { row(id).open = open; row(id).dispatchEvent(new Event("toggle")); };
    toggle("open", true);
    expect([pill("shut"), pill("open")]).toEqual([null, null]);
    answer();
    await vi.waitFor(() => expect([pill("shut"), pill("open")]).not.toContain(null));
    expect(pill("shut")!.tabIndex).toBe(-1);
    expect(pill("open")!.tabIndex).toBe(0);
    toggle("shut", true);
    expect(pill("shut")!.tabIndex).toBe(0);
  } finally { app.call.mockImplementation(async () => null); }
});

it("puts the keyboard on a settling line that asks something new, drawn as a Needs you row", async () => {
  const { chat } = await import("../chat");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const agentChatLogPanel = await logPanel();
  const line = (id: string, at: number, text: string) => ({ type: "agent_chat" as const, id, at, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text });
  chat.threads.set("p", [
    line("asked", 1, `${NEEDS_ANSWER_MARKER}\nRebase first?`),
    line("settles", 2, `<!-- yoke:resolved msg-asked -->\n${NEEDS_ANSWER_MARKER}\nNo need. Merge it now?`),
  ]);
  const panel = agentChatLogPanel(p as never);
  document.body.replaceChildren(panel);
  const settling = panel.querySelector<HTMLElement>('[data-msg="settles"]')!;
  expect(settling.matches("div.agent-needs-you")).toBe(true);
  panel.querySelector<HTMLElement>('details[data-msg="asked"] .agent-chat-settled .msg-pill')!.click();
  expect(document.activeElement).toBe(settling);
});

it("addresses a needs-you agent line to the person and opens its Inbox card, and leaves an agent's own undelivered request in the log", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const ask = { type: "agent_chat" as const, id: "ask", at: 1, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nShall I merge it?\nRecommendation: merge it.` };
  // Saved marked before an agent's own failed request stopped waiting on the person.
  const undelivered = { type: "agent_chat" as const, id: "not-delivered-r1", at: 2, from: { name: "Yoke", project: "p" }, to: { name: "Dragon", project: "p" }, reply_to: "r1", is_final: true, text: `${NEEDS_ANSWER_MARKER}\nAgent message was not delivered. Check AP's live screen before submitting a new request. It was not resent automatically.` };
  chat.threads.set("p", [ask, undelivered]);
  const view = chatView(p as never);
  const rows = [...view.querySelectorAll(".agent-needs-you")];
  expect(rows.map((r) => r.getAttribute("data-msg"))).toEqual(["ask"]);
  expect(rows[0].querySelector(".agent-chat-direction")?.textContent).toBe("AP→you");
  const open = rows[0].querySelector<HTMLButtonElement>("button.agent-needs-card")!;
  expect(open.textContent).toBe("Open card");
  const { inboxCardOverlay, closeInboxCard } = await import("./inboxCard");
  open.click();
  await vi.waitFor(() => expect(app.setMode).toHaveBeenCalled());
  expect(app.setMode).toHaveBeenCalledWith({ kind: "inbox" });
  app.state.mode = { kind: "inbox" };
  const card = inboxCardOverlay();
  expect(card?.textContent).toContain("Shall I merge it?");
  expect(card?.textContent).toContain("merge it.");
  expect([...card!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(expect.arrayContaining(["Approve", "Discuss"]));
  closeInboxCard();
  app.state.mode = { kind: "view" };
});

it("offers the live screen on Yoke's own note only to the host of an agent in the roster, and names no sender", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const row = (says: string) => {
    chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, to: "p", label: "basil", cook: "basil", text: "Ship it" },
      { type: "agent_chat", id: "not-picked-up-m1", at: 2, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: "m1", is_final: false, text: `${NEEDS_ANSWER_MARKER}\nNot picked up: basil ${says} your message “Ship it”. Check basil's live screen.` },
    ]);
    const el = chatView(p as never).querySelector('[data-msg="not-picked-up-m1"]')!;
    return [el.querySelector("b")?.textContent, el.querySelector(".agent-needs-card")?.textContent, el.querySelector(".agent-chat-direction")];
  };
  const busy = "is busy and hasn't started on", paused = "is paused, so it isn't working on";
  try {
    app.state.status.set("p", { agents: [{ name: "basil", role: "cook", state: "busy", backend: "claude" }] });
    expect(row(busy)).toEqual(["Not started yet", "Open live screen", null]);
    expect(row(paused)).toEqual(["Needs you", "Open live screen", null]);
    // One note for two agents has no one screen.
    const both = ["m1", "m2"].flatMap((id) => [
      { type: "sent", id, at: 1, to: "p", label: "basil", cook: "basil", group_id: "g", text: "Ship it" },
      { type: "agent_chat", id: `not-picked-up-${id}`, at: 2, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: id, is_final: false, text: `${NEEDS_ANSWER_MARKER}\nNot picked up: basil ${busy} your message “Ship it”. Check basil's live screen.` },
    ]);
    chat.threads.set("p", both.sort((x, y) => x.at - y.at) as never);
    const grouped = chatView(p as never).querySelector(".agent-needs-you")!;
    expect(grouped.textContent).toContain("2 agents need checking");
    expect(grouped.querySelector(".agent-needs-card")?.textContent).toBe("Open card");
    app.state.status.set("p", { agents: [] });
    expect(row(busy)).toEqual(["Not started yet", "Open card", null]);
    // The card it opens names whom the message went to, not the app.
    expect(row(paused)).toEqual(["Needs you", "Open card", null]);
    const { inboxCardOverlay, closeInboxCard } = await import("./inboxCard");
    chatView(p as never).querySelector<HTMLButtonElement>('[data-msg="not-picked-up-m1"] .agent-needs-card')!.click();
    await vi.waitFor(() => expect(app.setMode).toHaveBeenCalledWith({ kind: "inbox" }));
    app.state.mode = { kind: "inbox" };
    expect(inboxCardOverlay()?.querySelector("h2")?.textContent).toBe("Message to basil");
    closeInboxCard();
  } finally {
    app.state.mode = { kind: "view" };
    app.state.status.delete("p");
    chat.threads.delete("p");
  }
});

it("says above the chat that the project's agents aren't running, with Kitchen's own words only under Details", async () => {
  const { chatView } = await import("./threadTestHelpers");
  const { observeStop } = await import("../stopSignal");
  observeStop(false);
  const raw = "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open";
  const said = (kind: string, message = raw) => {
    app.state.status.set("p", { kind, message });
    const note = chatView(p as never).querySelector(".restart-chat");
    note?.querySelector("details")?.remove();
    return note?.textContent ?? null;
  };
  try {
    await vi.waitFor(() => expect(said("not_running")).toContain("restart them safely from here"));
    expect(said("not_running")).toBe("This project's agents aren't running.Their Mac can't restart them safely from here yet. File a ticket for help bringing them back.File a ticketTroubleshoot in Claude Code");
    expect(said("kitchen_closed")).toBe("This project's agents aren't running.");
    expect(said("restart_failed")).toBe("Yoke couldn't start this project's agents again.Their Mac can't restart them safely from here yet. File a ticket for help bringing them back.File a ticketTroubleshoot in Claude Code");
    expect(said("restarting")).toBe("This project's agents are starting again.");
    app.state.status.set("p", { kind: "not_running", message: raw });
    const details = chatView(p as never).querySelector<HTMLDetailsElement>(".restart-chat details")!;
    expect([details.open, details.querySelector("p")!.textContent]).toEqual([false, raw]);
    app.state.status.set("p", { kitchen_id: "k", agents: [] });
    expect(chatView(p as never).querySelector(".restart-chat")).toBeNull();
  } finally {
    app.state.status.delete("p");
  }
});
