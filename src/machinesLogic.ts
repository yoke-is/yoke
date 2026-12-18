// What Settings → Macs says about each Mac's pairing with Yoke's server (the Rust `Machine`).

export type Step = "room" | "key" | "token" | "copy" | "settings" | "handoff" | "agent" | "welcome";

export type Machine = { host: string; problem?: string | null } & (
  | { state: "unpaired" }
  | { state: "pairing"; step: Step; reason: string | null }
  | { state: "paired"; version: string }
  | { state: "needs_update"; version: string }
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
  room: "make the Mac's room on the relay",
  key: "save the Mac's key here",
  token: "get the Mac's token from the relay",
  copy: "copy Yoke's server to the Mac",
  settings: "write the server's settings",
  handoff: "hand the key and token to the Mac",
  agent: "start Yoke's server",
  welcome: "hear from Yoke's server",
};

/** What a step is doing while it runs. */
const DOING: Record<Step, string> = {
  room: "Making the Mac's room",
  key: "Saving the Mac's key",
  token: "Getting the Mac's token",
  copy: "Copying Yoke's server",
  settings: "Writing the server's settings",
  handoff: "Handing over the key and token",
  agent: "Starting Yoke's server",
  welcome: "Waiting for Yoke's server to answer",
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
        ? { text: `Agents stay connected. Updating Yoke's server didn't work: ${m.problem}`, tone: "warn", action: unpair("Unpair") }
        : { text: "Agents stay connected", tone: "ok", action: unpair("Unpair") };
    case "needs_update":
      return {
        text: m.problem ? `${host} needs Yoke's server updated. The last try didn't work: ${m.problem}` : `${host} needs Yoke's server updated`,
        tone: "warn",
        action: available && ours ? { kind: "update", label: "Update" } : unpair("Unpair"),
      };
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
