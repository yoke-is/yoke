// Settings' Macs: each other Mac Yoke runs swarms on, a line for one it can't reach, its pairing
// with Yoke's node, and Add a Mac. Read when Settings opens and every few seconds while it stays open.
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

interface Row {
  machine: Machine | undefined;
  /** Whether a project of the person's runs there. */
  ours: boolean;
  /** An action on it is under way. */
  pending: boolean;
  /** Why the last action on it was refused. */
  error: string | null;
}

function line(m: MacLine, row: Row, available: boolean, act: (a: Action, host: string) => void): HTMLElement {
  const pairing = machineLine(m.host, row.machine, available, row.ours);
  let control: HTMLButtonElement | null = null;
  if (pairing.action) {
    const kind = pairing.action.kind;
    control = button(pairing.action.label, () => act(kind, m.host), `btn ${CONTROL[kind]}`);
    control.disabled = row.pending;
  }
  return h(
    "li",
    {},
    h("strong", {}, m.host),
    // The cause and Try again are on the project's own banner; here, only that it can't be reached.
    m.problem === null ? null : h("p", { class: "error" }, `Can't reach ${m.host}`),
    pairing.text === null ? null : h("p", { class: `mac-pairing ${pairing.tone}`, role: "status" }, pairing.text),
    row.error === null ? null : h("p", { class: "error mac-action-error", role: "alert" }, row.error),
    control,
  );
}

/** Asked for before Settings drew the section: it draws with Add a Mac open. */
let addAsked = false;
let openShown: (() => void) | null = null;

/** Opens Add a Mac's steps: in the section Settings shows, or else in the next one it draws. */
export function openAddMac(): void {
  addAsked = true;
  openShown?.();
}

/** The section, and a stop for its reads (Settings calls it when it closes). */
export function macsSection(call: Call): { element: HTMLElement; stop: () => void } {
  const list = h("ul", { class: "macs" });
  let adding = false;
  const steps = h("div", { id: "mac-setup" }, workerSetup());
  steps.hidden = true;
  const toggle = () => {
    adding = !adding;
    steps.hidden = !adding;
    add.setAttribute("aria-expanded", String(adding));
    if (adding) workerSetupShown();
  };
  const add = button("Add a Mac", toggle, "btn");
  add.setAttribute("aria-expanded", "false");
  add.setAttribute("aria-controls", "mac-setup");
  const opener = () => {
    addAsked = false;
    if (!adding) toggle();
  };
  openShown = opener;
  if (addAsked) opener();
  let shown = "";
  let reading = false;
  let stopped = false;
  let soon: ReturnType<typeof setTimeout> | null = null;
  // A read asked for while one is on its way runs once that one ends, so it sees what changed.
  let again = false;
  // The last pairings read, kept when a read of them fails so a paired Mac never looks unpaired.
  let rows: MachineRows = { available: false, machines: [] };
  const pending = new Set<string>();
  const errors = new Map<string, string>();
  const show = (next: string, rows: HTMLElement[]) => {
    // An unchanged read leaves the list as it is, keeping hover and focus.
    if (next === shown) return;
    shown = next;
    list.replaceChildren(...rows);
  };
  const read = async () => {
    // Over SSH a read can outlast the interval: one at a time, so an old answer never lands last.
    if (stopped) return;
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      const [cards, fresh] = await Promise.all([
        call<KitchenCard[]>("kitchens_overview"),
        call<MachineRows>("machine_state").catch(() => null),
      ]);
      if (fresh) rows = fresh;
      const macs = macsFrom(cards);
      const ours = new Set(macs.map((m) => m.host));
      // A paired Mac stays listed after its last project leaves it, so it can still be unpaired.
      for (const m of rows.machines) if (!ours.has(m.host)) macs.push({ host: m.host, problem: null });
      macs.sort((a, b) => a.host.localeCompare(b.host));
      const byHost = new Map(rows.machines.map((m) => [m.host, m]));
      const shownRows = macs.map((m): Row => ({ machine: byHost.get(m.host), ours: ours.has(m.host), pending: pending.has(m.host), error: errors.get(m.host) ?? null }));
      const items = macs.map((m, i) => line(m, shownRows[i], rows.available, act));
      if (!stopped) show(JSON.stringify([macs, rows, shownRows]), items);
      if (busy(rows) && !stopped && soon === null) soon = setTimeout(() => { soon = null; void read(); }, PAIRING_MS);
    } catch {
      // No old rows under a failed read: they may no longer be true.
      if (!stopped) show("failed", [h("li", { class: "muted", role: "status" }, "Couldn't check the other Macs")]);
    } finally {
      reading = false;
      if (again && !stopped) {
        again = false;
        void read();
      }
    }
  };
  const act = async (a: Action, host: string) => {
    if (pending.has(host)) return;
    pending.add(host);
    errors.delete(host);
    void read();
    try {
      await call(COMMAND[a], { host });
    } catch (e) {
      errors.set(host, typeof e === "string" ? e : ((e as { message?: string })?.message ?? "That didn't work. Try again."));
    } finally {
      pending.delete(host);
    }
    void read();
  };
  void read();
  const timer = setInterval(() => void read(), EVERY_MS);
  return {
    element: h("section", { class: "macs-section" }, h("h2", {}, "Macs"), list, add, steps),
    stop: () => {
      stopped = true;
      if (openShown === opener) openShown = null;
      clearInterval(timer);
      if (soon !== null) clearTimeout(soon);
    },
  };
}
