import { call, render, select, setView, state } from "../app";
import { chat } from "../chat";
import { prompts } from "../agentPrompts";
import { promptCards } from "./promptCard";
import { button, h } from "../dom";
import { Hand } from "lucide";
import { icon } from "./icons";
import { connectionsRunning } from "../stopSignal";
import { splitBeadIds } from "../thread";
import { beadChip } from "./beadChip";
import { closeX } from "./closeX";
import { markdown } from "./markdownView";
import { tellAboutTask } from "../attention";

export interface HandsItem { id: string; project: string; source: string; need: { title: string; steps: string[] }; done: boolean; active: boolean }
interface Snapshot { items: HandsItem[]; last_shown: string | null; problem?: string | null }
interface TaskWarning { project: string; title: string; body: string }
let snapshot: Snapshot = { items: [], last_shown: null };
let loading = false, refreshing = false, saving = false, version = 0, loadedAt = -Infinity, open = false, error = "", markedDay = "", loadedDay = "";
let shown: HTMLElement | null = null, drawn = "";
/** Whether a read has said which day the list was last shown: until then it doesn't open itself. */
let read = false;
/** The day whose showing is being saved or was saved; a failed save is tried again from
 *  `seenRetryAt`, not on every redraw. */
let savingDay = "", seenRetryAt = 0, seenError = "";
const SEEN_RETRY_MS = 60_000;
let opener: HTMLElement | null = null;
const pending = () => snapshot.items.filter(i => i.active && !i.done);
const screenCount = () => state.projects.reduce((n, p) => n + (prompts.open.get(p.id)?.length ?? 0), 0);
const pendingCount = () => pending().length + screenCount();
export const localDay = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export async function refreshHands(force = false) {
  if (state.role !== "host" || loading || (!force && Date.now() - loadedAt < 30_000)) return;
  loading = true;
  loadedAt = Date.now();
  const requestedAt = version;
  const before = JSON.stringify(snapshot);
  const day = localDay();
  try {
    const next = await call<Snapshot>("hands_list");
    if (!next || !Array.isArray(next.items)) throw new Error("Invalid checklist");
    if (requestedAt === version) { snapshot = next; error = next.problem ?? ""; read = true; }
  }
  catch { if (requestedAt === version) error = "Your checklist couldn't be fully checked. Try again shortly."; }
  finally {
    loading = false;
    const changed = before !== JSON.stringify(snapshot);
    if (open || changed || (pendingCount() > 0 && loadedDay !== day)) render();
    loadedDay = day;
  }
  if (requestedAt !== version) return;
  if (!refreshing && connectionsRunning() && state.role === "host") {
    refreshing = true;
    const scanVersion = version;
    void call<Snapshot & { warnings?: TaskWarning[] }>("hands_refresh").then(next => {
      if (state.role !== "host" || !next || !Array.isArray(next.items)) return;
      const { warnings = [], ...checked } = next;
      if (connectionsRunning()) {
        for (const { project, title, body } of warnings) tellAboutTask(project, title, body);
      }
      if (scanVersion !== version) return;
      const changed = JSON.stringify(snapshot) !== JSON.stringify(checked);
      snapshot = checked; error = checked.problem ?? ""; read = true;
      if (open || changed) render();
    }).catch(() => { if (open && scanVersion === version) { error = "Some tasks couldn't be checked yet."; render(); } }).finally(() => { refreshing = false; });
  }
}
export function openHands() { opener = document.activeElement instanceof HTMLElement ? document.activeElement : null; open = true; void refreshHands(true); render(); }
export function closeHands() { open = false; shown = null; drawn = ""; render(); const focus = opener; opener = null; queueMicrotask(() => focus?.isConnected && focus.focus({ preventScroll: true })); }
export function handsButton(): HTMLElement | null {
  if (state.role !== "host") return null;
  void refreshHands();
  const n = pendingCount();
  return button([icon(Hand), h("span", { class: "label" }, "Hands"), n ? h("span", { class: "hands-count" }, ` ${n}`) : null], openHands, "add");
}
async function setDone(item: HandsItem) {
  if (saving) return;
  saving = true; version++; drawn = ""; render();
  try {
    const next = await call<Snapshot>("hands_set_done", { id: item.id, done: !item.done });
    if (!next || !Array.isArray(next.items)) throw new Error("Invalid checklist");
    snapshot = next; error = next.problem ?? "";
  } catch { error = "That change wasn't saved. Try again."; }
  version++; saving = false; drawn = "";
  render();
  queueMicrotask(() => shown?.querySelector<HTMLButtonElement>(`[data-hands-id="${CSS.escape(item.id)}"] button`)?.focus());
}
export function handsOverlay(): HTMLElement | null {
  if (state.role !== "host") return null;
  const day = localDay();
  const active = document.activeElement;
  const typing = active instanceof HTMLElement && (active.isContentEditable || active.matches("input, textarea"));
  if (!open && read && !document.querySelector('[role="dialog"]') && pendingCount() && snapshot.last_shown !== day && markedDay !== day && document.visibilityState === "visible" && connectionsRunning() && !typing && state.mode.kind === "view") open = true;
  if (!open) return null;
  if (!shown) {
    const body = h("div", { class: "hands-body" });
    const dialog = h("div", { class: "whats-new dialog hands", role: "dialog", "aria-modal": "true", "aria-label": "Your Hands list" }, closeX(closeHands), h("h2", {}, "Your Hands list"), h("p", {}, "Only you can do these. Mark handled after completing the steps; Undo puts an item back."), body);
    shown = h("div", { class: "whats-new-scrim" }, dialog);
    shown.addEventListener("click", e => e.target === shown && closeHands());
    shown.addEventListener("keydown", e => { if (e.key === "Escape") closeHands(); });
    const element = shown;
    requestAnimationFrame(() => element.isConnected && element.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true }));
  }
  const key = JSON.stringify([snapshot.items, error, seenError, saving, state.projects.map(p => [p.id, p.name]), [...prompts.open], [...prompts.sending], [...prompts.note]]);
  if (key !== drawn) {
    drawn = key;
    const rows = snapshot.items.filter(i => i.active).sort((a, b) => Number(a.done) - Number(b.done)).map(item => {
      const project = state.projects.find(p => p.id === item.project)?.name ?? "Project";
      const beforeOpen = () => { closeHands(); select(item.project); };
      const task = item.source.startsWith("task/") ? item.source.split("/").at(-1) : null;
      const decorate = (text: string) => splitBeadIds(text, chat.beadIds.get(item.project) ?? new Set()).map(run => run.bead ? beadChip(run.text, item.project, { beforeOpen }) : run.text);
      return h("li", { "data-hands-id": item.id, class: item.done ? "handled" : "" }, h("h3", {}, item.need.title), task ? beadChip(task, item.project, { beforeOpen }) : null, h("p", { class: "muted" }, project), h("ol", {}, ...item.need.steps.map(step => h("li", {}, ...markdown(step, decorate, undefined, `hands:${item.id}`, undefined, item.project)))), Object.assign(button(item.done ? "Undo" : "Mark handled", () => void setDone(item)), { disabled: saving }));
    });
    const live = state.projects.flatMap(p => (prompts.open.get(p.id)?.length ?? 0) ? [h("section", {}, h("h3", {}, p.name), ...promptCards(p, () => { closeHands(); select(p.id); setView("chat"); }))] : []);
    shown.querySelector(".hands-body")!.replaceChildren(...[error, seenError].filter(Boolean).map((text) => h("p", { class: "notice", role: "status" }, text)), ...(rows.length ? [h("ul", { class: "hands-list" }, ...rows)] : []), ...(snapshot.items.some(i => i.active && i.source.startsWith("task/")) ? [h("p", { class: "muted" }, "A task you close on the Board, or take the needs-you label off, usually leaves this list within about 2 minutes.")] : []), ...live, ...(!rows.length && !live.length ? [h("p", {}, "No items collected.")] : []));
  }
  if (snapshot.last_shown !== day && savingDay !== day && Date.now() >= seenRetryAt) {
    const element = shown;
    requestAnimationFrame(() => {
      // Frames asked for before a save failed still run after it: each checks the wait again.
      if (!element.isConnected || document.visibilityState !== "visible" || savingDay === day || Date.now() < seenRetryAt) return;
      markedDay = savingDay = day;
      void call<Snapshot>("hands_seen", { day }).then(next => { snapshot.last_shown = next.last_shown; if (seenError) { seenError = ""; render(); } }).catch(() => {
        savingDay = "";
        seenRetryAt = Date.now() + SEEN_RETRY_MS;
        seenError = "The daily reminder couldn't be saved.";
        render();
        // A list left open with nothing else to redraw it still tries again.
        setTimeout(render, SEEN_RETRY_MS);
      });
    });
  }
  return shown;
}

/** Cached items are read separately from the bounded source sweep. */
export function startHandsPolling() { setInterval(() => void refreshHands(), 30_000); }
