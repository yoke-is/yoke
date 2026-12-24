// One project's chat on the phone. Its element is kept across redraws, so typing, the keyboard and
// the scroll stay where they are while the Mac's messages come in.

import { button, h, mount } from "../dom";
import { afterCommand, chatLines, gapBefore, lineOf, newPending, pendingLine, stillPending, type Line, type Pending } from "./chatLogic";
import { phoneMarkdown } from "./phoneMarkdown";
import { linkLine, type Link } from "./shellLogic";
import { canStop, type CommandState } from "./stopLogic";

export interface ChatDeps {
  /** Hands the message to the app core, which returns its id for it. */
  send(project: string, text: string): Promise<string>;
  /** Asks the Mac for a message older than the phone holds; the command's id, whose ack has it. */
  fetch(project: string, message: string): Promise<string>;
  /** Nothing waits for that message any more: the app core forgets the ask and its answer. */
  drop(id: string): void;
  /** Takes one back; false once it has left the phone. */
  withdraw(id: string): Promise<boolean>;
  read(id: string): Promise<CommandState | null>;
  back(): void;
}

export interface ChatState {
  project: { id: string; name: string };
  events: unknown[];
  link: Link;
  /** The header's Stop button and the bar its question shows in. */
  stop: { button: HTMLElement[]; bar: HTMLElement | null };
}

export interface Chat {
  el: HTMLElement;
  update(s: ChatState): void;
  /** Show message `id` of the open project, now or once the Mac has sent it. */
  reveal(id: string): void;
  /** Taken off the page: what a link asked for there is over. */
  left(): void;
  /** Just put on the page: its sizes can be read now. */
  shown(): void;
  /** The app core reported on a command. */
  command(id: string, c: CommandState | null): void;
  /** The phone left its Mac: what was on its way there is gone. */
  forget(): void;
  /** Ask the core about every message on its way: events can be missed while the page sleeps. */
  refresh(): void;
}

/** How close to the end the list still follows new messages, in pixels. */
const NEAR_END = 80;
/** How long a linked message may take to come from a connected Mac before the chat says it isn't here. */
const LOOK_MS = 5000;

const ONLY_LATEST = "That message isn't on this phone. It has only the latest ones, so open the link on your Mac to see it.";

const today = () => new Date().toDateString();
/** The time, with the date when it wasn't today. */
const clock = (at: number) => {
  const d = new Date(at);
  const time = { hour: "numeric", minute: "2-digit" } as const;
  return d.toDateString() === today() ? d.toLocaleTimeString([], time) : d.toLocaleString([], { month: "short", day: "numeric", ...time });
};

