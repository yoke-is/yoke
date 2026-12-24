// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardTask, boardView, filterBoardLabel, landOn, leaveBoard, openBead, stopBoard, type ChatLinks } from "./board";
import { room, beads } from "./boardTestFixtures";
import { forgetCardDrafts } from "./cardDrafts";
import type { DiscussionLine } from "./epicDiscussionLogic";
afterEach(() => {
  stopBoard();
  forgetCardDrafts(room.id);
});

const MSG = "01MA2R7PVQZH4EQDN36ZJBBQ8H";
const epic = { ...beads[0], id: "demo-ep", title: "Epic panel", issue_type: "epic" };
const filed = { ...beads[0], id: "demo-ep.1", title: "Split the panel", parent: "demo-ep", description: `From msg-${MSG}.` };
const other = { ...beads[0], id: "demo-2", title: "Not from it", parent: "demo-ep", assignee: "otter" };
const list = [epic, filed, other];
const lines: DiscussionLine[] = [
  { key: MSG, turn: MSG, who: "Owner", at: Date.parse("2026-12-17T10:00:00Z"), text: "re: demo-ep what goes first?", reply: false },
  { key: `${MSG}#0`, turn: MSG, who: "Otter", at: Date.parse("2026-12-17T10:01:00Z"), text: "The panel. I filed a task.", reply: true },
];

function open(links: Partial<ChatLinks>, id = "demo-ep", comments: { author: string; text: string; created_at: string | null }[] = []) {
  const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? list : cmd === "bead_show" ? { bead: list.find((b) => b.id === id), comments } : []));
  const el = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, { mentions: () => [], show: () => {}, ...links });
  return { el, ready: (async () => {
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead(id);
  })() };
}

it("shows an epic's discussion with each message's replies and the tasks filed from it", async () => {
  const show = vi.fn();
  const { el, ready } = open({ discussion: () => lines, discuss: async () => null, show });
  await ready;
  const section = el.querySelector<HTMLElement>(".drawer .card-discussion")!;
  expect(section.querySelector("h3")?.textContent).toBe("Discussion (2)");
  expect([...section.querySelectorAll(".discussion-line")].map((li) => [li.classList.contains("reply"), li.querySelector(".who b")?.textContent])).toEqual([[false, "Owner"], [true, "Otter"]]);
  // The task citing the message sits under it, as a pill that opens the task; the other child doesn't.
  const pills = [...section.querySelectorAll<HTMLElement>(".discussion-tasks [data-bead], .discussion-tasks .task-id-pill")];
  expect(section.querySelector(".discussion-tasks")?.textContent).toContain("task-ep.1");
  expect(section.querySelector(".discussion-tasks")?.textContent).not.toContain("task-2");
  expect(pills.length).toBeGreaterThan(0);
  section.querySelector<HTMLElement>(`.discussion-line[data-msg="${MSG}"] [data-msg="${MSG}"]`)!.click();
  expect(show).toHaveBeenCalledWith(MSG);
  // Its messages aren't listed a second time as mentions.
  expect(el.querySelector(".drawer .mentions-none, .drawer .mentions-toggle")).toBeNull();
});

