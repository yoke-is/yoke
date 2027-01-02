// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardTask, boardView, filterBoardLabel, landOn, leaveBoard, openBead, stopBoard, type ChatLinks } from "./board";
import { room, beads, cardBox, cardSend, typeInCard } from "./boardTestFixtures";
import * as composers from "./cardComposer";
import { cardDraft, forgetCardDrafts } from "./cardDrafts";
import type { DiscussionLine } from "./epicDiscussionLogic";
import { keepingScroll } from "./scroll";
const savedDrafts = () => localStorage.getItem(`yoke.card-drafts.${room.id}`);
afterEach(() => {
  vi.restoreAllMocks();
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
  const call = vi.fn(async (cmd: string, args?: { bead: string }) => (cmd === "beads_list" ? list : cmd === "bead_show" ? { bead: list.find((b) => b.id === args!.bead), comments: args!.bead === id ? comments : [] } : []));
  const el = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, { mentions: () => [], show: () => {}, ...links });
  return { el, call, ready: (async () => {
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead(id);
  })() };
}

it("shows an epic's discussion with each message's replies and the tasks filed from it", async () => {
  const show = vi.fn();
  const { el, ready } = open({ discussion: () => lines, discuss: async () => null, show });
  await ready;
  const section = el.querySelector<HTMLElement>(".drawer .card-discussion")!;
  expect(section.querySelectorAll(".discussion-line")).toHaveLength(2);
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
  typeInCard(el, "@otter what's left?");
  cardSend(el).click();
  await vi.waitFor(() => expect(discuss).toHaveBeenCalledWith("demo-ep", "@otter what's left?", true, null));
  await vi.waitFor(() => expect(cardBox(el)!.value).toBe(""));
});

it("keeps the words and says why when the send fails, and gives a Viewer no box", async () => {
  const { el, ready } = open({ discussion: () => [], discuss: async () => "Say something after @otter." });
  await ready;
  typeInCard(el, "keep me");
  cardSend(el).click();
  await vi.waitFor(() => expect(el.querySelector(".drawer .vc-banner")?.textContent).toContain("Say something after @otter."));
  expect(cardBox(el)!.value).toBe("keep me");
  stopBoard();
  const viewer = open({ discussion: () => lines, discuss: async () => null, mayDiscuss: () => false });
  await viewer.ready;
  expect(viewer.el.querySelectorAll(".drawer .discussion-line")).toHaveLength(2);
  expect(cardBox(viewer.el)).toBeNull();
});

it("gives a task the same discussion, its comments placed by time, and keeps log notes in the audit log", async () => {
  const comments = [
    { author: "Owner", text: "Ship it after the review.", created_at: "2026-12-17T10:00:30Z" },
    { author: "otter", text: "Log: tests green", created_at: "2026-12-17T10:00:40Z" },
  ];
  const discuss = vi.fn(async (): Promise<string | null> => null);
  const { el, ready } = open({ discussion: () => lines, discuss }, "demo-2", comments);
  await ready;
  await vi.waitFor(() => expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(3));
  const section = el.querySelector<HTMLElement>(".drawer .card-discussion")!;
  // The comment came after the message but its reply stays under the message.
  expect([...section.querySelectorAll(".discussion-line")].map((li) => [li.classList.contains("card-comment"), li.querySelector(".who b")?.textContent, !!li.querySelector(".msg-pill")]))
    .toEqual([[false, "Owner", true], [false, "Otter", true], [true, "Owner", false]]);
  expect(section.textContent).not.toContain("tests green");
  expect(el.querySelector('.drawer [data-task-section="comments"], .drawer .mentions-none, .drawer .mentions-toggle')).toBeNull();
  expect(el.querySelector(".drawer .task-audit")?.textContent).toContain("tests green");
  expect(cardBox(el)!.getAttribute("aria-label")).toBe("Message about this task");
  typeInCard(el, "is this done?");
  cardSend(el).click();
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
  expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(2);
});

it("never takes the box or the chat's scroller off the page while the card is redrawn", async () => {
  const shown = [lines[0]];
  const { el, ready } = open({ discussion: () => [...shown], discuss: async () => null });
  await ready;
  document.body.append(el);
  const box = cardBox(el)!;
  const list = el.querySelector(".drawer .task-scroll")!;
  typeInCard(el, "half a thought");
  box.focus();
  // Leaving the page, even to come straight back, ends a word being composed and a scroll under way.
  const left: Node[] = [];
  const watch = new MutationObserver((all) => all.forEach((m) => left.push(...m.removedNodes)));
  watch.observe(el, { childList: true, subtree: true });
  shown.push(lines[1]);
  boardView({ ...room, folder: "/work" }, vi.fn() as never, false);
  expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(2);
  left.push(...watch.takeRecords().flatMap((m) => [...m.removedNodes]));
  expect(left.length).toBeGreaterThan(0);
  expect(left.some((n) => n.contains(box) || n.contains(list))).toBe(false);
  expect(cardBox(el)).toBe(box);
  expect(document.activeElement).toBe(box);
  expect(box.value).toBe("half a thought");
  el.remove();
});

