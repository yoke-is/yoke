// What Settings → Macs says about each Mac's pairing with Yoke's node (the Rust `Machine`).

export type Step = "key" | "copy" | "settings" | "agent" | "welcome";

export type Machine = { host: string; problem?: string | null } & (
  | { state: "unpaired" }
  | { state: "pairing"; step: Step; reason: string | null }
  | { state: "paired"; version: string }
  | { state: "needs_update"; version: string }
  | { state: "key_changed" }
  | { state: "failed"; step: Step; reason: string }
  | { state: "leftover"; reason: string }
);

export interface MachineRows {
  /** Whether this build can pair a Mac at all; without it no row offers to. */
  available: boolean;
  machines: Machine[];
}

/** What a step does, as "Couldn't …" names a failed one. */
const DOES: Record<Step, string> = {
  key: "read this Mac's node key",
  copy: "copy Yoke's node to the Mac",
  settings: "write the node's settings",
  agent: "start Yoke's node",
  welcome: "hear from Yoke's node",
};

/** What a step is doing while it runs. */
const DOING: Record<Step, string> = {
  key: "Reading this Mac's node key",
  copy: "Copying Yoke's node",
  settings: "Writing the node's settings",
  agent: "Starting Yoke's node",
  welcome: "Waiting for Yoke's node to answer",
};

export type Action = "pair" | "update" | "unpair";

export interface MachineLine {
  /** The row's words about the pairing; null says nothing (unpaired). */
  text: string | null;
  tone: "muted" | "ok" | "warn" | "error";
  /** The one control the row offers, with its words. */
  action: { kind: Action; label: string } | null;
}

/**
 * The row's words and control. `ours` says a project of the person's still runs on the Mac: Yoke
 * pairs or updates only such a Mac, so another is offered only Unpair (or Remove, after a failure).
 */
export function machineLine(host: string, m: Machine | undefined, available: boolean, ours = true): MachineLine {
  const pair = available && ours ? { kind: "pair" as const, label: "Keep agents connected" } : null;
  if (!m || m.state === "unpaired") return { text: null, tone: "muted", action: pair };
  const unpair = (label: string) => (available ? { kind: "unpair" as const, label } : null);
  switch (m.state) {
    case "pairing":
      // A reason means it is held up, which the person may have to act on: it stays in words.
      return { text: m.reason ? `Pairing waits: ${m.reason}` : `${DOING[m.step]}…`, tone: m.reason ? "warn" : "muted", action: null };
    case "paired":
      return m.problem
        ? { text: `Agents stay connected. Updating Yoke's node didn't work: ${m.problem}`, tone: "warn", action: unpair("Unpair") }
        : { text: "Agents stay connected", tone: "ok", action: unpair("Unpair") };
    case "needs_update":
      return {
        text: m.problem ? `${host} needs Yoke's node updated. The last try didn't work: ${m.problem}` : `${host} needs Yoke's node updated`,
        tone: "warn",
        action: available && ours ? { kind: "update", label: "Update" } : unpair("Unpair"),
      };
    case "key_changed":
      // Another Mac may be answering in its place: nothing goes to it until the person pairs again.
      return { text: `${host} answered with a different key, so Yoke stopped using it. Unpair, then pair it again if you changed it`, tone: "error", action: unpair("Unpair") };
    case "failed":
      return { text: `Couldn't ${DOES[m.step]}: ${m.reason}`, tone: "error", action: pair ?? unpair("Remove") };
    case "leftover":
      return { text: `Unpaired, but ${m.reason}`, tone: "warn", action: unpair("Try again") };
  }
}

/** Whether any row is changing on its own, so Settings reads the rows again soon. */
export function busy(rows: MachineRows): boolean {
  return rows.machines.some((m) => m.state === "pairing");
}