it("posts the words to the epic's discussion and clears the box once sent", async () => {
  const discuss = vi.fn(async (): Promise<string | null> => null);
  const { el, ready } = open({ discussion: () => [], discuss });
  await ready;
  expect(el.querySelector(".drawer .card-discussion")?.textContent).toContain("No messages about this epic yet.");
  const box = el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!;
  box.value = "@otter what's left?";
  box.dispatchEvent(new Event("input"));
  el.querySelector<HTMLFormElement>(".drawer .discussion-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(discuss).toHaveBeenCalledWith("demo-ep", "@otter what's left?", true, null));
  await vi.waitFor(() => expect(el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!.value).toBe(""));
});

it("keeps the words and says why when the send fails, and gives a Viewer no box", async () => {
  const { el, ready } = open({ discussion: () => [], discuss: async () => "Say something after @otter." });
  await ready;
  const box = el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!;
  box.value = "keep me";
  box.dispatchEvent(new Event("input"));
  el.querySelector<HTMLFormElement>(".drawer .discussion-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(el.querySelector(".drawer .discussion-box button")?.textContent).toBe("Send"));
  expect(el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!.value).toBe("keep me");
  expect(el.querySelector(".drawer .discussion-error")?.textContent).toBe("Say something after @otter.");
  stopBoard();
  const viewer = open({ discussion: () => lines, discuss: async () => null, mayDiscuss: () => false });
  await viewer.ready;
  expect(viewer.el.querySelector(".drawer .card-discussion h3")?.textContent).toBe("Discussion (2)");
  expect(viewer.el.querySelector(".drawer .discussion-box")).toBeNull();
});

it("gives a task the same discussion, its comments placed by time, and keeps log notes in the audit log", async () => {
  const comments = [
    { author: "Owner", text: "Ship it after the review.", created_at: "2026-12-17T10:00:30Z" },
    { author: "otter", text: "Log: tests green", created_at: "2026-12-17T10:00:40Z" },
  ];
  const discuss = vi.fn(async (): Promise<string | null> => null);
  const { el, ready } = open({ discussion: () => lines, discuss }, "demo-2", comments);
  await ready;
  await vi.waitFor(() => expect(el.querySelector(".drawer .card-discussion h3")?.textContent).toBe("Discussion (3)"));
  const section = el.querySelector<HTMLElement>(".drawer .card-discussion")!;
  // The comment came after the message but its reply stays under the message.
  expect([...section.querySelectorAll(".discussion-line")].map((li) => [li.classList.contains("card-comment"), li.querySelector(".who b")?.textContent, !!li.querySelector(".msg-pill")]))
    .toEqual([[false, "Owner", true], [false, "Otter", true], [true, "Owner", false]]);
  expect(section.textContent).not.toContain("tests green");
  expect(el.querySelector('.drawer [data-task-section="comments"], .drawer .mentions-none, .drawer .mentions-toggle')).toBeNull();
  expect(el.querySelector(".drawer .task-audit")?.textContent).toContain("tests green");
  expect(section.querySelector("textarea")?.getAttribute("aria-label")).toBe("Message about this task");
  const box = section.querySelector<HTMLTextAreaElement>("textarea")!;
  box.value = "is this done?";
  box.dispatchEvent(new Event("input"));
  section.querySelector<HTMLFormElement>(".discussion-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(discuss).toHaveBeenCalledWith("demo-2", "is this done?", false, "otter"));
});

it("draws a new message about the epic when the chat brings one", async () => {
  const shown = [lines[0]];
  const { el, ready } = open({ discussion: () => [...shown], discuss: async () => null });
  await ready;
  expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(1);
  shown.push(lines[1]);
  boardView({ ...room, folder: "/work" }, vi.fn() as never, false);
  expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(2);
  expect(el.querySelector(".drawer .card-discussion h3")?.textContent).toBe("Discussion (2)");
});

it("keeps the writer's place in the box when a reply redraws the panel", async () => {
  const shown = [lines[0]];
  const { el, ready } = open({ discussion: () => [...shown], discuss: async () => null });
  await ready;
  document.body.append(el);
  const box = el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!;
  box.value = "half a thought";
  box.dispatchEvent(new Event("input"));
  box.focus();
  box.setSelectionRange(4, 6);
  shown.push(lines[1]);
  boardView({ ...room, folder: "/work" }, vi.fn() as never, false);
  const after = el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!;
  expect(after).not.toBe(box);
  expect(document.activeElement).toBe(after);
  expect([after.value, after.selectionStart, after.selectionEnd]).toEqual(["half a thought", 4, 6]);
  el.remove();
});

it("keeps the keyboard on a message's pill when the panel redraws", async () => {
  const shown = [lines[0]];
  const { el, ready } = open({ discussion: () => [...shown], discuss: async () => null });
  await ready;
  document.body.append(el);
  el.querySelector<HTMLElement>(`.drawer .discussion-list .msg-pill[data-msg="${MSG}"]`)!.focus();
  shown.push(lines[1]);
  boardView({ ...room, folder: "/work" }, vi.fn() as never, false);
  expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(2);
  expect((document.activeElement as HTMLElement).dataset.msg).toBe(MSG);
  expect(el.contains(document.activeElement)).toBe(true);
  el.remove();
});

it("says a post didn't go when sending throws, and drops the reason once the words change", async () => {
  const { el, ready } = open({ discussion: () => [], discuss: async () => { throw new Error("bridge down"); } });
  await ready;
  const box = el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!;
  box.value = "try me";
  box.dispatchEvent(new Event("input"));
  el.querySelector<HTMLFormElement>(".drawer .discussion-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(el.querySelector(".drawer .discussion-error")?.textContent).toBe("Not sent."));
  const send = el.querySelector<HTMLButtonElement>(".drawer .discussion-box button")!;
  expect([send.textContent, send.disabled]).toEqual(["Send", false]);
  const again = el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!;
  again.value = "try me again";
  again.dispatchEvent(new Event("input"));
  expect(el.querySelector(".drawer .discussion-error")).toBeNull();
});

it("draws an agent's line about the epic with a pill that opens the agent-to-agent chat log", async () => {
  const show = vi.fn();
  const key = "agent_chat|01MA2R7PVQZH4EQDN36ZJBBQ9J";
  const agentLine: DiscussionLine = { key, turn: "01MA2R7PVQZH4EQDN36ZJBBQ9J", who: "otter", at: Date.parse("2026-12-17T10:02:00Z"), text: "@ash demo-ep needs a test plan", reply: false, agent: true };
  const { el, ready } = open({ discussion: () => [...lines, agentLine], discuss: async () => null, show });
  await ready;
  const section = el.querySelector<HTMLElement>(".drawer .card-discussion")!;
  expect(section.querySelector("h3")?.textContent).toBe("Discussion (3)");
  const pill = section.querySelector<HTMLElement>(`.discussion-line[data-msg="${CSS.escape(key)}"] .msg-pill`)!;
  expect(pill.title).toBe("Show in the agent-to-agent chat log");
  pill.click();
  expect(show).toHaveBeenCalledWith(key);
});

it("draws a line's Markdown, not its markers, with the board's ids as pills", async () => {
  const line: DiscussionLine = { key: MSG, turn: MSG, who: "Owner", at: Date.parse("2026-12-17T10:00:00Z"), text: "**Filed:** demo-2, run `npm test`; demo-404 isn't one.", reply: false };
  const { el, ready } = open({ discussion: () => [line], discuss: async () => null }, "demo-2");
  await ready;
  const text = el.querySelector(".drawer .discussion-line .text")!;
  expect(text.querySelector("strong")?.textContent).toBe("Filed:");
  expect(text.querySelector("code")?.textContent).toBe("npm test");
  expect([...text.querySelectorAll(".pill-id")].map((p) => p.textContent)).toEqual(["task-2"]);
  expect(text.textContent).not.toContain("**");
});

it("keeps a card's unsent post while it stays open, when it closes and on this Mac, until it is sent", async () => {
  const { el, ready } = open({ discussion: () => [], discuss: async () => null }, "demo-2");
  await ready;
  const box = () => el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!;
  box().value = "unsent";
  box().dispatchEvent(new Event("input"));
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(box().value).toBe("unsent"));
  el.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(el.querySelector(".drawer")).toBeNull());
  await openBead("demo-2");
  await vi.waitFor(() => expect(box()).not.toBeNull());
  expect(box().value).toBe("unsent");
  expect(localStorage.getItem(`yoke.card-drafts.${room.id}`)).toBe('{"demo-2":"unsent"}');
  el.querySelector<HTMLFormElement>(".drawer .discussion-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(box().value).toBe(""));
  expect(localStorage.getItem(`yoke.card-drafts.${room.id}`)).toBeNull();
});

it("marks a message on its way as Sending…, then gives it its pill once it has gone", async () => {
  const waiting: DiscussionLine = { ...lines[0], sending: true };
  let shown = [waiting];
  const { el, ready } = open({ discussion: () => shown, discuss: async () => null });
  await ready;
  const line = () => el.querySelector<HTMLElement>(".drawer .discussion-line")!;
  expect(line().querySelector('[role="status"]')?.textContent).toBe("Sending…");
  expect(line().querySelector(".msg-pill")).toBeNull();
  shown = [lines[0]];
  boardView({ ...room, folder: "/work" }, vi.fn() as never, false);
  expect(line().textContent).not.toContain("Sending…");
  expect(line().querySelector(".msg-pill")).not.toBeNull();
});

it("comes back with the card and unsent post it had when the person left, without taking the focus", async () => {
  const { ready } = open({ discussion: () => [], discuss: async () => null }, "demo-2");
  await ready;
  leaveBoard();
  const call = async (cmd: string) => (cmd === "beads_list" ? list : cmd === "bead_show" ? { bead: other, comments: [] } : []);
  const back = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, { mentions: () => [], show: () => {}, discussion: () => [], discuss: async () => null });
  document.body.append(back);
  await vi.waitFor(() => expect(back.querySelector(".drawer .discussion-box")).not.toBeNull());
  expect(document.activeElement).toBe(document.body);
  back.remove();
});

it("opens the card it was sent to, not the one left open", async () => {
  const { ready } = open({ discussion: () => [] }, "demo-2");
  await ready;
  leaveBoard();
  landOn("demo-ep.1", false);
  const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? list : cmd === "bead_show" ? { bead: filed, comments: [] } : []));
  boardView({ ...room, folder: "/work" }, call as never);
  await vi.waitFor(() => expect(boardTask(room.id)).toBe("demo-ep.1"));
  expect(call.mock.calls).not.toContainEqual(["bead_show", { id: room.id, bead: "demo-2" }]);
});

