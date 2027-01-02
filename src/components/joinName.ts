// Before an invite lets someone in, their account needs a name the project's people can see:
// without one the host sees "Someone with no name" and can't tell who joined.
import { render } from "../app";
import { button, h } from "../dom";
import { closeX } from "./closeX";
import { dismissible, typedIn } from "./dismiss";
import { usableName } from "../joinNameLogic";
import "./confirmDialog.css";

let closeOpen: (() => void) | null = null;

/** The dialog's words: before a join by default, or for someone already in a project. */
export interface NameWords {
  title: string;
  detail: string;
  save: string;
  cancel: string;
  /** Nobody pressed anything to open it, so the keyboard stays out of the name field: a letter
   *  meant for a message would be part of the name, and Enter would save it. */
  unasked?: true;
}

const SEEN_BY = "Everyone in the project sees it, and so does everyone in the projects you are in, now or later. You can change it in Edit profile.";
const JOINING: NameWords = { title: "Add your name to join", detail: SEEN_BY, save: "Save and join", cancel: "Cancel" };
/** For someone already in a shared project whose account has no name. */
export const ALREADY_IN: NameWords = { title: "Add your name", detail: `Until you do, others in this project can't tell who you are. ${SEEN_BY}`, save: "Save", cancel: "Not now", unasked: true };

/** Whether the dialog is open. */
export const askingName = () => !!closeOpen;

/** Asks for a name in a centered modal and hands it to `save`, which keeps it on the account and
 *  answers null, or the words to show when it couldn't. Resolves true once saved, false when the
 *  person closes it; nothing is joined until then. */
export function askJoinName(save: (name: string) => Promise<string | null>, words: NameWords = JOINING): Promise<boolean> {
  // One at a time: an earlier one still open answers that nothing was saved.
  closeOpen?.();
  return new Promise((resolve) => {
    const dialog = h("dialog", { class: "join-name", tabindex: "-1", "aria-labelledby": "join-name-title", "aria-describedby": "join-name-detail" });
    const name = h("input", { type: "text", name: "name", maxlength: "40", autocomplete: "name", placeholder: "Your name" });
    const error = h("p", { class: "error", role: "alert", hidden: "" });
    const cancel = button(words.cancel, () => finish(false), "join-name-cancel");
    const go = h("button", { type: "submit", class: "join-name-save" }, words.save);
    let finished = false;
    let saving = false;
    const finish = (saved: boolean, replaced = false) => {
      if (finished || (saving && !saved && !replaced)) return;
      finished = true;
      closeOpen = null;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(saved);
      // What waited for this dialog, such as What's new, can show now. Drawn once the answer has
      // been taken, so a Join that was closed reads Join again.
      setTimeout(() => render());
    };
    const form = h(
      "form",
      { class: "join-name-card" },
      closeX(() => finish(false)),
      h("h2", { id: "join-name-title" }, words.title),
      h("p", { id: "join-name-detail" }, words.detail),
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
      go.textContent = words.save;
      show(refused);
    });
    dismissible(dialog, { close: () => finish(false), unsaved: () => !saving && typedIn(dialog) });
    closeOpen = () => finish(false, true);
    dialog.append(form);
    document.body.append(dialog);
    dialog.showModal();
    (words.unasked ? dialog : name).focus();
  });
}
