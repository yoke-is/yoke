// Settings → Macs, the other Macs that run agents: each other Mac Yoke runs swarms on, a line for one it can't reach, its pairing
// with Yoke's node, Add a Mac and Forget this Mac. Read when Settings opens and every few seconds
// while it stays open.
import { button, h } from "../dom";
import { macsFrom, type KitchenCard, type MacLine } from "../kitchensLogic";
import { isRemoteAgent, type Project } from "../logic";
import { busy, machineLine, type Action, type Machine, type MachineRows } from "../machinesLogic";
import { workerSetup, workerSetupShown, type AddOnMac } from "./workerSetup";

/** This part's heading, which Add agents opens Settings at. */
export const OTHER_MACS = "Other Macs that run agents";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** The person's Macs as Yoke keeps them (each swarm on another Mac that isn't a project), and how
 *  to forget one. */
export interface MacRecords {
  list: () => Project[];
  /** False when it couldn't (the app has said why). */
  forget: (p: Project) => Promise<boolean>;
}

const EVERY_MS = 10_000;
/** While a Mac is pairing, its row follows each step. */
const PAIRING_MS = 2_000;

/** Add a Mac asked for from elsewhere (Add agents): open its setup when the section is next built or now. */
let setupWanted = false;
let expandSetup: (() => void) | null = null;
export function openMacSetup(): void {
  setupWanted = true;
  expandSetup?.();
}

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
  /** The swarms Yoke keeps for it as one of the person's Macs, which Forget this Mac removes. */
  kept: string[];
  /** Forget this Mac was pressed and waits for its answer. */
  asking: boolean;
}

interface Forget {
  ask: (host: string) => void;
  confirm: (host: string) => void;
  keep: (host: string) => void;
}

function forgetControls(host: string, row: Row, f: Forget): HTMLElement | null {
  if (!row.kept.length) return null;
  if (!row.asking) {
    const ask = button("Forget this Mac", () => f.ask(host), "btn mac-forget");
    ask.disabled = row.pending;
    return ask;
  }
  const yes = button("Forget", () => f.confirm(host), "btn danger mac-forget-yes");
  const no = button("Keep", () => f.keep(host), "link mac-forget-keep");
  yes.disabled = no.disabled = row.pending;
  return h(
    "div",
    { class: "mac-forget-ask", role: "group", "aria-label": `Forget ${host}?` },
    h("p", {}, `Forget ${host}? Yoke stops showing it with your Macs, and deletes the Library and past sketches kept here for it. Links you shared from it stop working. Its agents keep running there.`),
    yes,
    no,
  );
}

function line(m: MacLine, row: Row, available: boolean, act: (a: Action, host: string) => void, f: Forget): HTMLElement {
  const pairing = machineLine(m.host, row.machine, available, row.ours);
  let control: HTMLButtonElement | null = null;
  if (pairing.action) {
    const kind = pairing.action.kind;
    control = button(pairing.action.label, () => act(kind, m.host), `btn ${kind === "unpair" ? "danger " : ""}${CONTROL[kind]}`);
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
    forgetControls(m.host, row, f),
  );
}

/** The section, and a stop for its reads (Settings calls it when it closes). */
export function macsSection(call: Call, records?: MacRecords, addOnMac?: AddOnMac): { element: HTMLElement; stop: () => void } {
  const list = h("ul", { class: "macs" });
  let adding = false;
  const steps = h("div", { id: "mac-setup" }, workerSetup(addOnMac));
  steps.hidden = true;
  const add = button("Add a Mac", () => {
    adding = !adding;
    steps.hidden = !adding;
    add.setAttribute("aria-expanded", String(adding));
    if (adding) workerSetupShown();
  }, "btn");
  add.setAttribute("aria-expanded", "false");
  add.setAttribute("aria-controls", "mac-setup");
  const expand = () => {
    setupWanted = false;
    if (!adding) add.click();
  };
  expandSetup = expand;
  if (setupWanted) expand();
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
  const asking = new Set<string>();
  const kept = (host: string) => (records?.list() ?? []).filter((p) => p.kitchen.host === host && isRemoteAgent(p));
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
      const shownRows = macs.map((m): Row => ({
        machine: byHost.get(m.host),
        ours: ours.has(m.host),
        pending: pending.has(m.host),
        error: errors.get(m.host) ?? null,
        kept: kept(m.host).map((p) => p.id),
        asking: asking.has(m.host),
      }));
      const items = macs.map((m, i) => line(m, shownRows[i], rows.available, act, forget));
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
  const forget: Forget = {
    ask: (host) => { asking.add(host); errors.delete(host); void read(); },
    keep: (host) => { asking.delete(host); void read(); },
    confirm: async (host) => {
      if (pending.has(host) || !records) return;
      pending.add(host);
      void read();
      try {
        for (const p of kept(host)) if (!(await records.forget(p))) throw new Error("kept");
      } catch {
        errors.set(host, "Yoke couldn't forget that Mac. Try again.");
      } finally {
        pending.delete(host);
        asking.delete(host);
      }
      void read();
    },
  };
  void read();
  const timer = setInterval(() => void read(), EVERY_MS);
  return {
    element: h("section", { class: "macs-section" }, h("h3", {}, OTHER_MACS), list, add, steps),
    stop: () => {
      stopped = true;
      if (expandSetup === expand) expandSetup = null;
      clearInterval(timer);
      if (soon !== null) clearTimeout(soon);
    },
  };
}
