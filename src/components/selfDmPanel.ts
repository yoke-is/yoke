// The person's notes to themselves, beside any project. Nothing here is sent, so there is no
// delivery to show and nothing to mark read.
import { NotebookPen } from "lucide";
import { render } from "../app";
import { button, h } from "../dom";
import { addNote, closeSelf, deleteNotes, selfDeleted, selfNotes, selfOpen, selfReadError, undeleteNotes, type SelfNote } from "../selfDm";
import { TO_SELF } from "../sendDm";
import { sendKeyHint, sendsNow } from "../sendKey";
import { sidePanel } from "./sidePanel";
import { syncTo } from "./toRow";

export const ON_THIS_MAC = "Notes to yourself stay in a file on this Mac. Nothing is sent, and Yoke shows them to no one else and no agent.";

interface Drawn {
  panel: HTMLElement;
  list: HTMLElement;
  box: HTMLTextAreaElement;
  forget: HTMLButtonElement;
  error: HTMLElement;
  /** Why the last save, delete or Undo failed. */
  failed: string | null;
  /** What the list was built from. */
  of: string;
}
/** One panel an account, kept while closed with the words typed in it. */
const drawn = new Map<string, Drawn>();

function make(account: string): Drawn {
  const box = h("textarea", { class: "dm-box self-dm-box", rows: "3", placeholder: "Write a note to yourself", "aria-label": "Note to yourself" }) as HTMLTextAreaElement;
  const error = h("p", { class: "dm-error", role: "alert" });
  let busy = false;
  const run = (what: () => Promise<string | null>) => {
    if (busy) return;
    busy = true;
    d.failed = null;
    void what().then((e) => {
      busy = false;
      d.failed = e;
      render();
    });
  };
  const save = () => {
    const text = box.value.trim();
    if (!text) return;
    run(async () => {
      const e = await addNote(account, text);
      // Words typed while it was being saved stay.
      if (!e && box.value.trim() === text) box.value = "";
      return e;
    });
  };
  const list = h("ol", { class: "dm-lines", "aria-live": "polite" });
  list.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest(".dm-undo")) run(() => undeleteNotes(account));
  });
  const forget = button("Delete notes", () => run(() => deleteNotes(account)), "link dm-forget");
  forget.title = "Delete all your notes to yourself from this Mac";
  box.addEventListener("keydown", (e) => {
    if (sendsNow(e)) {
      e.preventDefault();
      save();
    }
  });
  const form = h("div", { class: "dm-compose" },
    h("p", { class: "note dm-notice" }, ON_THIS_MAC), box, sendKeyHint("save"),
    h("div", { class: "dm-actions" }, forget, error, button("Save", save, "btn primary self-dm-save")));
  const panel = sidePanel({ name: "self-dm", label: "Notes to yourself", kicker: "Only on this Mac", icon: NotebookPen, title: "Yourself", onClose: () => { closeSelf(); render(); } }, list, form);
  panel.classList.add("dm-panel", "self-dm-panel");
  const d: Drawn = { panel, list, box, forget, error, failed: null, of: "" };
  return d;
}

function line(n: SelfNote): HTMLElement {
  return h("li", { class: "dm-line mine" },
    h("div", { class: "dm-who muted" }, new Date(n.when).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })),
    h("div", { class: "dm-text" }, n.text));
}

/** `account`'s open notes to themselves; none for anyone else signed in. `early` goes in the box, before
 *  any words there. */
export function selfDmPanel(account: string | null, early?: string): HTMLElement | null {
  if (!account || selfOpen() !== account) return null;
  let d = drawn.get(account);
  if (!d) drawn.set(account, (d = make(account)));
  const { list, panel, box } = d;
  if (early) box.value = box.value.trim() ? `${early}\n\n${box.value}` : early;
  const notes = selfNotes(account);
  const gone = selfDeleted(account);
  const error = d.failed ?? selfReadError();
  const of = JSON.stringify([notes, gone, !!error]);
  if (of !== d.of) {
    d.of = of;
    list.replaceChildren(
      ...(gone ? [h("li", { class: "note dm-deleted", role: "status" }, "Deleted your notes. ", button("Undo", () => {}, "link dm-undo"))] : []),
      ...(notes ?? []).map(line),
      ...(notes?.length || gone || (!notes && error) ? [] : [h("li", { class: "note" }, notes ? "No notes yet." : "Loading…")]));
    queueMicrotask(() => {
      const body = list.parentElement;
      if (body) body.scrollTop = body.scrollHeight;
    });
  }
  d.forget.hidden = !notes?.length;
  d.error.textContent = error ?? "";
  d.error.hidden = !error;
  syncTo(panel, TO_SELF);
  return panel;
}