/** A panel 300 px high in a page that lays nothing out: its details are 400 px, each message 100. */
async function measured(links: Partial<ChatLinks>, id?: string) {
  const { el, ready } = open({ discuss: async () => null, ...links }, id);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches(".task-scroll") ? 300 : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches(".task-scroll") ? 400 + 100 * this.querySelectorAll(".discussion-line").length : 0; });
  await ready;
  document.body.append(el);
  const redraw = () => boardView({ ...room, folder: "/work" }, vi.fn() as never, false);
  redraw();
  const scroller = el.querySelector<HTMLElement>(".drawer .task-scroll")!;
  const press = (name: string) => [...el.querySelectorAll<HTMLButtonElement>(".drawer .task-places button")].find((b) => b.textContent === name)!.click();
  return { el, scroller, press, redraw };
}

it("opens a card at its newest message, and Details and Chat go between its two parts", async () => {
  const shown = [...lines];
  const { el, scroller, press, redraw } = await measured({ discussion: () => [...shown] });
  expect(scroller.scrollTop).toBe(600);
  expect(el.querySelector<HTMLElement>(".drawer .task-places")!.hidden).toBe(false);
  press("Details");
  expect(scroller.scrollTop).toBe(0);
  shown.push({ ...lines[1], key: "later" });
  redraw();
  expect(scroller.scrollTop).toBe(0);
  press("Chat");
  expect(scroller.scrollTop).toBe(700);
  shown.push({ ...lines[1], key: "later still" });
  redraw();
  expect(scroller.scrollTop).toBe(800);
  el.remove();
});

it("stays at what a press in the details opened, and otherwise keeps to the newest message", async () => {
  const shown = [...lines];
  const { el, scroller, redraw } = await measured({ discussion: () => [...shown] });
  const meta = scroller.querySelector<HTMLElement>(".task-meta")!;
  let tall = 400;
  vi.spyOn(meta, "offsetHeight", "get").mockImplementation(() => tall);
  const frames = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done))));
  // Focus, and a press that opens nothing, leave the card following.
  meta.dispatchEvent(new Event("focusin"));
  meta.click();
  shown.push({ ...lines[1], key: "later" });
  redraw();
  expect(scroller.scrollTop).toBe(700);
  await frames();
  // So do details that grow by themselves.
  tall = 450;
  shown.push({ ...lines[1], key: "later still" });
  redraw();
  expect(scroller.scrollTop).toBe(800);
  meta.click();
  tall = 600;
  shown.push({ ...lines[1], key: "last" });
  redraw();
  expect(scroller.scrollTop).toBe(800);
  el.remove();
});

it("stays with a details control focused from out of view, though the page hasn't told of the scroll", async () => {
  const shown = [...lines];
  const { el, scroller, press, redraw } = await measured({ discussion: () => [...shown] });
  const toggle = () => scroller.querySelector<HTMLElement>(".task-meta .arci-toggle")!;
  let above = false;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) { return new DOMRect(0, this.matches(".arci-toggle") && above ? -200 : 0, 10, 10); });
  const arrives = () => { shown.push({ ...lines[1], key: `new ${shown.length}` }); redraw(); return scroller.scrollTop; };
  toggle().focus();
  expect(arrives()).toBe(700);
  // The person goes back down with it still focused: the redraw that gives focus back isn't theirs.
  above = true;
  expect(arrives()).toBe(800);
  expect(document.activeElement).toBe(toggle());
  toggle().blur();
  toggle().focus();
  expect(arrives()).toBe(800);
  press("Chat");
  expect(scroller.scrollTop).toBe(900);
  // Chromium scrolls first, then tells of the focus. A list still at its end, as when the message box shrank, follows.
  above = false;
  const focusAt = (top: number) => { scroller.dispatchEvent(new Event("scroll")); toggle().blur(); scroller.scrollTop = top; toggle().focus(); return arrives(); };
  expect(focusAt(890)).toBe(1000);
  // The window's own redraw puts the list at its top for a moment, and gives focus back then.
  scroller.dispatchEvent(new Event("scroll"));
  keepingScroll(document.body, () => { scroller.scrollTop = 0; toggle().blur(); toggle().focus(); });
  expect(arrives()).toBe(1100);
  // New messages can be drawn and not yet followed.
  scroller.dispatchEvent(new Event("scroll"));
  for (let i = 0; i < 4; i++) scroller.querySelector(".task-chat")!.append(Object.assign(document.createElement("p"), { className: "discussion-line" }));
  toggle().blur();
  toggle().focus();
  expect(arrives()).toBe(1200);
  expect(focusAt(300)).toBe(300);
  el.remove();
});

