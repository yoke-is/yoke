import { settingsHelp } from "./settingsDetails";
import type { Call } from "./settings";
import { h } from "./dom";

const accounts = (n: number) => (n === 1 ? "1 other account" : `${n} other accounts`);

/**
 * Memory kept on this Mac for accounts other than the signed-in one (one deleted from the web
 * or another Mac, say). The core lists them and moves them to the Trash; this only renders and
 * asks before the move.
 */
export function otherMemory(call: Call): HTMLElement {
  const box = h("div", { class: "other-memory", "aria-live": "polite" });
  const show = (...children: (Node | string)[]) => box.replaceChildren(...children);
  const offer = (users: string[]) => {
    if (!users.length) return show();
    const ask = h("button", { type: "button" }, "Move to Trash…");
    ask.addEventListener("click", () => confirm(users));
    show(
      h("h3", {}, "Other accounts"),
      h("p", { class: "help" }, `Memory from ${accounts(users.length)} is still on this Mac.`),
      settingsHelp("It belongs to accounts other than the one signed in here, such as one deleted from the web or another Mac. Yoke never removes it on its own. Moving it to the Trash takes it out of Yoke; to undo, open its Yoke Memory folder in the Trash and drag the account's folder back into memory-accounts in Yoke's data folder."),
      h("div", { class: "row" }, ask),
    );
  };
  const confirm = (users: string[]) => {
    const go = h("button", { type: "button", class: "danger" }, "Move to Trash");
    const cancel = h("button", { type: "button", class: "link" }, "Cancel");
    cancel.addEventListener("click", () => offer(users));
    go.addEventListener("click", () => {
      go.disabled = cancel.disabled = true;
      void call<number>("memory_trash_others", { users })
        .then((moved) => {
          show(h("h3", {}, "Other accounts"), h("p", { class: "help" }, moved ? `Moved Memory from ${accounts(moved)} to the Trash.` : "Nothing to move: that Memory is no longer on this Mac."));
        })
        .catch((e: { message?: string }) => {
          // What's left is offered again under the reason, so the person can retry.
          const why = h("p", { class: "help" }, e?.message ?? "Yoke couldn't move it to the Trash.");
          void call<string[] | null>("memory_others").then((left) => {
            offer(Array.isArray(left) ? left : []);
            box.append(why);
          }, () => show(why));
        });
    });
    show(h("h3", {}, "Other accounts"), h("p", {}, `Move Memory from ${accounts(users.length)} to the Trash?`), h("div", { class: "row" }, go, " ", cancel));
  };
  void call<string[] | null>("memory_others").then((users) => offer(Array.isArray(users) ? users : []), () => show());
  return box;
}
