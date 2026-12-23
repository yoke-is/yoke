// Asks a signed-in person whose account has no name for one when they open Projects. Asking is
// optional: Not now, or a lookup or save that fails, leaves everything working as it was.

import { button, h } from "../dom";
import { usableName } from "../joinNameLogic";
import { failure } from "./accountLogic";

export interface NameAskDeps {
  /** The account Yoke's server says has no name people can see; null when it has one. */
  needed(): Promise<string | null>;
  /** Keep `name` on `account`, and answer it as kept; rejects with the words to show. */
  save(account: string, name: string): Promise<string>;
  kept(account: string, name: string): void;
}

export interface NameAsk {
  /** `account` is signed in with their projects on screen; null while that isn't so. */
  see(account: string | null): void;
  /** They left Projects: the next time they open it may ask again. */
  leave(): void;
  /** Someone is signing in or out: what was asked of the account before is over. */
  forget(): void;
}

export function createNameAsk(d: NameAskDeps): NameAsk {
  /** Bumped when a visit to Projects ends, so a late answer can't ask. */
  let visit = 0;
  let looked = false;
  /** Whose projects are on screen now. */
  let shown: string | null = null;
  /** Saves under way: the server may still say there is no name, so nothing is looked up. */
  let saving = 0;
  let close: (() => void) | null = null;

  const leave = () => {
    visit++;
    looked = false;
  };

  function open(account: string) {
    const sheet = nameSheet(
      async (name) => {
        saving++;
        try {
          d.kept(account, await d.save(account, name));
        } finally {
          saving--;
        }
      },
      () => {
        if (close === sheet.close) close = null;
      },
    );
    close = sheet.close;
    sheet.show();
  }

  return {
    see(account) {
      shown = account;
      if (!account || looked || saving || close) return;
      looked = true;
      const at = visit;
      d.needed().then(
        (nameless) => {
          if (at !== visit || nameless !== account) return;
          if (shown === account) open(account);
          // The Mac went offline meanwhile, say: look again once their projects are back.
          else looked = false;
        },
        () => {},
      );
    },
    leave,
    forget() {
      leave();
      close?.();
    },
  };
}

/** The question itself. It can be closed even while a save is under way, since Stop is behind it. */
function nameSheet(save: (name: string) => Promise<void>, closed: () => void) {
  const name = h("input", { type: "text", name: "name", maxlength: "40", autocomplete: "name", autocapitalize: "words", enterkeyhint: "done", placeholder: "Your name" });
  const error = h("p", { class: "error", role: "alert", hidden: "" });
  const go = h("button", { type: "submit", class: "action" }, "Save");
  const later = button("Not now", () => close(), "name-later");
  const form = h(
    "form",
    {},
    h("h2", { id: "name-title" }, "Add your name"),
    h("p", { id: "name-detail" }, "Your account has no name, so people in projects you join can't tell who you are."),
    h("label", {}, h("span", {}, "Name"), name),
    error,
    h("div", { class: "name-actions" }, later, go),
  );
  const dialog = h("dialog", { class: "name-ask", "aria-labelledby": "name-title", "aria-describedby": "name-detail" }, form);
  let busy = false;

  const close = () => {
    if (!dialog.isConnected) return;
    dialog.close();
    dialog.remove();
    closed();
  };
  const show = (words: string) => {
    error.textContent = words;
    error.hidden = false;
  };
  const wait = (on: boolean) => {
    busy = go.disabled = name.readOnly = on;
    go.textContent = on ? "Saving…" : "Save";
    later.textContent = on ? "Close" : "Not now";
  };
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    const typed = name.value.trim().replace(/\s+/g, " ");
    if (!typed) return show("Enter a name.");
    if (!usableName(typed)) return show("Enter your name, not an email address: people see it.");
    error.hidden = true;
    wait(true);
    try {
      await save(typed);
      close();
    } catch (e) {
      wait(false);
      show(failure(e, "Yoke couldn't save that. Try again."));
    }
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  return {
    close,
    show() {
      document.body.append(dialog);
      dialog.showModal();
      name.focus();
    },
  };
}
