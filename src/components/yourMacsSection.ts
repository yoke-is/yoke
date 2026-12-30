// Settings' Paired Macs: each Mac the person paired with Yoke's server, online or when it was last
// seen, with Pair for this Mac when it isn't paired, Unpair on its own row and Remove, after a
// confirm, on each other Mac's. Read when Settings opens and every few seconds while it stays open.
import { button, h } from "../dom";
import { plainSentence } from "../logic";
import { ACCOUNT_CHANGED, offersPair, removeDetail, yourMacRows, type NodeMac } from "../yourMacsLogic";
import { confirmDialog } from "./confirmDialog";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const EVERY_MS = 10_000;

/** The section, a stop for its reads (Settings calls it when it closes), and a redraw for when the
 *  signed-in account may have changed. `who`: that account's id, whose Macs alone are shown. */
export function yourMacsSection(call: Call, now: () => number = Date.now, who: () => string | null = () => null): { element: HTMLElement; stop: () => void; redraw: () => void } {
  const list = h("ul", { class: "your-macs" });
  const note = h("p", { class: "your-macs-note", role: "status" });
  const failure = h("p", { class: "error your-macs-error", role: "alert" });
  failure.hidden = true;
  const pair = button("Pair this Mac", () => void act("node_pair"), "btn your-macs-pair");
  pair.hidden = true;
  let readMacs: NodeMac[] | null = null;
  let readFailure: string | null = null;
  let actionError: string | null = null;
  /** The account the action's error was said to. */
  let actionFor: string | null | undefined;
  let pending: "node_pair" | "node_unpair" | "node_revoke" | null = null;
  /** The Mac Remove is under way for. */
  let removing: string | null = null;
  /** A Remove failed: until the read begun after it ends, a failed read keeps the rows, as the
   *  server said nothing changed. A read already under way doesn't end it. */
  let keepOnFailure = false;
  // The pending action ended, and the list is being read again.
  let updating = false;
  let stopped = false;
  let reading: Promise<void> | null = null;
  let shown = "";
  /** Whose account the list or its error was read for. */
  let readFor: string | null | undefined;
  const mine = () => readFor === who();

  const draw = () => {
    // Another account's list, or one read before a sign-out, isn't shown: it is read again.
    const macs = mine() ? readMacs : null;
    const readError = mine() ? readFailure : null;
    if (!mine()) {
      // Nor what an action said to the account before.
      if (pending === null && actionFor !== who()) actionError = null;
      if (!reading && !stopped) void read();
    }
    const rows = macs === null ? [] : yourMacRows(macs, now());
    const key = JSON.stringify([macs === null, rows, readError, actionError, pending, removing, updating]);
    if (key === shown) return;
    shown = key;
    list.replaceChildren(
      ...rows.map((r) => {
        // Unpair on this Mac's row, Remove on another's.
        let action: HTMLButtonElement;
        if (r.thisMac) {
          action = button(pending === "node_unpair" ? "Unpairing…" : "Unpair", () => void act("node_unpair"), "btn your-macs-unpair");
          action.disabled = pending !== null;
        } else {
          // The account this row was listed for: a confirm given as it removes nothing for another.
          const account = readFor ?? null;
          const remove: HTMLButtonElement = button(removing === r.id ? "Removing…" : "Remove", () => confirmDialog({
            title: `Remove ${r.name}?`,
            detail: removeDetail(r.name),
            yes: `Remove ${r.name}`,
            from: remove,
            act: () => void act("node_revoke", { id: r.id, account }),
          }), "btn your-macs-remove");
          remove.disabled = pending !== null;
          remove.setAttribute("aria-label", `${removing === r.id ? "Removing" : "Remove"} ${r.name}`);
          action = remove;
        }
        return h(
          "li",
          {},
          h("strong", {}, r.name),
          r.thisMac ? h("span", { class: "your-macs-this" }, "This Mac") : null,
          h("p", { class: `your-macs-status ${r.tone}` }, r.status),
          action,
        );
      }),
    );
    // A failed read keeps no old rows, which may no longer be true.
    list.hidden = macs === null || macs.length === 0;
    note.textContent =
      readError !== null ? readError
      : macs === null ? "Checking your Macs…"
      : macs.length === 0 ? "No Mac is paired with your account yet."
      : "";
    note.hidden = note.textContent === "";
    note.classList.toggle("error", readError !== null);
    pair.hidden = !offersPair(macs) && pending !== "node_pair";
    pair.disabled = pending !== null;
    pair.textContent =
      pending !== "node_pair" ? "Pair this Mac"
      : updating ? "Updating your Macs…"
      : "Confirm with Touch ID or your password…";
    failure.textContent = actionError ?? "";
    failure.hidden = actionError === null;
  };

  const readOnce = async () => {
    const asked = who();
    try {
      readMacs = await call<NodeMac[]>("node_macs");
      readFailure = null;
    } catch (e) {
      // Kept only for the account they were read for.
      if (!(keepOnFailure && readFor === asked)) readMacs = null;
      readFailure = plainSentence(call, e, { from: "Yoke's server", failed: "Yoke couldn't read your list of Macs." });
    }
    readFor = asked;
  };
  /** One read at a time: the one under way, or a new one. */
  const read = (): Promise<void> => (reading ??= readOnce().finally(() => {
    reading = null;
    if (!stopped) draw();
  }));
  /** A read begun from now on: one already under way may answer with what was true before. */
  const readAgain = async () => {
    while (reading) await reading;
    if (!stopped) await read();
  };

  const act = async (cmd: "node_pair" | "node_unpair" | "node_revoke", target?: { id: string; account: string | null }) => {
    if (pending !== null) return;
    if (target && who() !== target.account) {
      // Confirmed for the account signed in before; the backend checks this too.
      actionError = ACCOUNT_CHANGED;
      actionFor = who();
      draw();
      return;
    }
    pending = cmd;
    removing = target?.id ?? null;
    actionError = null;
    draw();
    const asked = who();
    try {
      await (target ? call(cmd, { id: target.id, account: target.account }) : call(cmd));
    } catch (e) {
      // Said to the account that asked, not to one signed in since.
      if (who() === asked) {
        actionError = plainSentence(call, e, cmd === "node_revoke" ? { from: "Yoke's server", failed: "Yoke couldn't remove that Mac." } : { from: "This Mac's Yoke node", failed: `Yoke couldn't ${cmd === "node_pair" ? "pair" : "unpair"} this Mac.` });
        actionFor = asked;
      }
      keepOnFailure = target !== undefined;
    }
    // The list still shows how things were, and even a refused action may have changed them, so
    // its buttons wait for a new read.
    updating = true;
    if (!stopped) draw();
    await readAgain();
    keepOnFailure = false;
    pending = null;
    removing = null;
    updating = false;
    if (!stopped) draw();
  };

  draw();
  void read();
  const timer = setInterval(() => void read(), EVERY_MS);
  return {
    element: h(
      "section",
      { class: "your-macs-section" },
      h("h3", {}, "Macs paired with your account"),
      h("p", { class: "help" }, "Each Mac paired with your Yoke account, and whether it's connected to Yoke's server now. Pairing asks for Touch ID or your password. A paired Mac keeps receiving the projects it hosts on Yoke's server, and can send what its agents write in them and which tasks they're on, until you unpair it: even while Yoke is closed, after you sign out, or after Remove this Mac. Stop everything pauses it. Unpairing keeps what it already saved. Remove another Mac here when it's lost or you no longer use it."),
      list,
      note,
      failure,
      pair,
    ),
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    redraw: () => {
      if (!stopped) draw();
    },
  };
}
