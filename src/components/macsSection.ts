// Settings' Macs: each other Mac Yoke runs swarms on, a line for one it can't reach, its pairing
// with Yoke's server, and Add a Mac. Read when Settings opens and every few seconds while it stays open.
import { button, h } from "../dom";
import { macsFrom, type KitchenCard, type MacLine } from "../kitchensLogic";
import { busy, machineLine, type Action, type Machine, type MachineRows } from "../machinesLogic";
import { workerSetup, workerSetupShown } from "./workerSetup";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const EVERY_MS = 10_000;
/** While a Mac is pairing, its row follows each step. */
const PAIRING_MS = 2_000;

const COMMAND: Record<Action, string> = { pair: "machine_pair", update: "machine_update", unpair: "machine_unpair" };
const CONTROL: Record<Action, string> = { pair: "mac-pair", update: "mac-update", unpair: "mac-unpair" };

function line(m: MacLine, machine: Machine | undefined, available: boolean, act: (a: Action, host: string) => void): HTMLElement {
  const pairing = machineLine(m.host, machine, available);
  return h(
    "li",
    {},
    h("strong", {}, m.host),
    // The cause and Try again are on the project's own banner; here, only that it can't be reached.
    m.problem === null ? null : h("p", { class: "error" }, `Can't reach ${m.host}`),
    pairing.text === null ? null : h("p", { class: `mac-pairing ${pairing.tone}`, role: "status" }, pairing.text),
    pairing.action === null ? null : button(pairing.action.label, () => act(pairing.action!.kind, m.host), `btn ${CONTROL[pairing.action.kind]}`),
  );
}

/** The section, and a stop for its reads (Settings calls it when it closes). */
export function macsSection(call: Call): { element: HTMLElement; stop: () => void } {
  const list = h("ul", { class: "macs" });
  let adding = false;
  const steps = h("div", { id: "mac-setup" }, workerSetup());
  steps.hidden = true;
  const add = button("Add a Mac", () => {
    adding = !adding;
    steps.hidden = !adding;
    add.setAttribute("aria-expanded", String(adding));
    if (adding) workerSetupShown();
  }, "btn");
  add.setAttribute("aria-expanded", "false");
  add.setAttribute("aria-controls", "mac-setup");
  let shown = "";
  let reading = false;
  let stopped = false;
  let soon: ReturnType<typeof setTimeout> | null = null;
  let actionError: string | null = null;
  const show = (next: string, rows: HTMLElement[]) => {
    // An unchanged read leaves the list as it is, keeping hover and focus.
    if (next === shown) return;
    shown = next;
    list.replaceChildren(...rows);
  };
  const read = async () => {
    // Over SSH a read can outlast the interval: one at a time, so an old answer never lands last.
    if (reading || stopped) return;
    reading = true;
    try {
      const [cards, rows] = await Promise.all([
        call<KitchenCard[]>("kitchens_overview"),
        // A Yoke that can't read pairings still lists its Macs.
        call<MachineRows>("machine_state").catch((): MachineRows => ({ available: false, machines: [] })),
      ]);
      const macs = macsFrom(cards);
      // A paired Mac stays listed after its last project leaves it, so it can still be unpaired.
      for (const m of rows.machines) if (!macs.some((x) => x.host === m.host)) macs.push({ host: m.host, problem: null });
      macs.sort((a, b) => a.host.localeCompare(b.host));
      const byHost = new Map(rows.machines.map((m) => [m.host, m]));
      const items = macs.map((m) => line(m, byHost.get(m.host), rows.available, act));
      if (actionError) items.push(h("li", { class: "error mac-action-error", role: "alert" }, actionError));
      if (!stopped) show(JSON.stringify([macs, rows, actionError]), items);
      if (busy(rows) && !stopped && soon === null) soon = setTimeout(() => { soon = null; void read(); }, PAIRING_MS);
    } catch {
      // No old rows under a failed read: they may no longer be true.
      if (!stopped) show("failed", [h("li", { class: "muted", role: "status" }, "Couldn't check the other Macs")]);
    } finally {
      reading = false;
    }
  };
  const act = async (a: Action, host: string) => {
    actionError = null;
    try {
      await call(COMMAND[a], { host });
    } catch (e) {
      actionError = (e as { message?: string })?.message ?? "That didn't work.";
    }
    void read();
  };
  void read();
  const timer = setInterval(() => void read(), EVERY_MS);
  return {
    element: h("section", { class: "macs-section" }, h("h2", {}, "Macs"), list, add, steps),
    stop: () => {
      stopped = true;
      clearInterval(timer);
      if (soon !== null) clearTimeout(soon);
    },
  };
}
