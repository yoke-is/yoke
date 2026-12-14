import { button, h } from "../dom";
import { closeX } from "./closeX";
import illustration from "../assets/emergency-stop.svg";
import "./emergencyStop.css";

let dismiss: (() => void) | null = null;

/** Close a stale confirmation when the keyboard or another device has already stopped work. */
export function dismissEmergencyStop() { dismiss?.(); }

/** The click path asks once; the native modal keeps focus and blocks the background. */
export function confirmEmergencyStop(onStop: () => void) {
  if (dismiss) return;
  const dialog = h("dialog", { class: "emergency-stop", "aria-labelledby": "emergency-stop-title", "aria-describedby": "emergency-stop-description" });
  let finished = false;
  const finish = (confirmed: boolean) => {
    if (finished) return;
    finished = true;
    dialog.close();
    dialog.remove();
    dismiss = null;
    document.querySelector<HTMLButtonElement>(".stop-act")?.focus();
    if (confirmed) onStop();
  };
  dismiss = () => finish(false);
  const cancel = button("Cancel", () => finish(false), "emergency-stop-cancel");
  cancel.autofocus = true;
  const confirm = button("Stop everything", () => finish(true), "emergency-stop-confirm");
  dialog.append(h("section", { class: "emergency-stop-card" },
    closeX(() => finish(false)),
    h("img", { src: illustration, alt: "", "aria-hidden": "true", draggable: "false" }),
    h("h2", { id: "emergency-stop-title" }, "Emergency stop"),
    h("p", { id: "emergency-stop-description" }, "This stops all work all agents are doing."),
    h("div", { class: "emergency-stop-actions" }, cancel, confirm),
  ));
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const controls = [...dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const edge = event.shiftKey ? controls[0] : controls.at(-1);
    if (document.activeElement !== edge) return;
    event.preventDefault();
    (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
  });
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); finish(false); });
  dialog.addEventListener("close", () => finish(false));
  dialog.addEventListener("click", (event) => { if (event.target === dialog) finish(false); });
  document.body.append(dialog);
  dialog.showModal();
  cancel.focus();
}
