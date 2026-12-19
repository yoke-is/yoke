// Settings' Your Macs: each Mac the person paired with Yoke's server, online or when it was last
// seen, with Pair for this Mac when it isn't paired and Unpair on its own row. Read when Settings
// opens and every few seconds while it stays open.
import { button, h } from "../dom";
import { offersPair, refusalText, yourMacRows, type NodeMac } from "../yourMacsLogic";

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
  let stopped = false;
  let reading = false;
  let again = false;
  let shown = "";

  const draw = () => {
    const rows = macs === null ? [] : yourMacRows(macs, now());
    const key = JSON.stringify([macs === null, rows, readError, actionError, pending]);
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
    pair.textContent = pending === "node_pair" ? "Confirm with Touch ID or your password…" : "Pair this Mac";
    failure.textContent = actionError ?? "";
    failure.hidden = actionError === null;
  };

  const read = async () => {
    if (stopped) return;
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      macs = await call<NodeMac[]>("node_macs");
      readError = null;
    } catch (e) {
      macs = null;
      readError = refusalText(e);
    } finally {
      reading = false;
      if (!stopped) draw();
      if (again && !stopped) {
        again = false;
        void read();
      }
    }
  };

  const act = async (cmd: "node_pair" | "node_unpair") => {
    if (pending !== null) return;
    pending = cmd;
    actionError = null;
    draw();
    try {
      await call(cmd);
    } catch (e) {
      actionError = refusalText(e);
    } finally {
      pending = null;
    }
    if (!stopped) draw();
    void read();
  };

  draw();
  void read();
  const timer = setInterval(() => void read(), EVERY_MS);
  return {
    element: h(
      "section",
      { class: "your-macs-section" },
      h("h2", {}, "Your Macs"),
      h("p", { class: "help" }, "Each Mac paired with your Yoke account, and whether it's connected to Yoke's server now. Pairing asks for Touch ID or your password."),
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