it("follows new messages after a taller window moves the focused status row into the details", async () => {
  let place = () => {}, width = 619;
  vi.stubGlobal("ResizeObserver", class { constructor(private told: () => void) {} observe(el: Element) { if (el.matches(".drawer")) place = this.told; } disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  const shown = [...lines];
  const { el, scroller, redraw } = await measured({ discussion: () => [...shown] }, "demo-ep.1");
  const pill = el.querySelector<HTMLElement>(".drawer .task-top .task-from .pill-open")!;
  pill.focus();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) { return new DOMRect(0, this === pill ? -200 : 0, 10, 10); });
  width = 620;
  place();
  expect([pill.closest(".task-side") !== null, document.activeElement === pill]).toEqual([true, true]);
  shown.push({ ...lines[1], key: "later" });
  redraw();
  expect(scroller.scrollTop).toBe(700);
  el.remove();
  vi.unstubAllGlobals();
});

it("opens a card pressed in another's details at its newest message, however tall its details are", async () => {
  const { el, scroller } = await measured({ discussion: () => lines });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => el.querySelector<HTMLElement>(".drawer")?.dataset.card === "demo-2" ? 900 : 400);
  const pill = [...scroller.querySelectorAll<HTMLElement>(".task-meta .pill-open")].find((b) => b.closest(".task-id-pill, [data-bead]")?.textContent?.includes("task-2"))!;
  pill.click();
  await vi.waitFor(() => expect(el.querySelector<HTMLElement>(".drawer")!.dataset.card).toBe("demo-2"));
  expect(el.querySelector(".drawer .task-scroll")!.scrollTop).toBe(600);
  el.remove();
});

it("shows what was just sent, wherever the card was scrolled", async () => {
  const shown = [...lines];
  const discuss = vi.fn(async () => { shown.push({ ...lines[0], key: "sent", mine: true }); return null; });
  const { el, scroller, press, redraw } = await measured({ discussion: () => [...shown], discuss });
  press("Details");
  expect(scroller.scrollTop).toBe(0);
  typeInCard(el, "and this?");
  cardSend(el).click();
  await vi.waitFor(() => expect(discuss).toHaveBeenCalled());
  redraw();
  expect(scroller.scrollTop).toBe(700);
  el.remove();
});

it("opens a card that needs the person at what it asks, also when it was left scrolled down", async () => {
  const asks = { ...other, id: "demo-3", status: "open" as const, labels: [] as string[] };
  list.push(asks as never);
  try {
    const { el, scroller } = await measured({ discussion: () => lines }, "demo-3");
    expect(scroller.scrollTop).toBe(600);
    el.querySelector<HTMLElement>(".drawer button.close")!.click();
    await vi.waitFor(() => expect(el.querySelector(".drawer .task-scroll")).toBeNull());
    asks.labels = ["needs-you"];
    await openBead("demo-3");
    expect(el.querySelector(".drawer .task-meta > .unblock")).not.toBeNull();
    // Long enough for a remembered place to have been put back.
    await new Promise((done) => setTimeout(done, 100));
    expect(el.querySelector(".drawer .task-scroll")!.scrollTop).toBe(0);
    el.remove();
  } finally {
    list.pop();
  }
});

