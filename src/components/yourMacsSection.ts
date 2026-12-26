// Settings' Paired Macs: each Mac the person paired with Yoke's server, online or when it was last
// seen, with Pair for this Mac when it isn't paired and Unpair on its own row. Read when Settings
// opens and every few seconds while it stays open.
import { button, h } from "../dom";
import { plainSentence } from "../logic";
import { offersPair, yourMacRows, type NodeMac } from "../yourMacsLogic";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const EVERY_MS = 10_000;

/** The section, and a stop for its reads (Settings calls it when it closes). */
export function yourMacsSection(call: Call, now: () => number = Date.now): { element: HTMLElement; stop: () => void } {
  const list = h("ul", { class: "your-macs" });
  const note = h("p", { class: "your-macs-note", role: "status" });
  const failure = h("p", { class: "error your-macs-error", role: "alert" });
  failure.hidden = true;
  const pair = button("Pair this Mac", () => void act("node_pair"), "btn your-macs-pair");
  pair.hidden = true;
  let macs: NodeMac[] | null = null;
  let readError: string | null = null;
  let actionError: string | null = null;
  let pending: "node_pair" | "node_unpair" | null = null;
  // The pending action ended, and the list is being read again.
  let updating = false;
  let stopped = false;
  let reading: Promise<void> | null = null;
  let shown = "";

  const draw = () => {
    const rows = macs === null ? [] : yourMacRows(macs, now());
    const key = JSON.stringify([macs === null, rows, readError, actionError, pending, updating]);
    if (key === shown) return;
    shown = key;
    list.replaceChildren(
      ...rows.map((r) => {
        let unpair: HTMLButtonElement | null = null;
        if (r.thisMac) {
          unpair = button(pending === "node_unpair" ? "Unpairing…" : "Unpair", () => void act("node_unpair"), "btn your-macs-unpair");
          unpair.disabled = pending !== null;
        }
        return h(
          "li",
          {},
          h("strong", {}, r.name),
          r.thisMac ? h("span", { class: "your-macs-this" }, "This Mac") : null,
          h("p", { class: `your-macs-status ${r.tone}` }, r.status),
          unpair,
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
    try {
      macs = await call<NodeMac[]>("node_macs");
      readError = null;
    } catch (e) {
      macs = null;
      readError = plainSentence(call, e, { from: "Yoke's server", failed: "Yoke couldn't read your list of Macs." });
    }
    if (!stopped) draw();
  };
  /** One read at a time: the one under way, or a new one. */
  const read = () => (reading ??= readOnce().finally(() => { reading = null; }));
  /** A read begun from now on: one already under way may answer with what was true before. */
  const readAgain = async () => {
    while (reading) await reading;
    if (!stopped) await read();
  };

  const act = async (cmd: "node_pair" | "node_unpair") => {
    if (pending !== null) return;
    pending = cmd;
    actionError = null;
    draw();
    try {
      await call(cmd);
    } catch (e) {
      actionError = plainSentence(call, e, { from: "This Mac's Yoke node", failed: `Yoke couldn't ${cmd === "node_pair" ? "pair" : "unpair"} this Mac.` });
    }
    // The list still shows how things were, and even a refused action may have changed them, so
    // its buttons wait for a new read.
    updating = true;
    if (!stopped) draw();
    await readAgain();
    pending = null;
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
      h("p", { class: "help" }, "Each Mac paired with your Yoke account, and whether it's connected to Yoke's server now. Pairing asks for Touch ID or your password. A paired Mac keeps receiving the projects it hosts on Yoke's server, and can send what its agents write in them and which tasks they're on, until you unpair it: even while Yoke is closed, after you sign out, or after Remove this Mac. Stop everything pauses it. Unpairing keeps what it already saved."),
      list,
      note,
      failure,
      pair,
    ),
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
