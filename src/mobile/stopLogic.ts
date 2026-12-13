// The phone's Stop: ask first, send, then say only what the app core and the Mac report.

import type { Link } from "./shellLogic";

export type Stop =
  | { kind: "idle" }
  /** Asked: one more tap sends it. */
  | { kind: "confirm" }
  /** Handed to the app core; its id isn't back yet. */
  | { kind: "sending" }
  /** Queued (`out: false`, still on the phone) or with the relay (`out: true`). */
  | { kind: "sent"; id: string; out: boolean }
  | { kind: "stopped" }
  | { kind: "not_stopped" }
  /** The app couldn't queue it. */
  | { kind: "error"; message: string };

/** Where the core says a command is (`command_state`, and the `control-command` event). */
export type CommandState =
  | { state: "queued" }
  | { state: "sent" }
  | { state: "acked"; ack: { status: string; error?: string } };

export type StopAction = "ask" | "send" | "cancel" | "withdraw";

/** Where a stop can be sent from: paired with the Mac and signed in as its owner. */
export function canStop(link: Link): link is Extract<Link, { mac: string }> {
  return link.kind === "connected" || link.kind === "connecting" || link.kind === "offline";
}

/**
 * The core reported on command `id` (`null`: it no longer knows it, withdrawn or dropped
 * with its pairing). Only the stop on its way counts.
 */
export function afterState(stop: Stop, id: string, c: CommandState | null): Stop {
  if (stop.kind !== "sent" || id !== stop.id) return stop;
  if (!c) return { kind: "idle" };
  // Once out it never comes back: an older read saying queued is stale.
  if (c.state === "queued") return stop;
  if (c.state === "sent") return { ...stop, out: true };
  // Already handled: the Mac stopped on an earlier copy of this same command.
  const ok = c.ack.status === "done" || c.ack.status === "already_handled";
  return { kind: ok ? "stopped" : "not_stopped" };
}

/** The link changed: an outcome about a Mac the phone can't stop now is old news. */
export function afterLink(stop: Stop, link: Link): Stop {
  if (canStop(link) || stop.kind === "sent" || stop.kind === "sending") return stop;
  return { kind: "idle" };
}

export interface StopView {
  line: string | null;
  /** The buttons, in order. `ask` is the header's Stop; the rest sit under the line. */
  actions: { label: string; does: StopAction }[];
  danger: boolean;
}

const again = [{ label: "Stop", does: "ask" as const }];

export function stopView(stop: Stop, link: Link): StopView | null {
  if (!canStop(link)) return null;
  const mac = link.mac;
  switch (stop.kind) {
    case "idle":
      return { line: null, actions: again, danger: false };
    case "confirm":
      return {
        line: `Stop every agent, schedule and connection on ${mac}? Only the Mac can start them again.`,
        actions: [
          { label: "Stop everything", does: "send" },
          { label: "Cancel", does: "cancel" },
        ],
        danger: false,
      };
    case "sending":
      return { line: "Sending the stop…", actions: [], danger: false };
    case "sent":
      return stop.out
        ? { line: `Stop sent. ${mac} stops as soon as it reads it.`, actions: [], danger: false }
        : {
            line: `Stop is queued. It goes to ${mac} once this phone reaches it.`,
            actions: [{ label: "Don't send", does: "withdraw" }],
            danger: false,
          };
    case "stopped":
      return { line: `${mac} stopped everything. Start it again on the Mac.`, actions: again, danger: false };
    case "not_stopped":
      return { line: `${mac} didn't stop. Try again, or stop it on the Mac.`, actions: again, danger: true };
    case "error":
      return { line: stop.message, actions: again, danger: true };
  }
}