it("opens a card with no messages at its details, then goes to the first one", async () => {
  const shown: DiscussionLine[] = [];
  const { el, scroller, redraw } = await measured({ discussion: () => [...shown] });
  expect(scroller.scrollTop).toBe(0);
  shown.push(lines[0]);
  redraw();
  expect(scroller.scrollTop).toBe(500);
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

it("says a post didn't go when sending throws, and keeps its words", async () => {
  const { el, ready } = open({ discussion: () => [], discuss: async () => { throw new Error("bridge down"); } });
  await ready;
  typeInCard(el, "try me");
  cardSend(el).click();
  await vi.waitFor(() => expect(el.querySelector(".drawer .vc-banner")?.textContent).toContain("Not sent."));
  expect([cardBox(el)!.value, cardSend(el).disabled]).toEqual(["try me", false]);
});

it("draws an agent's line about the epic with a pill that opens the agent-to-agent chat log", async () => {
  const show = vi.fn();
  const key = "agent_chat|01MA2R7PVQZH4EQDN36ZJBBQ9J";
  const agentLine: DiscussionLine = { key, turn: "01MA2R7PVQZH4EQDN36ZJBBQ9J", who: "otter", at: Date.parse("2026-12-17T10:02:00Z"), text: "@ash demo-ep needs a test plan", reply: false, agent: true };
  const { el, ready } = open({ discussion: () => [...lines, agentLine], discuss: async () => null, show });
  await ready;
  const section = el.querySelector<HTMLElement>(".drawer .card-discussion")!;
  expect(section.querySelectorAll(".discussion-line")).toHaveLength(3);
  const pill = section.querySelector<HTMLElement>(`.discussion-line[data-msg="${CSS.escape(key)}"] .msg-pill`)!;
  expect(pill.title).toBe("Show in the agent-to-agent chat log");
  pill.click();
  expect(show).toHaveBeenCalledWith(key);
});

it("draws a line's Markdown, not its markers, with the board's ids as pills", async () => {
  const line: DiscussionLine = { key: MSG, turn: MSG, who: "Owner", at: Date.parse("2026-12-17T10:00:00Z"), text: "## Testing\n**Filed:** demo-2, run `npm test`; demo-404 isn't one.", reply: false };
  const { el, ready } = open({ discussion: () => [line], discuss: async () => null }, "demo-2");
  await ready;
  const text = el.querySelector(".drawer .discussion-line .text")!;
  expect(text.querySelector("h4")?.textContent).toBe("Testing");
  expect(text.querySelector("strong")?.textContent).toBe("Filed:");
  expect(text.querySelector("code")?.textContent).toBe("npm test");
  expect([...text.querySelectorAll(".pill-id")].map((p) => p.textContent)).toEqual(["task-2"]);
  expect(text.textContent).not.toContain("**");
});

it("draws a task alone in backticks as its pill in the Discussion and in comments, and keeps commands as code", async () => {
  const text = "## After `demo-2`\nDid `demo-2` and `task-2`. Run `bd show demo-2`, not `demo-404`.";
  const line: DiscussionLine = { key: MSG, turn: MSG, who: "Owner", at: Date.parse("2026-12-17T10:00:00Z"), text, reply: false };
  const { el, ready } = open({ discussion: () => [line], discuss: async () => null }, "demo-2");
  await ready;
  const said = el.querySelector(".drawer .discussion-line .text")!;
  expect(said.querySelector("h4.md-heading .pill-id")?.textContent).toBe("task-2");
  expect([...said.querySelectorAll(".pill-id")].map((p) => p.textContent)).toEqual(["task-2", "task-2", "task-2"]);
  expect([...said.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["bd show demo-2", "demo-404"]);
});

it.each(["demo-ep", "demo-ep.1"])("draws tasks an agent's reply has just filed as pills once the list has them, in %s", async (card) => {
  const text = "Filed two:\n\n- task-ep.24: sections start open\n- **task-ep.25**, then task-ep.24.";
  const line: DiscussionLine = { key: `${MSG}#0`, turn: MSG, who: "Otter", at: Date.parse("2026-12-17T10:00:00Z"), text, reply: true };
  const started = list.length;
  const { el, ready } = open({ discussion: () => [line], discuss: async () => null }, card);
  await ready;
  const said = () => el.querySelector(".drawer .discussion-line.reply .text")!;
  const pills = () => [...said().querySelectorAll(".task-id-pill")].map((p) => [p.querySelector(".pill-id")?.textContent, p.querySelector(".pill-size")?.textContent, p.textContent?.includes("P1")]);
  expect(pills()).toEqual([]);
  try {
    list.push(...[24, 25].map((n) => ({ ...beads[0], id: `demo-ep.${n}`, title: `Child ${n}`, parent: "demo-ep", priority: 1, labels: ["size:S"] })) as never[]);
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(pills()).toEqual([["task-ep.24", "S", true], ["task-ep.25", "S", true], ["task-ep.24", "S", true]]));
  } finally {
    list.length = started;
  }
});

it("draws the pull requests an agent's reply names as chat does", async () => {
  const text = "yoke-site #268 is up, and #999 isn't one.\n\n- PR **#41** and #42\n\n| PR | State |\n| --- | --- |\n| PR #43 | open |";
  const at = Date.parse("2026-12-17T10:00:00Z");
  const prs = (root: Element) => [...root.querySelectorAll(".pr-pill .pr-label")].map((p) => p.textContent);
  const reply: DiscussionLine = { key: `${MSG}#0`, turn: MSG, who: "Otter", at, text, reply: true };
  const own: DiscussionLine = { key: MSG, turn: MSG, who: "Owner", at, text: "Is it #268?\n\nPR **#41** and #42\n\n## PR **#44** and #45", reply: false };
  const { el, call, ready } = open({ discussion: () => [own, reply], discuss: async () => null });
  call.mockImplementation((async (cmd: string, args: { repo?: string | null; number?: number }) => {
    if (cmd === "beads_list") return list;
    if (cmd === "bead_show") return { bead: epic, comments: [] };
    if (cmd !== "pull_request") return [];
    if (args.number === 999) throw { kind: "failed", message: "no such pull request" };
    const repo = args.repo?.endsWith("yoke-site") ? "yoke-is/yoke-site" : "yoke-is/yoke";
    return { url: `https://github.com/${repo}/pull/${args.number}`, repo, state: "open" };
  }) as never);
  await ready;
  const [mine, said] = [...el.querySelectorAll(".drawer .discussion-line .text")];
  // A bare number becomes a pill once GitHub has it, in the repository named before it.
  await vi.waitFor(() => expect(prs(said)).toEqual(["#268", "#41", "#42", "PR #43"]));
  expect(call).toHaveBeenCalledWith("pull_request", { id: room.id, repo: "yoke-is/yoke-site", number: 268 });
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("pull_request", { id: room.id, repo: "yoke-is/yoke", number: 999 }));
  expect(said.textContent).toContain("and #999 isn't one.");
  // A person's bare number stays text, unless the paragraph or heading says it is a pull request.
  expect(prs(mine)).toEqual(["#41", "#42", "#44", "#45"]);
});

it("keeps a card's unsent post while it stays open, when it closes and on this Mac, until it is sent", async () => {
  const { el, ready } = open({ discussion: () => [], discuss: async () => null }, "demo-2");
  await ready;
  typeInCard(el, "unsent");
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(cardBox(el)!.value).toBe("unsent"));
  el.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(el.querySelector(".drawer")).toBeNull());
  await openBead("demo-2");
  await vi.waitFor(() => expect(cardBox(el)).not.toBeNull());
  expect(cardBox(el)!.value).toBe("unsent");
  expect(localStorage.getItem(`yoke.card-drafts.${room.id}`)).toBe('{"demo-2":"unsent"}');
  cardSend(el).click();
  await vi.waitFor(() => expect(localStorage.getItem(`yoke.card-drafts.${room.id}`)).toBeNull());
  expect(cardBox(el)!.value).toBe("");
});

