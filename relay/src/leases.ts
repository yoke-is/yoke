// Who is doing which task, on the server: each task under way is leased to one node, which renews it
// with every ping. A lease nobody renews ends and its task goes back to the board, where another
// member's agents may take it. Nothing here says what an agent may open or run: a node that takes a
// task over learns only which task it is, and its own grants decide the rest.
//
// Every method runs without awaiting, so a Durable Object stores all of its writes or none.

import { Refused } from "./projectLog";

export interface LeaseEnv {
  /** Minutes a lease lasts without being renewed, at least `SHORTEST_LEASE_MINUTES`. */
  LEASE_MINUTES?: string;
}

export const LEASE_MINUTES = 10;

/** A node starts ending an agent at nine tenths of its lease and gives it 5 s to exit before killing
 *  it (`runs_out` in src-tauri/src/yoked/work.rs, `STOP_GRACE_SECS` in contract.rs). This leaves it
 *  18 s, so nothing there still works on the task when another Mac may take it. */
const SHORTEST_LEASE_MINUTES = 3;

/** How long a lease lasts without being renewed, in whole ms: a node takes a fraction for no length
 *  at all, and uses its own default. */
export function leaseMs(env: LeaseEnv): number {
  const minutes = Number(env.LEASE_MINUTES);
  return Math.round((Number.isFinite(minutes) && minutes > 0 ? Math.max(minutes, SHORTEST_LEASE_MINUTES) : LEASE_MINUTES) * 60_000);
}

/** Who a change is recorded as by when the server makes it and nobody asked. */
const SERVER = "server";

/** The connection a node's request came on, which says whose Mac it is. A request can't name another. */
export interface Node { user: string; node: string }

export interface Lease {
  task: string;
  /** Goes up each time the task is taken, so what an earlier holder sends is told apart and refused. */
  fence: number;
  expires: number;
}

