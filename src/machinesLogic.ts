// What Settings → Macs says about each Mac's pairing with Yoke's server (the Rust `Machine`).

export type Step = "room" | "key" | "token" | "copy" | "settings" | "handoff" | "agent" | "welcome";

export type Machine = { host: string } & (
  | { state: "unpaired" }
  | { state: "pairing"; step: Step; reason: string | null }
  | { state: "paired"; version: string }
  | { state: "needs_update"; version: string }
  | { state: "failed"; step: Step; reason: string }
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

export function machineLine(host: string, m: Machine | undefined, available: boolean): MachineLine {
  const pair = { kind: "pair" as const, label: "Keep agents connected" };
  if (!m || m.state === "unpaired") return { text: null, tone: "muted", action: available ? pair : null };
  switch (m.state) {
    case "pairing":
      // A reason means it is held up, which the person may have to act on: it stays in words.
      return { text: m.reason ? `Pairing waits: ${m.reason}` : `${DOING[m.step]}…`, tone: m.reason ? "warn" : "muted", action: null };
    case "paired":
      return { text: "Agents stay connected", tone: "ok", action: available ? { kind: "unpair", label: "Unpair" } : null };
    case "needs_update":
      return { text: `${host} needs Yoke's server updated`, tone: "warn", action: available ? { kind: "update", label: "Update" } : null };
    case "failed":
      return { text: `Couldn't ${DOES[m.step]}: ${m.reason}`, tone: "error", action: available ? pair : null };
  }
}

/** Whether any row is changing on its own, so Settings reads the rows again soon. */
export function busy(rows: MachineRows): boolean {
  return rows.machines.some((m) => m.state === "pairing");
}