it("gives each card its own box: words left in one wait there while another card is open", async () => {
  const { el, ready } = open({ discussion: () => [], discuss: async () => null }, "demo-2");
  await ready;
  typeInCard(el, "for the task");
  await openBead("demo-ep");
  expect(cardBox(el)!.value).toBe("");
  expect(cardBox(el)!.getAttribute("aria-label")).toBe("Message about this epic");
  await openBead("demo-2");
  await vi.waitFor(() => expect(cardBox(el)!.value).toBe("for the task"));
});

it("says on the card a post was about why it didn't go, when another was opened meanwhile", async () => {
  let answer = (_: string) => {};
  const discuss = vi.fn(() => new Promise<string | null>((r) => (answer = r)));
  const { el, ready } = open({ discussion: () => [], discuss }, "demo-2");
  await ready;
  typeInCard(el, "is it done?");
  cardSend(el).click();
  await vi.waitFor(() => expect(discuss).toHaveBeenCalled());
  await openBead("demo-ep");
  answer("You're offline.");
  await new Promise((r) => setTimeout(r, 0));
  expect(cardBox(el)!.value).toBe("");
  await openBead("demo-2");
  await vi.waitFor(() => expect(cardBox(el)!.value).toBe("is it done?"));
  expect(el.querySelector(".drawer .discussion-error")?.textContent).toBe("You're offline.");
});

it("puts a post that failed back in its card's box when the card was closed and opened again meanwhile", async () => {
  let answer = (_: string) => {};
  const discuss = vi.fn(() => new Promise<string | null>((r) => (answer = r)));
  const { el, ready } = open({ discussion: () => [], discuss }, "demo-2");
  await ready;
  typeInCard(el, "is it done?");
  cardSend(el).click();
  await vi.waitFor(() => expect(discuss).toHaveBeenCalled());
  await openBead("demo-ep");
  await openBead("demo-2");
  typeInCard(el, "and this");
  answer("You're offline.");
  await vi.waitFor(() => expect(cardBox(el)!.value).toBe("is it done? and this"));
  expect(el.querySelector(".drawer .discussion-error")?.textContent).toBe("You're offline.");
});