it("still comes back to its card and label after a task was opened over the chat", async () => {
  const { el, ready } = open({ discussion: () => [] }, "demo-2");
  await ready;
  filterBoardLabel("bug");
  await openBead("demo-2");
  expect(el.querySelector(".board-filter")?.textContent).toContain("bug");
  leaveBoard();
  const call = async (cmd: string) => (cmd === "beads_list" ? list : cmd === "bead_show" ? { bead: filed, comments: [] } : []);
  const project = { ...room, folder: "/work" };
  boardView(project, call as never, false, undefined, undefined, undefined, undefined, undefined, { close: () => {}, showLabel: () => {} });
  await openBead("demo-ep.1");
  leaveBoard();
  const back = boardView(project, call as never);
  await vi.waitFor(() => expect(boardTask(room.id)).toBe("demo-2"));
  expect(back.querySelector(".board-filter")?.textContent).toContain("bug");
});

it.each([[null, "", undefined], ["The chat is stopped.", "Going now", "The chat is stopped."]])("a post on its way when the person left can't be sent twice, and ends on the Board they came back to (%s)", async (answer, left, why) => {
  let finish!: (failure: string | null) => void;
  const discuss = vi.fn(() => new Promise<string | null>((done) => (finish = done)));
  const { el, ready } = open({ discussion: () => [], discuss }, "demo-2");
  await ready;
  const boxIn = (on: HTMLElement) => on.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!;
  const send = (on: HTMLElement) => on.querySelector<HTMLFormElement>(".drawer .discussion-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
  boxIn(el).value = "Going now";
  boxIn(el).dispatchEvent(new Event("input"));
  send(el);
  leaveBoard();
  const call = async (cmd: string) => (cmd === "beads_list" ? list : cmd === "bead_show" ? { bead: other, comments: [] } : []);
  const back = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, { mentions: () => [], show: () => {}, discussion: () => [], discuss });
  await vi.waitFor(() => expect(boxIn(back)).not.toBeNull());
  expect(back.querySelector<HTMLButtonElement>(".drawer .discussion-box .post")!.disabled).toBe(true);
  send(back);
  expect(discuss).toHaveBeenCalledTimes(1);
  finish(answer);
  await vi.waitFor(() => expect(back.querySelector<HTMLButtonElement>(".drawer .discussion-box .post")!.disabled).toBe(false));
  expect(boxIn(back).value).toBe(left);
  expect(back.querySelector(".discussion-error")?.textContent).toBe(why);
});

it("empties the box once a post sent from the keyboard has gone", async () => {
  const { el, ready } = open({ discussion: () => [], discuss: async () => null }, "demo-2");
  document.body.append(el);
  await ready;
  const box = () => el.querySelector<HTMLTextAreaElement>(".drawer .discussion-box textarea")!;
  box().focus();
  box().value = "Going now";
  box().dispatchEvent(new Event("input"));
  box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true }));
  await vi.waitFor(() => expect(localStorage.getItem(`yoke.card-drafts.${room.id}`)).toBeNull());
  await vi.waitFor(() => expect(el.querySelector<HTMLButtonElement>(".drawer .discussion-box .post")!.disabled).toBe(false));
  expect(box().value).toBe("");
  el.remove();
});