/** How a Stop ended: `unconfirmed` is a node that went down between taking the work and saving that it had. */
export const OUTCOMES = ["cancelled", "already_finished", "not_found", "unconfirmed"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** A Stop as a person sees it. With no outcome, the Mac hasn't said yet: the work is not stopped. */
export interface Stopped { task: string; outcome: Outcome | null }

/** Every kind of event the leases write to the project's log. */
export const LEASE_KINDS = ["lease.taken", "lease.takeover", "lease.done", "lease.ended", "stop", "stop.lifted"] as const;
export type LeaseKind = (typeof LEASE_KINDS)[number];

/** Records what happened in the project's log, stored with the change it is about. */
export type Recorder = (by: string, kind: LeaseKind, task: string, data: Record<string, unknown>) => void;

type State = "leased" | "board" | "stopping" | "stopped" | "done";
type Row = {
  task: string;
  state: State;
  user: string;
  node: string;
  agent: string;
  requester: string;
  fence: number;
  expires: number;
  /** How its Stop ended. On the board, how one would end now: null while its last Mac may still be
   *  working on it and can be asked. */
  outcome: Outcome | null;
};

/** The project log's `leases` table, which `LOG_SCHEMA` makes. */
export class Leases {
  private sql: SqlStorage;

  constructor(storage: DurableObjectStorage, private env: LeaseEnv, private record: Recorder, private now: () => number = Date.now) {
    this.sql = storage.sql;
  }

  /** Returns every task whose lease ran out to the board. Each method does this first, so a late
   *  alarm never lets an ended lease count. One being stopped isn't returned: Stop wins. */
  sweep(): void {
    const ended = this.sql.exec<Row>("SELECT * FROM leases WHERE state = 'leased' AND expires <= ?", this.now()).toArray();
    for (const r of ended) {
      this.sql.exec("UPDATE leases SET state = 'board' WHERE task = ?", r.task);
      this.record(SERVER, "lease.ended", r.task, { user: r.user, node: r.node, agent: r.agent });
    }
  }

  /** When the next lease runs out, for the alarm that sweeps it; null when none is held. */
  next(): number | null {
    return this.sql.exec<{ at: number | null }>("SELECT min(expires) AS at FROM leases WHERE state = 'leased'").one().at;
  }

  private row(task: string): Row | undefined {
    this.sweep();
    return this.read(task);
  }

  private read(task: string): Row | undefined {
    return this.sql.exec<Row>("SELECT * FROM leases WHERE task = ?", task).toArray()[0];
  }

  /** Every task a Mac took and hasn't finished, for people to see who has what and how its Stop stands. */
  list(): Omit<Row, "fence">[] {
    return this.sql.exec<Omit<Row, "fence">>("SELECT task, state, user, node, agent, requester, expires, outcome FROM leases WHERE state != 'done' ORDER BY rowid").toArray();
  }

  /** Refuses unless `task` is free to be taken: never leased, or back on the board. */
  mayTake(task: string): void {
    const r = this.row(task);
    if (r && r.state !== "board") throw new Refused(r.state, 409);
  }

  /** Leases `task` to the node for its `agent`, as `requester` asked. A takeover keeps the first
   *  requester, who can still stop the work. The caller has checked that the node's person may work
   *  in the project and that the task is there to be done. */
  take(by: Node, task: string, agent: string, requester: string): Lease {
    this.mayTake(task);
    const was = this.read(task);
    const fence = (was?.fence ?? 0) + 1;
    const expires = this.now() + leaseMs(this.env);
    this.sql.exec(
      `INSERT INTO leases (task, state, user, node, agent, requester, fence, expires) VALUES (?1, 'leased', ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (task) DO UPDATE SET state = 'leased', user = ?2, node = ?3, agent = ?4, fence = ?6, expires = ?7, outcome = NULL`,
      task, by.user, by.node, agent, requester, fence, expires,
    );
    // Work finished and opened again, or allowed after its Stop, was put back by a person: nobody took it over.
    const from = was && was.outcome !== "cancelled" && (was.user !== by.user || was.node !== by.node) ? { from: { user: was.user, node: was.node, agent: was.agent } } : {};
    this.record(by.user, "from" in from ? "lease.takeover" : "lease.taken", task, { node: by.node, agent, fence, ...from });
    return { task, fence, expires };
  }

  /** Whether the node still holds `task` under `fence`. */
  private holds(r: Row | undefined, by: Node, fence: number): r is Row {
    return !!r && r.user === by.user && r.node === by.node && r.fence === fence && (r.state === "leased" || r.state === "stopping");
  }

  /** A node's ping: renews the leases it names. `lost` are those it no longer holds, whose agents it
   *  must end, and `stops` is as `stops()` has it. */
  renew(by: Node, held: readonly { task: string; fence: number }[]): { lost: string[]; stops: Pick<Lease, "task" | "fence">[] } {
    const lost: string[] = [];
    const expires = this.now() + leaseMs(this.env);
    this.sweep();
    for (const { task, fence } of held) {
      if (!this.holds(this.read(task), by, fence)) lost.push(task);
      else this.sql.exec("UPDATE leases SET expires = ? WHERE task = ?", expires, task);
    }
    return { lost, stops: this.stops(by) };
  }

  /** The Stops the node hasn't answered. It is sent these before anything else when it connects, so
   *  it runs nothing a person stopped while it was away. */
  stops(by: Node): Pick<Lease, "task" | "fence">[] {
    return this.sql.exec<Pick<Lease, "task" | "fence">>("SELECT task, fence FROM leases WHERE state = 'stopping' AND user = ? AND node = ? ORDER BY task", by.user, by.node).toArray();
  }

  /** Whether the node has work here it hasn't finished, or a Stop it hasn't answered. A task whose
   *  lease ran out counts until someone else has it: a Stop of it waits for this node. */
  holding(by: Node): boolean {
    this.sweep();
    return this.sql.exec("SELECT 1 FROM leases WHERE (state IN ('leased', 'stopping') OR (state = 'board' AND outcome IS NULL)) AND user = ? AND node = ? LIMIT 1", by.user, by.node).toArray().length > 0;
  }

  /** Refuses a node's write about `task` unless it holds the task under `fence`. */
  check(by: Node, task: string, fence: number): void {
    if (!this.holds(this.row(task), by, fence)) throw new Refused("stale_lease", 409);
  }

  /** The node's lease on `task` as it stands, refused unless it may start on it now: it holds it under
   *  `fence`, and nobody has stopped it. */
  mayStart(by: Node, task: string, fence: number): Lease {
    this.check(by, task, fence);
    const { state, expires } = this.read(task)!;
    if (state === "stopping") throw new Refused("stopping", 409);
    return { task, fence, expires };
  }

  /** The node finished the task: whether someone had stopped it. Finished before that Stop reached it,
   *  the Stop's outcome says so. */
  finish(by: Node, task: string, fence: number): boolean {
    this.check(by, task, fence);
    const { state, agent } = this.read(task)!;
    const outcome = state === "stopping" ? "already_finished" : null;
    this.sql.exec("UPDATE leases SET state = 'done', outcome = ? WHERE task = ?", outcome, task);
    this.record(by.user, "lease.done", task, { node: by.node, agent, fence });
    // Whoever pressed Stop is told how it ended, as for any other outcome.
    if (outcome) this.record(by.user, "stop", task, { outcome, node: by.node });
    return !!outcome;
  }

  /** Finished work was opened again, so it can be taken again. No Mac is still working on it. */
  reopened(task: string): void {
    this.sql.exec("UPDATE leases SET state = 'board', outcome = 'cancelled' WHERE task = ? AND state = 'done'", task);
  }

  /** The requester's or the agent's owner's alone. */
  private mayStop(user: string, r: Row): void {
    if (user !== r.requester && user !== r.user) throw new Refused("not_yours", 403);
  }

  /** Stops `task` for `user`, whether or not its Mac is online. It has no outcome until that Mac says
   *  how it ended, even when the lease ran out: an agent on a Mac that is away may still be working. */
  stop(user: string, task: string): Stopped {
    const r = this.row(task);
    if (!r) return { task, outcome: "not_found" };
    this.mayStop(user, r);
    if (r.state === "done") return { task, outcome: "already_finished" };
    if (r.state === "stopping" || r.state === "stopped") return { task, outcome: r.outcome };
    const outcome = r.state === "board" ? r.outcome : null;
    this.sql.exec("UPDATE leases SET state = ?, outcome = ? WHERE task = ?", outcome ? "stopped" : "stopping", outcome, task);
    this.record(user, "stop", task, { outcome });
    return { task, outcome };
  }

  /** How the node's Stop of `task` ended. However it did, the task stays stopped: an agent that had
   *  already ended may have crashed, so only `finish` says the task is done. */
  stopped(by: Node, task: string, fence: number, outcome: Outcome): void {
    if (!OUTCOMES.includes(outcome)) throw new Refused("bad_outcome", 400);
    const r = this.row(task);
    if (!this.holds(r, by, fence) || r.state !== "stopping") throw new Refused("stale_lease", 409);
    this.sql.exec("UPDATE leases SET state = 'stopped', outcome = ? WHERE task = ?", outcome, task);
    this.record(by.user, "stop", task, { outcome, node: by.node });
  }

  /** Puts stopped work back on the board because a person who could stop it says so; nothing else does.
   *  When none of them `canWrite` in the project any more, it is its `creator`'s to allow. */
  allow(user: string, task: string, creator?: string, canWrite: (user: string) => boolean = () => true): void {
    const r = this.row(task);
    if (!r || r.state !== "stopped") throw new Refused("not_stopped", 409);
    if (user !== creator || canWrite(r.requester) || canWrite(r.user)) this.mayStop(user, r);
    this.sql.exec("UPDATE leases SET state = 'board', outcome = ? WHERE task = ?", r.outcome === "unconfirmed" ? "unconfirmed" : "cancelled", task);
    this.record(user, "stop.lifted", task, { agent: r.agent });
  }

  /** The node was removed from its person's account, or with no `node` the person from the project,
   *  and will never answer: what it held goes back to
   *  the board, and a Stop it hadn't answered, or one that comes before another Mac takes the work,
   *  ends as unconfirmed. */
  removed(by: { user: string; node?: string }): void {
    const node = by.node ?? null;
    this.sql.exec("UPDATE leases SET outcome = 'unconfirmed' WHERE state = 'board' AND outcome IS NULL AND user = ?1 AND node = coalesce(?2, node)", by.user, node);
    const held = this.sql.exec<Row>("SELECT * FROM leases WHERE state IN ('leased', 'stopping') AND user = ?1 AND node = coalesce(?2, node) ORDER BY task", by.user, node).toArray();
    for (const r of held) {
      const state = r.state === "leased" ? "board" : "stopped";
      this.sql.exec("UPDATE leases SET state = ?, outcome = 'unconfirmed' WHERE task = ?", state, r.task);
      if (state === "board") {
        this.record(SERVER, "lease.ended", r.task, { user: r.user, node: r.node, agent: r.agent });
      } else {
        this.record(SERVER, "stop", r.task, { outcome: "unconfirmed", user: r.user, node: r.node });
      }
    }
  }
}