it.each([["epic", "demo-ep"], ["task", "demo-2"]])("shows the %s's description under its title, then ARCI, its chat and the full message box", async (_kind, id) => {
  const { el, ready } = open({ discussion: () => lines, discuss: async () => null }, id);
  await ready;
  const panel = el.querySelector(".drawer .task-panel-content")!;
  expect([...panel.children].map((n) => n.className)).toEqual(["task-top", "task-scroll", "task-compose"]);
  expect([...panel.querySelector(".task-scroll")!.children].map((n) => n.className)).toEqual(["task-meta", "task-chat"]);
  const meta = panel.querySelector(".task-meta")!;
  expect(meta.firstElementChild?.getAttribute("data-task-section")).toBe("description");
  expect(panel.querySelector(".arci-rows > h3")?.textContent).toBe("ARCI");
  expect(panel.querySelector('[data-task-section="details"], dl')).toBeNull();
  expect(panel.querySelector(".task-chat")!.children).toHaveLength(1);
  expect(panel.querySelectorAll(".task-chat .discussion-line")).toHaveLength(2);
  expect([...panel.querySelectorAll(".task-compose .vc-row button")].map((b) => b.textContent!.trim())).toEqual(expect.arrayContaining(["Send", "Speak"]));
  expect(panel.querySelector(".task-compose .vc-row")!.textContent).toMatch(/to talk/);
});

it("keeps a voice note's words that come after its Board closed for the card's next opening", async () => {
  let insert!: (words: string) => void;
  const links: Partial<ChatLinks> = {
    discussion: () => [],
    discuss: async () => null,
    voiceNote: (_id, fn) => {
      insert = fn;
      return Object.assign(document.createElement("span"), { said: document.createElement("p") });
    },
  };
  await open(links).ready;
  const words = insert;
  stopBoard();
  words("what the note said");
  // Another card's box doesn't take them, and leaving the Board again before opening theirs keeps them.
  const other = open(links, "demo-2");
  await other.ready;
  expect(cardBox(other.el)!.value).toBe("");
  stopBoard();
  const again = open(links);
  await again.ready;
  expect(cardBox(again.el)!.value).toBe("what the note said");
  // Words that come from the closed Board while the card is open go into the box on screen, once.
  words("and more");
  expect(cardBox(again.el)!.value).toBe("what the note said and more");
});

it("saves a voice note's words with what was typed on its card, open or closed", async () => {
  let insert!: (words: string) => void;
  const links: Partial<ChatLinks> = {
    discussion: () => [],
    discuss: async () => null,
    voiceNote: (_id, fn) => {
      insert = fn;
      return Object.assign(document.createElement("span"), { said: document.createElement("p") });
    },
  };
  const { el, ready } = open(links);
  await ready;
  typeInCard(el, "Ship the memo.");
  insert("Then tell Ana.");
  expect(cardDraft(room.id, "demo-ep")).toBe("Ship the memo. Then tell Ana.");
  leaveBoard();
  insert("And Bo.");
  expect(JSON.parse(savedDrafts()!)).toEqual({ "demo-ep": "Ship the memo. Then tell Ana. And Bo." });
});

it("keeps nothing of a removed project when a voice note's words then come, even once it is added again", async () => {
  const inserts: ((words: string) => void)[] = [];
  const links: Partial<ChatLinks> = {
    discussion: () => [],
    discuss: async () => null,
    voiceNote: (_id, fn) => {
      inserts.push(fn);
      return Object.assign(document.createElement("span"), { said: document.createElement("p") });
    },
  };
  await open(links).ready;
  leaveBoard();
  forgetCardDrafts(room.id);
  inserts[0]("what the note said");
  expect(savedDrafts()).toBeNull();
  const again = open(links);
  await again.ready;
  inserts[0]("what the note said");
  expect(cardBox(again.el)!.value).toBe("");
  expect(savedDrafts()).toBeNull();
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
  const { el, ready } = open({ discussion: () => [], discuss: async () => null }, "demo-2");
  await ready;
  typeInCard(el, "unsent");
  leaveBoard();
  const call = async (cmd: string) => (cmd === "beads_list" ? list : cmd === "bead_show" ? { bead: other, comments: [] } : []);
  const back = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, { mentions: () => [], show: () => {}, discussion: () => [], discuss: async () => null });
  document.body.append(back);
  await vi.waitFor(() => expect(cardBox(back)?.value).toBe("unsent"));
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
  typeInCard(el, "Going now");
  cardSend(el).click();
  await vi.waitFor(() => expect(discuss).toHaveBeenCalled());
  leaveBoard();
  // Saved until it has gone, in case Yoke quits first.
  expect(savedDrafts()).toBe('{"demo-2":"Going now"}');
  const call = async (cmd: string) => (cmd === "beads_list" ? list : cmd === "bead_show" ? { bead: other, comments: [] } : []);
  const back = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, { mentions: () => [], show: () => {}, discussion: () => [], discuss });
  await vi.waitFor(() => expect(cardBox(back)).not.toBeNull());
  expect(cardBox(back)!.value).toBe("");
  cardSend(back).click();
  expect(discuss).toHaveBeenCalledTimes(1);
  finish(answer);
  await new Promise((r) => setTimeout(r, 0));
  await vi.waitFor(() => expect(cardBox(back)!.value).toBe(left));
  expect(cardDraft(room.id, "demo-2")).toBe(left);
  expect(savedDrafts()).toBe(left ? '{"demo-2":"Going now"}' : null);
  expect(back.querySelector(".discussion-error")?.textContent).toBe(why);
  typeInCard(back, "Another way");
  expect(back.querySelector(".discussion-error")).toBeNull();
});

