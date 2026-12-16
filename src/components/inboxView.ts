import { call, render, select, setMode, state } from "../app";
import { conciergeName } from "../agentLogic";
import { chat, writableAgents } from "../chat";
import { button, h } from "../dom";
import { inboxCount, inboxOf, startCursors, type Inbox, type InboxItem } from "../inboxLogic";
import { advanceCursors, readCursors } from "../inboxRead";
import { isRemoteAgent } from "../logic";
import { firstLine } from "../attention";
import { showInChat } from "./chatView";

/** The host's own name, read once: who an @-mention names. */
let myName: string | null = null;
let asking = false;
function names(): string[] {
  if (myName === null && !asking) {
    asking = true;
    void call<string>("host_name").then(
      (n) => {
        myName = typeof n === "string" ? n : "";
        render();
      },
      () => (myName = ""),
    );
  }
  return myName ? [myName] : [];
}

/** The inbox as it stands: every project's loaded thread, against the viewer's read cursors. */
export function currentInbox(now = Date.now()): Inbox {
  const projects = state.projects.filter((p) => !isRemoteAgent(p));
  let read = readCursors(chat.viewer);
  const start = startCursors(projects, chat.threads, read, now);
  if (start) read = advanceCursors(chat.viewer, start);
  return inboxOf(
    projects.map((p) => ({ id: p.id, name: p.name, concierge: conciergeName(p), reachable: writableAgents(p) })),
    chat.threads,
    chat.viewer,
    names(),
    read,
  );
}

/** What the sidebar's Inbox row counts. */
export function inboxBadge(): number {
  return state.role === "guest" ? 0 : inboxCount(currentInbox());
}

/** The project on screen in Chat has been seen up to its newest message. */
export function noteInboxSeen() {
  if (state.role === "guest" || state.mode.kind !== "view" || state.view !== "chat" || !state.selected) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  const events = chat.threads.get(state.selected);
  if (!events?.length) return;
  advanceCursors(chat.viewer, { [state.selected]: Math.max(...events.map((e) => e.at)) });
}

function open(item: InboxItem) {
  setMode({ kind: "view" });
  select(item.project);
  showInChat(item.project, item.key);
}

function ago(at: number, now: number): string {
  const m = Math.floor((now - at) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const hrs = Math.floor(m / 60);
  return hrs < 24 ? `${hrs} h ago` : `${Math.floor(hrs / 24)} d ago`;
}

function section(title: string, empty: string, items: InboxItem[], now: number): HTMLElement {
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, items.length ? h("span", { class: "inbox-count" }, String(items.length)) : null),
    items.length
      ? h("ul", { class: "inbox-items" }, ...items.map((i) => {
          const row = button([
            h("span", { class: "inbox-project" }, i.projectName),
            h("span", { class: "inbox-who" }, i.who),
            h("span", { class: "inbox-text" }, firstLine(i.text, 160)),
            h("span", { class: "inbox-ago muted" }, ago(i.at, now)),
          ], () => open(i), "inbox-item");
          row.setAttribute("title", `Open in ${i.projectName}'s chat`);
          return h("li", {}, row);
        }))
      : h("p", { class: "muted" }, empty),
  );
}

/** Your inbox: what waits on your answer, mentions of you, and replies in your threads since you last
 *  looked, across every project. */
export function inboxView(): HTMLElement {
  const now = Date.now();
  const inbox = currentInbox(now);
  const unread = inbox.mentions.length + inbox.replies.length;
  const markRead = button("Mark all read", () => {
    const to: Record<string, number> = {};
    for (const [id, events] of chat.threads) if (events.length) to[id] = Math.max(...events.map((e) => e.at));
    advanceCursors(chat.viewer, to);
    render();
  }, "link");
  markRead.disabled = !unread;
  return h(
    "main",
    { class: "form-view inbox" },
    h("div", { class: "inbox-head" }, h("p", { class: "muted" }, "Across every project. Questions stay until you answer them; the rest clear once you've seen them."), markRead),
    section("Needs your answer", "Nothing is waiting on you.", inbox.answer, now),
    section("Mentions", "No new mentions of you.", inbox.mentions, now),
    section("New in your threads", "No new replies to your messages.", inbox.replies, now),
  );
}
