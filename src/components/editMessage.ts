import { button, focusAgain, h } from "../dom";
import { closeX } from "./closeX";
import { toast } from "./toast";
import "./editMessage.css";

/** Ask for a sent message's new words. `save` answers why they weren't saved, and the box then stays
 *  open with them in it. `unfinished`: they are
 *  already in some of the sends of it but not all, so they can be saved as they are. `from`: where focus goes back to. */
export function editMessageDialog(o: { words: string; carries: boolean; unfinished?: boolean; from: HTMLElement | null; save: (words: string) => Promise<string | null> }): void {
  if (document.querySelector("dialog.edit-message")) return;
  const dialog = h("dialog", { class: "edit-message", "aria-labelledby": "edit-message-title", "aria-describedby": "edit-message-detail" });
  const box = h("textarea", { rows: "6", "aria-label": "Message" }) as HTMLTextAreaElement;
  box.value = o.words;
  const out = h("p", { class: "edit-message-error", role: "alert" });
  let saving = false, finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (dialog.open) dialog.close();
    dialog.remove();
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
    if (failed === null) return finish();
    // Closed while it was being saved: say so where the person is now.
    if (finished) return toast(failed);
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
      h("p", { id: "edit-message-detail" }, `Everyone in the project sees the new words, marked as edited, and the agent it went to is told.${o.carries ? " Its files stay as they are." : ""}`),
      out,
      h("div", { class: "edit-message-actions" }, cancel, yes)),
  );
  dialog.addEventListener("close", finish);
  ready();
  document.body.append(dialog);
  dialog.showModal();
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
}
