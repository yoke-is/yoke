// A question that needs a yes before something can't be taken back, asked in a centered modal.
// Escape, Cancel, the close button and a click outside all answer no. Focus goes back to
// the control that asked, or to its redrawn copy when the page re-rendered meanwhile.
import { button, focusAgain, h } from "../dom";
import { closeX } from "./closeX";
import "./confirmDialog.css";

/** `look` names the dialog's classes (`look`, `look-card`, `look-yes`…), so a question styled
 *  its own way, with its own `art` above the title, can ask alongside a plain one.
 *  With no `yes` there is nothing to agree to: it only says why, with Close.
 *  Returns what answers no from outside, or nothing when that kind of question is already up;
 *  once the question is answered, it does nothing. */
export function confirmDialog(o: { title: string; detail?: string | string[]; yes?: string; from: HTMLElement | null; act?: () => void; look?: string; art?: string }): (() => void) | undefined {
  const look = o.look ?? "confirm-dialog";
  // A dialog something else took off the page no longer counts as asking.
  if (document.querySelector(`dialog.${look}`)) return;
  const dialog = h("dialog", { class: look, "aria-labelledby": `${look}-title` });
  const detail = [o.detail ?? []].flat();
  if (detail.length) dialog.setAttribute("aria-describedby", `${look}-detail`);
  let finished = false;
  const finish = (go: boolean) => {
    if (finished) return;
    finished = true;
    if (dialog.open) dialog.close();
    dialog.remove();
    if (o.from) focusAgain(o.from);
    if (go) o.act?.();
  };
  const cancel = button(o.yes ? "Cancel" : "Close", () => finish(false), `${look}-cancel`);
  const yes = o.yes ? button(o.yes, () => finish(true), `${look}-yes danger`) : null;
  dialog.append(
    h(
      "section",
      { class: `${look}-card` },
      closeX(() => finish(false)),
      o.art ? h("img", { src: o.art, alt: "", "aria-hidden": "true", draggable: "false" }) : null,
      h("h2", { id: `${look}-title` }, o.title),
      // One paragraph is the description itself; several are described together.
      detail.length > 1
        ? h("div", { id: `${look}-detail` }, ...detail.map((d) => h("p", {}, d)))
        : detail.length ? h("p", { id: `${look}-detail` }, detail[0]) : null,
      h("div", { class: `${look}-actions` }, cancel, yes),
    ),
  );
  // Tab and Shift-Tab go round the dialog's buttons instead of leaving it.
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const controls = [...dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const edge = event.shiftKey ? controls[0] : controls.at(-1);
    if (document.activeElement !== edge) return;
    event.preventDefault();
    (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    finish(false);
  });
  dialog.addEventListener("close", () => finish(false));
  // Only a press that starts and ends outside the card closes it, not a text selection dragged out.
  let pressedOutside = false;
  dialog.addEventListener("pointerdown", (event) => {
    pressedOutside = event.target === dialog;
  });
  dialog.addEventListener("pointerup", (event) => {
    pressedOutside &&= event.target === dialog;
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog && pressedOutside) finish(false);
    pressedOutside = false;
  });
  document.body.append(dialog);
  dialog.showModal();
  cancel.focus();
  return () => finish(false);
}
