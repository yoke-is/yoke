// The phone's Stop: ask first, send, then say only what the app core and the Mac report.

import type { Link } from "./shellLogic";

/** Work on the Mac that had begun and can't be called back, which its stop still waited for. */
interface Waits {
  finishing?: string[];
}

export type Stop =
  | { kind: "idle" }
  /** Asked: one more tap sends it. */
  | { kind: "confirm" }
  /** Handed to the app core; its id isn't back yet. */
  | { kind: "sending" }
  /** On its way: still on the phone, being written to the relay, or written to it. */
  | { kind: "sent"; id: string; phase: Phase }
  /** The Mac acked: it got the stop and is stopping its swarms. Its report on them follows;
   *  `late` once it is overdue (the Mac lost its connection, or runs a version without it). */
  | { kind: "received"; id: string; late?: boolean }
  /** The Mac's report: every swarm stopped. */
  | ({ kind: "stopped" } & Waits)
  /** Some swarms are still running or couldn't be reached. */
  | ({ kind: "partly"; swarms: Swarm[] } & Waits)
  /** The Mac's stop pass hadn't settled when it reported. */
  | ({ kind: "stopping"; swarms: Swarm[] } & Waits)
  /** Nothing left running that the Mac knows of, but it couldn't check its swarms. */
  | ({ kind: "unchecked" } & Waits)
  | { kind: "not_stopped" }
  /** The app couldn't queue it. */
  | { kind: "error"; message: string };

/** Where the core says a command is (`command_state`, and the `control-command` event). */
export type Phase = "queued" | "leaving" | "sent";

/** A swarm (kitchen) the Mac names; `host` is null for one on the Mac itself. */
export interface Swarm {
  name: string;
  host: string | null;
}

/** Where the Mac's stop pass left its swarms, sent in a second ack for the same stop. */
export interface StopReport extends Waits {
  /** Of the swarms alone: `finishing` doesn't hold it back. */
  settled: boolean;
  checked: boolean;
  stopping: Swarm[];
  not_stopped: Swarm[];
}

export type CommandState =
  | { state: Phase }
  | { state: "acked"; ack: { status: string; error?: string; events?: unknown[] }; report?: StopReport };

/** The Mac reports within 10 s of acking; past this the phone stops waiting for it. */
export const REPORT_WAIT_MS = 20_000;

const PHASES: Phase[] = ["queued", "leaving", "sent"];

export type StopAction = "ask" | "send" | "cancel" | "withdraw";

/** Where a stop can be sent from: paired with the Mac and signed in as its owner. */
export function canStop(link: Link): link is Extract<Link, { mac: string }> {
  return link.kind === "connected" || link.kind === "away" || link.kind === "connecting" || link.kind === "offline";
}

/**
 * The core reported on command `id` (`null`: it no longer knows it, withdrawn or dropped
 * with its pairing). Only the stop on its way, or the one the Mac is reporting on, counts.
 */
export function afterState(stop: Stop, id: string, c: CommandState | null): Stop {
  if ((stop.kind !== "sent" && stop.kind !== "received") || id !== stop.id) return stop;
  if (stop.kind === "received") {
    // Already acked: only its report moves it on.
    return c?.state === "acked" && c.report ? outcome(c.report) : stop;
  }
  if (!c) return { kind: "idle" };
  if (c.state !== "acked") {
    // A command only moves forward: an older read answered after a newer event is stale.
    return PHASES.indexOf(c.state) > PHASES.indexOf(stop.phase) ? { ...stop, phase: c.state } : stop;
  }
  // An ack is receipt, not completion: the Mac acks, then stops its swarms and reports. Already
  // handled: it got an earlier copy of this same command.
  const ok = c.ack.status === "done" || c.ack.status === "already_handled";
  if (!ok) return { kind: "not_stopped" };
  return c.report ? outcome(c.report) : { kind: "received", id };
}

function outcome(r: StopReport): Stop {
  const waits: Waits = r.finishing?.length ? { finishing: r.finishing } : {};
  if (r.not_stopped.length) return { kind: "partly", swarms: r.not_stopped, ...waits };
  if (!r.settled) return { kind: "stopping", swarms: r.stopping, ...waits };
  if (!r.checked) return { kind: "unchecked", ...waits };
  return { kind: "stopped", ...waits };
}

/** The wait for the Mac's report on stop `id` ran out. */
export function afterWait(stop: Stop, id: string): Stop {
  return stop.kind === "received" && stop.id === id && !stop.late ? { ...stop, late: true } : stop;
}

/** "a", "a and b", "a, b and c". Once any is on another Mac, each says where it is. */
function names(swarms: Swarm[], mac: string): string {
  const where = swarms.some((s) => s.host);
  const n = swarms.map((s) => (where ? `${s.name} on ${s.host ?? mac}` : s.name));
  return n.length < 2 ? n.join("") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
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
  const view = swarmView(stop, link);
  if (!view || !("finishing" in stop) || !stop.finishing) return view;
  return { ...view, line: `${view.line} When it answered, Stop was still waiting for ${stop.finishing.join(" and ")} to end. Check on the Mac.` };
}

function swarmView(stop: Stop, link: Link): StopView | null {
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
      if (stop.phase === "sent") {
        return { line: `Stop sent. ${mac} stops as soon as it reads it.`, actions: [], danger: false };
      }
      if (stop.phase === "leaving") {
        return { line: `Stop is on its way to ${mac}.`, actions: [], danger: false };
      }
      return {
        line: `Stop is queued. It goes to ${mac} once this phone reaches it.`,
        actions: [{ label: "Don't send", does: "withdraw" }],
        danger: false,
      };
    case "received":
      return {
        line: stop.late
          ? `${mac} got the stop but hasn't said whether every swarm stopped. Check on the Mac; only the Mac can start them again.`
          : `${mac} got the stop and is stopping every swarm…`,
        actions: again,
        danger: false,
      };
    case "stopped":
      return { line: `${mac} stopped every swarm. Only the Mac can start them again.`, actions: again, danger: false };
    case "partly":
      return {
        line: `${mac} couldn't stop ${names(stop.swarms, mac)}. Stop ${stop.swarms.length === 1 ? "it" : "them"} on the Mac.`,
        actions: again,
        danger: true,
      };
    case "stopping":
      return {
        line: stop.swarms.length
          ? `${mac} is still stopping ${names(stop.swarms, mac)}. Check on the Mac that ${stop.swarms.length === 1 ? "it stops" : "they stop"}.`
          : `${mac} is still stopping its swarms. Check on the Mac that they stop.`,
        actions: again,
        danger: false,
      };
    case "unchecked":
      return {
        line: `${mac} got the stop but couldn't check its swarms. Check on the Mac that they stopped.`,
        actions: again,
        danger: false,
      };
    case "not_stopped":
      return { line: `${mac} didn't stop. Try again, or stop it on the Mac.`, actions: again, danger: true };
    case "error":
      return { line: stop.message, actions: again, danger: true };
  }
}