export function createChat(deps: ChatDeps): Chat {
  let s: ChatState | null = null;
  let pending: Pending[] = [];
  let count = 0;
  const drafts = new Map<string, string>();
  /** The message a link asked for, until the list shows it, or its answer when it has none yet. */
  let wanted: string | null = null;
  /** The wanted message was asked of the Mac; `id` once the app core has one for the command. */
  let asked: { id: string | null } | null = null;
  /** The Mac answered without it, and the note says so. */
  let told = false;
  /** An older message a link asked for and what surrounds it, while its chat is open. */
  let older: unknown[] = [];
  /** The line the link opened, marked until the person moves on. */
  let marked: string | null = null;
  const drawn = new Map<string, { sig: string; el: HTMLElement }>();

  const head = h("header", { class: "phone-head chat-head" });
  const list = h("ol", { class: "chat-lines", "aria-label": "Messages" });
  const page = h("main", { class: "phone-page chat-page" }, list);
  const note = h("p", { class: "chat-note", role: "status", hidden: "" });
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const box = h("textarea", { class: "chat-box", rows: "1", "aria-label": "Message", placeholder: "Message" });
  const sendButton = button("Send", send, "chat-send");
  // A tap on Send keeps the text box's focus, so the keyboard stays up. Not on pointerdown: WebKit then drops the tap.
  sendButton.addEventListener("mousedown", (e) => e.preventDefault());
  const el = h("div", { class: "phone chat" }, head, note, page, h("div", { class: "chat-composer" }, box, sendButton));

  box.addEventListener("input", () => {
    if (s) drafts.set(s.project.id, box.value);
    fit();
  });

  function fit() {
    box.style.height = "auto";
    if (box.scrollHeight) box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
    sendButton.disabled = !box.value.trim() || !s || !canStop(s.link);
  }

  function send() {
    if (!s || sendButton.disabled) return;
    const text = box.value.trim();
    box.value = "";
    drafts.delete(s.project.id);
    moveOn();
    dispatch(s.project.id, text);
    fit();
    toEnd();
  }

  function dispatch(project: string, text: string) {
    const p = newPending(++count, project, text, s?.project.id === project ? s.events : []);
    pending.push(p);
    drawLines();
    deps.send(project, text).then(
      (id) => {
        change(p.n, (q) => ({ ...q, id, state: "queued" }));
        // The Mac may have answered before the id came back.
        refreshOne(id);
      },
      (e) => change(p.n, (q) => ({ ...q, state: "failed", error: `Not sent. ${typeof e === "string" ? e : "Try again."}` })),
    );
  }

  function change(n: number, f: (p: Pending) => Pending | null) {
    pending = pending.flatMap((p) => (p.n === n ? (f(p) ?? []) : p));
    drawLines();
  }

  function command(id: string, c: CommandState | null) {
    if (asked?.id === id) return answered(c);
    const p = pending.find((p) => p.id === id);
    if (p) change(p.n, (q) => afterCommand(q, c));
  }

  function refreshOne(id: string) {
    deps.read(id).then((c) => command(id, c), () => {});
  }

  async function takeBack(p: Pending) {
    const gone = await deps.withdraw(p.id!).catch(() => false);
    if (gone) change(p.n, () => null);
    else refreshOne(p.id!);
  }

  /** The newest message was in view when the list last moved. The keyboard, or a taller text box,
   *  shrinks the list without scrolling it: whoever was at the end stays there. */
  let following = true;
  let height = 0;
  page.addEventListener("scroll", () => {
    // Scrolled before the list changed size, told after: it says nothing about where the person is.
    if (page.clientHeight !== height) return;
    following = nearEnd();
  });
  new ResizeObserver(() => {
    height = page.clientHeight;
    if (following) toEnd();
    // A list that grew can have brought the newest message into view.
    else following = nearEnd();
  }).observe(page);
  function nearEnd() {
    return page.scrollHeight - page.scrollTop - page.clientHeight < NEAR_END;
  }
  function toEnd() {
    following = true;
    page.scrollTop = page.scrollHeight;
  }

  /** The person took over: a message that arrives late no longer moves the list under them. */
  function stopLooking() {
    if (asked?.id) deps.drop(asked.id);
    wanted = null;
    asked = null;
    told = false;
    note.hidden = true;
    lookAgain();
  }
  /** Not found yet is all the chat can say until it has waited for a Mac that is there. */
  function lookAgain() {
    clearTimeout(giveUp);
    giveUp = undefined;
    note.textContent = "Looking for that message…";
  }
  function moveOn() {
    stopLooking();
    drawn.get(marked ?? "")?.el.classList.remove("linked");
    marked = null;
  }
  page.addEventListener("touchmove", stopLooking, { passive: true });

  function ask(project: string, message: string) {
    const mine: { id: string | null } = (asked = { id: null });
    deps.fetch(project, message).then(
      (id) => {
        if (asked !== mine) return deps.drop(id);
        mine.id = id;
        // The Mac may have answered before the id came back.
        refreshOne(id);
      },
      () => {
        if (asked === mine) tell(ONLY_LATEST);
      },
    );
  }

  function answered(c: CommandState | null) {
    if (c?.state !== "acked" || told) return;
    // The event only says the message came: the read hands it over, once.
    if (c.ack.status === "found" && !c.ack.events) return refreshOne(asked!.id!);
    if (c.ack.status === "found" && c.ack.events) {
      older = c.ack.events;
      drawLines();
    }
    if (!wanted || !s || lineOf([...older, ...s.events], wanted)) return;
    const mac = "mac" in s.link ? s.link.mac : "Your Mac";
    // A Mac on an older Yoke refuses the question: it may still have the message.
    tell(c.ack.status === "not_here" ? `${mac} can't show that message here. It may have been deleted, or be one that stays on the Mac.` : ONLY_LATEST);
  }

  function tell(line: string) {
    clearTimeout(giveUp);
    told = true;
    note.textContent = line;
  }

  /** Bring the wanted message into view, or leave the note to say it isn't here. */
  function find() {
    if (!s || !wanted) return;
    const key = lineOf([...older, ...s.events], wanted);
    note.hidden = !!key;
    if (!told) {
      if (s.link.kind !== "connected") lookAgain();
      else if (!key) {
        if (!asked) ask(s.project.id, wanted);
        giveUp ??= setTimeout(() => {
          note.textContent = ONLY_LATEST;
        }, LOOK_MS);
      }
    }
    const line = key ? drawn.get(key)?.el : undefined;
    // Before the chat is on the page there is nothing to scroll: `shown` looks again.
    if (!key || !line || !el.isConnected) return;
    if (key !== `turn|${wanted}`) stopLooking();
    if (key === marked) return;
    drawn.get(marked ?? "")?.el.classList.remove("linked");
    marked = key;
    line.classList.add("linked");
    // Its start, for an answer taller than the screen.
    page.scrollTop += line.getBoundingClientRect().top - page.getBoundingClientRect().top - 12;
    // The newest message can't go to the top: the list still follows what comes after it.
    following = nearEnd();
  }

  /** The element for `key`, made again only when what it shows changed. */
  function kept(key: string, sig: string, make: () => HTMLElement): HTMLElement {
    const had = drawn.get(key);
    if (had?.sig === sig) return had.el;
    const made = make();
    if (key === marked) made.classList.add("linked");
    drawn.set(key, { sig, el: made });
    return made;
  }

  function drawLines() {
    if (!s) return;
    pending = stillPending(pending, s.project.id, s.events);
    const mac = "mac" in s.link ? s.link.mac : "your Mac";
    const lines = chatLines([...older, ...s.events]);
    const gap = gapBefore(older, s.events);
    const waiting = pending.filter((p) => p.project === s!.project.id);
    const rows = [
      ...lines.flatMap((l) => [
        ...(l.key === gap ? [kept("gap", "", () => h("li", { class: "chat-gap" }, "There may be messages here that aren't on this phone."))] : []),
        kept(l.key, `${today()}|${JSON.stringify(l)}`, () => lineRow(l)),
      ]),
      ...waiting.map((p) => kept(`pending|${p.n}`, `${p.state}|${p.error}|${mac}`, () => pendingRow(p, mac))),
    ];
    const live = new Set(rows);
    for (const [k, v] of drawn) if (!live.has(v.el)) drawn.delete(k);
    mount(list, rows.length ? rows : [h("li", { class: "chat-none" }, `No messages yet. Write to ${s.project.name} below.`)]);
    if (following) toEnd();
    find();
  }

  function pendingRow(p: Pending, mac: string): HTMLElement {
    const actions =
      p.state === "queued" ? [button("Don't send", () => void takeBack(p))]
      : p.state === "failed" ? [
          button("Try again", () => { change(p.n, () => null); dispatch(p.project, p.text); }),
          button("Remove", () => change(p.n, () => null)),
        ]
      : [];
    return h(
      "li",
      { class: p.state === "failed" ? "line mine failed" : "line mine pending" },
      h("div", { class: "bubble" }, phoneMarkdown(p.text)),
      h("div", { class: "line-state", role: "status" }, pendingLine(p, mac), ...actions),
    );
  }

  return {
    el,
    shown() {
      fit();
      toEnd();
      find();
    },
    left() {
      moveOn();
      older = [];
      drawLines();
    },
    reveal(id) {
      moveOn();
      wanted = id;
      find();
    },
    command,
    forget() {
      pending = [];
      older = [];
      drawLines();
    },
    refresh() {
      pending.forEach((p) => p.id && refreshOne(p.id));
      if (asked?.id) refreshOne(asked.id);
    },
    update(next) {
      const opened = s?.project.id !== next.project.id;
      s = next;
      head.replaceChildren(
        h("div", { class: "head-row" }, button("Projects", deps.back, "chat-back"), h("h1", {}, next.project.name), ...next.stop.button),
        h("p", { class: `link ${next.link.kind}` }, linkLine(next.link)),
        ...(next.stop.bar ? [next.stop.bar] : []),
      );
      if (opened) {
        moveOn();
        older = [];
        drawn.clear();
        box.value = drafts.get(next.project.id) ?? "";
      }
      drawLines();
      fit();
      if (opened) {
        toEnd();
        find();
      }
    },
  };
}

function lineRow(l: Line): HTMLElement {
  return h(
    "li",
    { class: `line${l.mine ? " mine" : ""}${l.agent ? " agent" : ""}` },
    h("div", { class: "line-who" }, h("span", { class: "who" }, l.who), h("time", {}, clock(l.at))),
    h("div", { class: "bubble" }, phoneMarkdown(l.text)),
    l.cancelled ? h("div", { class: "line-state" }, "Cancelled") : null,
  );
}