it("keeps a post's words until it has gone, and gives them back when it fails", async () => {
  let finish!: (failure: string | null) => void;
  const discuss = vi.fn(() => new Promise<string | null>((done) => (finish = done)));
  const { el, ready } = open({ discussion: () => [], discuss }, "demo-2");
  await ready;
  typeInCard(el, "Going now");
  cardSend(el).click();
  await vi.waitFor(() => expect(discuss).toHaveBeenCalled());
  expect(cardBox(el)!.value).toBe("");
  expect(savedDrafts()).toBe('{"demo-2":"Going now"}');
  finish("The chat is stopped.");
  await vi.waitFor(() => expect(cardBox(el)!.value).toBe("Going now"));
  expect(cardDraft(room.id, "demo-2")).toBe("Going now");
});

it("adds words still being heard when the card closed after its earlier ones, in the box opened meanwhile", async () => {
  let heard!: (words: string) => void;
  const real = composers.cardComposer;
  const made = vi.spyOn(composers, "cardComposer").mockImplementationOnce((opts) => {
    const card = real(opts);
    return { ...card, release: () => new Promise((done) => (heard = done)) };
  });
  const { el, ready } = open({ discussion: () => [], discuss: async () => null }, "demo-2");
  await ready;
  typeInCard(el, "Ship the memo.");
  await openBead("demo-ep");
  await openBead("demo-2");
  await vi.waitFor(() => expect(cardBox(el)!.value).toBe("Ship the memo."));
  heard("Then tell Ana.");
  await vi.waitFor(() => expect(cardBox(el)!.value).toBe("Ship the memo. Then tell Ana."));
  expect(cardDraft(room.id, "demo-2")).toBe("Ship the memo. Then tell Ana.");
  made.mockRestore();
});

it("keeps nothing of a removed project when a post about its card then fails, even once it is added again", async () => {
  let finish!: (failure: string | null) => void;
  const links = { discussion: () => [], discuss: () => new Promise<string | null>((done) => (finish = done)) };
  const { el, ready } = open(links, "demo-2");
  await ready;
  typeInCard(el, "Going now");
  cardSend(el).click();
  await vi.waitFor(() => expect(finish).toBeDefined());
  leaveBoard();
  forgetCardDrafts(room.id);
  const again = open(links, "demo-2");
  await again.ready;
  finish("Not sent.");
  await new Promise((r) => setTimeout(r, 0));
  expect(savedDrafts()).toBeNull();
  expect(cardBox(again.el)!.value).toBe("");
  expect(again.el.querySelector(".discussion-error")).toBeNull();
});

it.each([["before", true], ["after", false]])("keeps nothing of a project removed %s its card closed when words still being heard come in", async (_when, first) => {
  let heard!: (words: string) => void;
  const real = composers.cardComposer;
  const made = vi.spyOn(composers, "cardComposer").mockImplementationOnce((opts) => ({ ...real(opts), release: () => new Promise((done) => (heard = done)) }));
  const { el, ready } = open({ discussion: () => [], discuss: async () => null }, "demo-2");
  await ready;
  typeInCard(el, "Ship the memo.");
  if (first) forgetCardDrafts(room.id);
  leaveBoard();
  if (!first) forgetCardDrafts(room.id);
  heard("Then tell Ana.");
  await new Promise((r) => setTimeout(r, 0));
  expect(savedDrafts()).toBeNull();
  made.mockRestore();
});

