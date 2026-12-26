// Before an invite lets someone in, their account needs a name the project's people can see:
// without one the host sees "Someone with no name" and can't tell who joined.
import { button, h } from "../dom";
import { closeX } from "./closeX";
import { dismissible, typedIn } from "./dismiss";
import { usableName } from "../joinNameLogic";
import "./confirmDialog.css";

let closeOpen: (() => void) | null = null;

/** Asks for a name in a centered modal and hands it to `save`, which keeps it on the account and
 *  answers null, or the words to show when it couldn't. Resolves true once saved, false when the
 *  person closes it; nothing is joined until then. */
export function askJoinName(save: (name: string) => Promise<string | null>): Promise<boolean> {
  // One at a time: an earlier one still open answers that nothing was saved.
  closeOpen?.();
  return new Promise((resolve) => {
    const dialog = h("dialog", { class: "join-name", "aria-labelledby": "join-name-title", "aria-describedby": "join-name-detail" });
    const name = h("input", { type: "text", name: "name", maxlength: "40", autocomplete: "name", placeholder: "Your name" });
    const error = h("p", { class: "error", role: "alert", hidden: "" });
    const cancel = button("Cancel", () => finish(false), "join-name-cancel");
    const go = h("button", { type: "submit", class: "join-name-save" }, "Save and join");
    let finished = false;
    let saving = false;
    const finish = (saved: boolean, replaced = false) => {
      if (finished || (saving && !saved && !replaced)) return;
      finished = true;
      closeOpen = null;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(saved);
    };
    const form = h(
      "form",
      { class: "join-name-card" },
      closeX(() => finish(false)),
      h("h2", { id: "join-name-title" }, "Add your name to join"),
      h("p", { id: "join-name-detail" }, "Everyone in the project sees it, and so does anyone in a project you share or join later. You can change it in Edit profile."),
      h("label", { class: "join-name-field" }, h("span", {}, "Name"), name),
      error,
      h("div", { class: "join-name-actions" }, cancel, go),
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (saving) return;
      const typed = name.value.trim().replace(/\s+/g, " ");
      const show = (words: string) => {
        error.textContent = words;
        error.hidden = false;
      };
      if (!typed) return show("Enter a name.");
      if (!usableName(typed)) return show("Enter your name, not an email address: people see it.");
      saving = true;
      go.disabled = cancel.disabled = name.readOnly = true;
      go.textContent = "Saving…";
      const refused = await save(typed);
      saving = false;
      if (!refused) return finish(true);
      go.disabled = cancel.disabled = name.readOnly = false;
      go.textContent = "Save and join";
      show(refused);
    });
    dismissible(dialog, { close: () => finish(false), unsaved: () => !saving && typedIn(dialog) });
    closeOpen = () => finish(false, true);
    dialog.append(form);
    document.body.append(dialog);
    dialog.showModal();
    name.focus();
  });
}
