// What blocks a card, opened from its Blocked button. Escape, the X and a press outside close it,
// and focus goes back to the button, or to its redrawn copy.
import { focusAgain, h } from "../dom";
import { closeX } from "./closeX";
import { modal } from "./modal";
import { rereadPrPills } from "./prPill";

/** What it shows, and that markup as first drawn: a pull request's state loads into it later, so
 *  what is on the page can't tell whether a redraw says anything new. */
export interface BlockedDetail {
  el: HTMLElement;
  drawn: string;
}

export interface BlockedDialog {
  /** Show `detail` in place of what it shows. The same words stay put, so a redraw doesn't take
   *  away text being read or selected; focus stays on the control that takes its control's place. */
  show(detail: BlockedDetail): void;
  close(): void;
}

export function blockedDialog(o: { title: string; detail: BlockedDetail; from: HTMLElement; closed: () => void }): BlockedDialog {
  let detail = o.detail;
  let done = false;
  const close = () => {
    if (done) return;
    done = true;
    release(false);
    if (el.open) el.close();
    el.remove();
    focusAgain(o.from);
    o.closed();
  };
  const x = closeX(close);
  const el = h("dialog", { class: "blocked-dialog", "aria-labelledby": "blocked-dialog-title" },
    h("section", { class: "blocked-dialog-card" }, x, h("h2", { id: "blocked-dialog-title" }, o.title), detail.el));
  const release = modal(el, { escape: close });
  el.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  // A press that starts outside the card, not a text selection dragged out of it.
  el.addEventListener("pointerdown", (e) => { if (e.target === el) close(); });
  document.body.append(el);
  el.showModal();
  x.focus();
  const controls = (of: HTMLElement) => [...of.querySelectorAll<HTMLElement>("button, a, [tabindex]")];
  return {
    show(next) {
      // The pull requests it keeps may have merged or closed since.
      if (detail.drawn === next.drawn) return rereadPrPills(detail.el);
      const at = controls(detail.el).indexOf(document.activeElement as HTMLElement);
      detail.el.replaceWith(next.el);
      detail = next;
      if (at < 0) return;
      controls(next.el)[at]?.focus();
      // None there now, or one that can't take focus.
      if (!next.el.contains(document.activeElement)) x.focus();
    },
    close,
  };
}
