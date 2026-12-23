// "Dan is consulting you about task-abc": a card that stays until it's answered or dismissed, with a
// Chat button that opens the task's chat. Someone put on a list is being asked to take part, so the
// card doesn't go on its own as a toast does.
import { call, select, setMode, setView, state } from "../app";
import { inFront } from "../attention";
import { boardTask, landOn, openBead } from "../board";
import { addedLead, addedLine, type AddedToList } from "../arciNotice";
import { beadLabel } from "../boardLogic";
import { button, h } from "../dom";

interface Ask {
  project: string;
  added: AddedToList;
}

/** What the card lists, newest first. */
let asks: Ask[] = [];
let card: HTMLElement | null = null;

const keyOf = (a: Ask) => `${a.project}|${a.added.id}|${a.added.list}`;

/** Tell this person they were put on a list in `project`: on the card, and by a banner whose click
 *  opens the task's chat while Yoke is in the background. */
export function askAboutTask(project: string, added: readonly AddedToList[]) {
  if (!added.length) return;
  const fresh = added.map((a) => ({ project, added: a }));
  const keys = new Set(fresh.map(keyOf));
  asks = [...[...fresh].reverse(), ...asks.filter((a) => !keys.has(keyOf(a)))];
  draw();
  if (inFront()) return;
  const name = state.projects.find((p) => p.id === project)?.name;
  for (const a of added) {
    const title = name ? `${addedLine(a)} · ${name}` : addedLine(a);
    void call("notify", { thread: project, title, body: "Click to open its chat.", task: a.id }).catch(() => {});
  }
}

const GAP = 16;
/** Keep the card off an open task's title and buttons: beside the task where the Board shows
 *  enough of itself, else under the task's header. With no task open it sits where the CSS puts it. */
function place() {
  if (!card) return;
  const drawer = document.querySelector<HTMLElement>(".board-view .drawer");
  const head = drawer?.querySelector<HTMLElement>(".drawer-head");
  let right = "", top = "", maxWidth = "";
  if (drawer?.offsetWidth && head) {
    const { left: edge, top: start } = drawer.getBoundingClientRect();
    const room = edge - (drawer.offsetParent?.getBoundingClientRect().left ?? 0) - 2 * GAP;
    if (room >= 280) {
      right = `${window.innerWidth - edge + GAP}px`;
      maxWidth = `${Math.min(440, room)}px`;
      // Level with the task, which starts under the Chat and Board switch.
      top = `${start + 8}px`;
    } else {
      // The header scrolls with the task, so this is where it sits at the top of the scroll.
      const scrolled = head.closest(".task-panel-content")?.scrollTop ?? 0;
      top = `${head.getBoundingClientRect().bottom + scrolled + 8}px`;
    }
  }
  Object.assign(card.style, { right, top, maxWidth });
}

/** Watches for a task opening, closing, redrawing or being resized, only while the card is up. */
let stopPlacing: (() => void) | null = null;
function keepPlaced() {
  let frame = 0;
  const later = () => { frame ||= requestAnimationFrame(() => { frame = 0; watch(); place(); }); };
  const sized = new ResizeObserver(later);
  let watched: Element | null = null;
  const watch = () => {
    const drawer = document.querySelector(".board-view .drawer");
    if (drawer === watched) return;
    sized.disconnect();
    watched = drawer;
    if (!drawer) return;
    sized.observe(drawer);
    // The panes beside the Board move the task without changing its size.
    sized.observe(drawer.closest(".board-view")!);
  };
  const redrawn = new MutationObserver(later);
  redrawn.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("resize", later);
  watch();
  stopPlacing = () => {
    cancelAnimationFrame(frame);
    sized.disconnect();
    redrawn.disconnect();
    window.removeEventListener("resize", later);
    stopPlacing = null;
  };
}

/** The asks on the card now, for tests and checks. */
export function shownAsks(): readonly Ask[] {
  return asks;
}

function draw() {
  if (!asks.length) {
    card?.remove();
    card = null;
    stopPlacing?.();
    return;
  }
  const rows = asks.map((ask) => {
    const { added } = ask;
    const pill = h("span", { class: "task-ask-pill" }, beadLabel(added.id, !!added.epic));
    const chat = button("Chat", () => chatAboutTask(ask.project, added.id), "task-ask-chat");
    chat.setAttribute("aria-label", `Chat about ${beadLabel(added.id, !!added.epic)} ${added.title}`);
    return h("li", { class: "task-ask" },
      h("span", { class: "task-ask-text" }, `${addedLead(added)} `, pill, ` ${added.title}`),
      chat);
  });
  const close = button("×", () => {
    asks = [];
    draw();
  }, "task-ask-dismiss");
  close.setAttribute("aria-label", "Dismiss");
  const next = h("section", { class: "task-asks", role: "region", "aria-label": "Asked to take part" }, h("ul", {}, ...rows), close);
  if (card) card.replaceWith(next);
  else document.body.append(next);
  card = next;
  place();
  if (!stopPlacing) keepPlaced();
}

/** Open `task`'s card on its project's Board and put the cursor in its chat box. That answers every
 *  ask about the task, from either list, so they all leave the card. */
export function chatAboutTask(project: string, task: string) {
  asks = asks.filter((a) => !(a.project === project && a.added.id === task));
  draw();
  setMode({ kind: "view" });
  const onBoard = state.selected === project && state.view === "board";
  select(project);
  // A Board on screen opens the card now; a new one opens it once it lists its tasks.
  if (onBoard) openBead(task);
  else landOn(task, false);
  setView("board");
  focusChatBox(project, task, Date.now());
}

/** The card draws once the Board has the task: wait for its chat box a few seconds, then focus it. */
function focusChatBox(project: string, task: string, since: number) {
  // They went elsewhere meanwhile, or started typing: the box doesn't take the cursor from them.
  // The card itself takes it as it opens, which is no reason to stop.
  if (state.selected !== project || state.view !== "board") return;
  const busy = document.activeElement;
  if (busy?.matches("input, textarea, select, [contenteditable='true']") && !busy.matches(".drawer .card-discussion textarea")) return;
  const box = boardTask(project) === task ? document.querySelector<HTMLTextAreaElement>(".drawer .card-discussion textarea") : null;
  if (box) {
    box.scrollIntoView({ block: "nearest" });
    box.focus();
    return;
  }
  if (Date.now() - since < 5000) setTimeout(() => focusChatBox(project, task, since), 100);
}
