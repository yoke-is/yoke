// A question that needs a yes before something can't be taken back, asked in a centered modal.
// Escape, Cancel, the close button and a click outside all answer no. Focus goes back to
// the control that asked, or to its redrawn copy when the page re-rendered meanwhile.
import { button, focusAgain, h } from "../dom";
import { closeX } from "./closeX";
import "./confirmDialog.css";

let asking: HTMLDialogElement | null = null;

export function confirmDialog(o: { title: string; detail: string; yes: string; from: HTMLElement; act: () => void }) {
  // A dialog something else took off the page no longer counts as asking.
  if (asking?.isConnected) return;
  const dialog = h("dialog", { class: "confirm-dialog", "aria-labelledby": "confirm-dialog-title" });
  if (o.detail) dialog.setAttribute("aria-describedby", "confirm-dialog-detail");
  asking = dialog;
  let finished = false;
  const finish = (go: boolean) => {
    if (finished) return;
    finished = true;
    if (dialog.open) dialog.close();
    dialog.remove();
    asking = null;
    focusAgain(o.from);
    if (go) o.act();
  };
  const cancel = button("Cancel", () => finish(false), "confirm-dialog-cancel");
  const yes = button(o.yes, () => finish(true), "confirm-dialog-yes danger");
  dialog.append(
    h(
      "section",
      { class: "confirm-dialog-card" },
      closeX(() => finish(false)),
      h("h2", { id: "confirm-dialog-title" }, o.title),
      o.detail ? h("p", { id: "confirm-dialog-detail" }, o.detail) : null,
      h("div", { class: "confirm-dialog-actions" }, cancel, yes),
    ),
  );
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
}
