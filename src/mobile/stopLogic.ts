// The phone's Stop: ask first, send, then say only what the Mac answered.

import type { Link } from "./shellLogic";

export type Stop =
  | { kind: "idle" }
  /** Asked: one more tap sends it. */
  | { kind: "confirm" }
  /** Queued in the app core; nothing from the Mac yet. */
  | { kind: "sent"; id: string }
  | { kind: "stopped" }
  | { kind: "not_stopped" }
  /** The app couldn't queue it. */
  | { kind: "error"; message: string };

/** The Mac's answer to a command, as its `control-ack` event carries it. */
export interface Acked {
  id: string;
  ack: { status: "done" | "already_handled" | "refused" | "failed"; error?: string };
}

/** Where a stop can be sent from: paired with the Mac and signed in as its owner. */
export function canStop(link: Link): link is Extract<Link, { mac: string }> {
  return link.kind === "connected" || link.kind === "connecting" || link.kind === "offline";
}

/** The Mac answered: only an ack for the stop that was sent counts. */
export function afterAck(stop: Stop, a: Acked): Stop {
  if (stop.kind !== "sent" || a.id !== stop.id) return stop;
  // Already handled: the Mac stopped on an earlier copy of this same command.
  const ok = a.ack.status === "done" || a.ack.status === "already_handled";
  return { kind: ok ? "stopped" : "not_stopped" };
}

export interface StopView {
  line: string | null;
  /** The buttons, in order: `ask` opens the question, `send` stops, `cancel` closes it. */
  actions: { label: string; does: "ask" | "send" | "cancel" }[];
  danger: boolean;
}

export function stopView(stop: Stop, link: Link): StopView | null {
  if (!canStop(link)) return null;
  const mac = link.mac;
  switch (stop.kind) {
    case "idle":
      return { line: null, actions: [{ label: "Stop", does: "ask" }], danger: false };
    case "confirm":
      return {
        line: `Stop every agent, schedule and connection on ${mac}? Only the Mac can start them again.`,
        actions: [
          { label: "Stop everything", does: "send" },
          { label: "Cancel", does: "cancel" },
        ],
        danger: false,
      };
    case "sent":
      return {
        line:
          link.kind === "connected"
            ? `Stop sent to ${mac}. Waiting for it to answer.`
            : `Stop is queued. It goes to ${mac} once this phone reaches it.`,
        actions: [],
        danger: false,
      };
    case "stopped":
      return {
        line: `${mac} stopped everything. Start it again on the Mac.`,
        actions: [{ label: "Stop", does: "ask" }],
        danger: false,
      };
    case "not_stopped":
      return {
        line: `${mac} didn't stop. Try again, or stop it on the Mac.`,
        actions: [{ label: "Stop", does: "ask" }],
        danger: true,
      };
    case "error":
      return { line: stop.message, actions: [{ label: "Stop", does: "ask" }], danger: true };
  }
}