it("saves nothing typed or sent on a card still open when its project is removed", async () => {
  const discuss = vi.fn(() => new Promise<string | null>(() => {}));
  const { el, ready } = open({ discussion: () => [], discuss }, "demo-2");
  await ready;
  forgetCardDrafts(room.id);
  typeInCard(el, "Going now");
  expect(savedDrafts()).toBeNull();
  cardSend(el).click();
  await vi.waitFor(() => expect(discuss).toHaveBeenCalled());
  expect(savedDrafts()).toBeNull();
});

it("drops why a post failed with the drafts of a removed project", async () => {
  let finish!: (failure: string | null) => void;
  const links = { discussion: () => [], discuss: () => new Promise<string | null>((done) => (finish = done)) };
  const { el, ready } = open(links, "demo-2");
  await ready;
  typeInCard(el, "Going now");
  cardSend(el).click();
  await vi.waitFor(() => expect(finish).toBeDefined());
  leaveBoard();
  finish("Not sent.");
  await vi.waitFor(() => expect(cardDraft(room.id, "demo-2")).toBe("Going now"));
  forgetCardDrafts(room.id);
  const again = open(links, "demo-2");
  await again.ready;
  expect(cardBox(again.el)!.value).toBe("");
  expect(again.el.querySelector(".discussion-error")).toBeNull();
});

it("marks the lines of a discussion only the host sees", async () => {
  const { chat } = await import("./chat");
  chat.threads.set(room.id, [{ type: "sent", id: MSG, at: 1, to: room.id, label: "AD", text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nwhat goes first?' }]);
  const { el, ready } = open({ discussion: () => [{ ...lines[0], mine: true }, ...lines.slice(1), { ...lines[0], key: "m2", turn: "m2" }] });
  await ready;
  expect([...el.querySelectorAll(".discussion-line")].map((li) => li.classList.contains("mine"))).toEqual([true, false, false]);
  expect([...el.querySelectorAll<HTMLElement>(".discussion-line")].map((li) => li.dataset.hostOnly)).toEqual(["", "", undefined]);
  chat.threads.delete(room.id);
});

it("marks a message on its way as the host's own when it quotes a line only the host sees", async () => {
  const { chat } = await import("./chat");
  chat.threads.set(room.id, [{ type: "sent", id: MSG, at: 1, to: room.id, label: "AD", text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nwhat goes first?' }]);
  const on = (id: string, context?: string) => ({ id, at: 2, text: "And this?", channel: "", ...(context ? { context } : {}) });
  chat.sending.set(room.id, [on("s1", `Quoting msg-${MSG}`), on("s2")]);
  const { el, ready } = open({ discussion: () => ["s1", "s2"].map((id) => ({ ...lines[0], key: id, turn: id, sending: true as const })) });
  await ready;
  expect([...el.querySelectorAll<HTMLElement>(".discussion-line")].map((li) => li.dataset.hostOnly)).toEqual(["", undefined]);
  chat.threads.delete(room.id);
  chat.sending.delete(room.id);
});

it("draws names and pull requests in one line as pills, whoever wrote it", async () => {
  const at = Date.parse("2026-12-17T10:00:00Z");
  const own: DiscussionLine = { key: MSG, turn: MSG, who: "Owner", at, text: "Is the PR @Dragon opened #42?", reply: false };
  const reply: DiscussionLine = { key: `${MSG}#0`, turn: MSG, who: "Otter", at, text: "Yes, @Dragon opened #415.", reply: true };
  const withMentions: ChatLinks["withMentions"] = (text, plain) => text.split(/(@Dragon)/).flatMap((run) => {
    if (run !== "@Dragon") return plain(run);
    const pill = document.createElement("i");
    pill.textContent = run;
    return [pill];
  });
  const { el, call, ready } = open({ discussion: () => [own, reply], discuss: async () => null, withMentions });
  call.mockImplementation((async (cmd: string, args: { number?: number }) => {
    if (cmd === "beads_list") return list;
    if (cmd === "bead_show") return { bead: epic, comments: [] };
    return cmd === "pull_request" ? { url: `https://github.com/yoke-is/yoke/pull/${args.number}`, repo: "yoke-is/yoke", state: "open" } : [];
  }) as never);
  await ready;
  const pills = () => [...el.querySelectorAll(".drawer .discussion-line .text")].map((l) => [...l.querySelectorAll("i, .pr-pill .pr-label")].map((x) => x.textContent));
  await vi.waitFor(() => expect(pills()).toEqual([["@Dragon", "#42"], ["@Dragon", "#415"]]));
});
