import { button, focusAgain, h } from "../dom";
import { closeX } from "./closeX";
import { toast } from "./toast";
import { andList } from "../addAgent";
import type { EditPause } from "../chat";
import "./editMessage.css";

/** Ask for a sent message's new words. `save` answers why they weren't saved, and the box then stays
 *  open with them in it. `unfinished`: they are already in some of the sends of it but not all, so they
 *  can be saved as they are. `from`: where focus goes back to. `pause`: the agents at work on the
 *  message, held from when the box opens until it closes and nothing is being saved any more. */
export function editMessageDialog(o: { words: string; carries: boolean; unfinished?: boolean; from: HTMLElement | null; pause: EditPause; save: (words: string) => Promise<string | null> }): void {
  if (document.querySelector("dialog.edit-message")) return;
  const dialog = h("dialog", { class: "edit-message", "aria-labelledby": "edit-message-title", "aria-describedby": "edit-message-detail" });
  const box = h("textarea", { rows: "6", "aria-label": "Message" }) as HTMLTextAreaElement;
  box.value = o.words;
  const out = h("p", { class: "edit-message-error", role: "alert" });
  const held = h("p", { class: "edit-message-held", role: "status" });
  let saving = false, finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (dialog.open) dialog.close();
    dialog.remove();
    // Words still on their way reach an agent before it is told to go on.
    if (!saving) void o.pause.end();
    if (o.from) focusAgain(o.from);
  };
  const cancel = button("Cancel", finish);
  const yes = button("Save", () => void save(), "edit-message-save");
  const ready = () => { yes.disabled = saving || !box.value.trim() || (!o.unfinished && box.value.trim() === o.words.trim()); };
  const save = async () => {
    ready();
    if (yes.disabled) return;
    saving = box.readOnly = true;
    ready();
    out.textContent = "";
    const failed = await o.save(box.value.trim());
    saving = box.readOnly = false;
    if (finished) {
      void o.pause.end();
      // Closed while it was being saved: say so where the person is now.
      if (failed !== null) toast(failed);
      return;
    }
    if (failed === null) return finish();
    out.textContent = failed;
    ready();
  };
  box.addEventListener("input", ready);
  box.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.isComposing) return;
    e.preventDefault();
    void save();
  });
  dialog.append(
    h("section", { class: "edit-message-card" },
      closeX(finish),
      h("h2", { id: "edit-message-title" }, "Edit message"),
      box,
      held,
      h("p", { id: "edit-message-detail" }, `Everyone in the project sees the new words, marked as edited, and the agent it went to is told.${o.carries ? " Its files stay as they are." : ""}`),
      out,
      h("div", { class: "edit-message-actions" }, cancel, yes)),
  );
  dialog.addEventListener("close", finish);
  ready();
  document.body.append(dialog);
  dialog.showModal();
  box.focus();
  o.pause.start((names) => {
    held.textContent = names.length ? `${andList(names)} ${names.length > 1 ? "are paused while you edit, and go" : "is paused while you edit, and goes"} on when you save or cancel.` : "";
  });
  box.setSelectionRange(box.value.length, box.value.length);
}
