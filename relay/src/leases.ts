// Who is doing which task, on the server: each task under way is leased to one node, which renews it
// with every ping. A lease nobody renews ends and its task goes back to the board, where another
// member's agents may take it. Nothing here says what an agent may open or run: a node that takes a
// task over learns only which task it is, and its own grants decide the rest.
//
// Every method runs without awaiting, so a Durable Object stores all of its writes or none.

/** A refusal a node or a person is told: its code and HTTP status. */
export class LeaseRefused extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

export interface LeaseEnv {
  /** Minutes a lease lasts without being renewed. */
  LEASE_MINUTES?: string;
}

export const LEASE_MINUTES = 10;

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

/** Records what happened in the project's log, stored with the change it is about. */
export type Recorder = (by: string, kind: string, task: string, data: Record<string, unknown>) => void;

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

export class Leases {
  private sql: SqlStorage;

  constructor(storage: DurableObjectStorage, private env: LeaseEnv, private record: Recorder, private now: () => number = Date.now) {
    this.sql = storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS leases (
        task TEXT PRIMARY KEY, state TEXT NOT NULL, user TEXT NOT NULL, node TEXT NOT NULL, agent TEXT NOT NULL,
        requester TEXT NOT NULL, fence INTEGER NOT NULL, expires INTEGER NOT NULL, outcome TEXT);
      CREATE INDEX IF NOT EXISTS leases_by_expiry ON leases (state, expires);
    `);
  }

  private lasts(): number {
    const minutes = Number(this.env.LEASE_MINUTES);
    return (Number.isFinite(minutes) && minutes > 0 ? minutes : LEASE_MINUTES) * 60_000;
  }

  /** Returns every task whose lease ran out to the board. Each method does this first, so a late
   *  alarm never lets an ended lease count. One being stopped isn't returned: Stop wins. */
  sweep(): void {
    const ended = this.sql.exec<Row>("SELECT * FROM leases WHERE state = 'leased' AND expires <= ?", this.now()).toArray();
    for (const r of ended) {
      this.sql.exec("UPDATE leases SET state = 'board' WHERE task = ?", r.task);
      this.record(r.user, "lease.ended", r.task, { node: r.node, agent: r.agent });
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

  /** Leases `task` to the node for its `agent`, as `requester` asked. A takeover keeps the first
   *  requester, who can still stop the work. The caller has checked that the node's person may work
   *  in the project and that the task is there to be done. */
  take(by: Node, task: string, agent: string, requester: string): Lease {
    const was = this.row(task);
    if (was && was.state !== "board") throw new LeaseRefused(was.state, 409);
    const fence = (was?.fence ?? 0) + 1;
    const expires = this.now() + this.lasts();
    this.sql.exec(
      `INSERT INTO leases (task, state, user, node, agent, requester, fence, expires) VALUES (?1, 'leased', ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (task) DO UPDATE SET state = 'leased', user = ?2, node = ?3, agent = ?4, fence = ?6, expires = ?7, outcome = NULL`,
      task, by.user, by.node, agent, requester, fence, expires,
    );
    const from = was && (was.user !== by.user || was.node !== by.node) ? { from: { user: was.user, node: was.node, agent: was.agent } } : {};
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
    const expires = this.now() + this.lasts();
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

  /** Refuses a node's write about `task` unless it holds the task under `fence`. */
  check(by: Node, task: string, fence: number): void {
    if (!this.holds(this.row(task), by, fence)) throw new LeaseRefused("stale_lease", 409);
  }

  /** The node finished the task. Finished before a Stop reached it, the Stop's outcome says so. */
  finish(by: Node, task: string, fence: number): void {
    this.check(by, task, fence);
    this.sql.exec("UPDATE leases SET state = 'done', outcome = CASE state WHEN 'stopping' THEN 'already_finished' END WHERE task = ?", task);
    this.record(by.user, "lease.done", task, { node: by.node, fence });
  }

  /** The requester's or the agent's owner's alone. */
  private mayStop(user: string, r: Row): void {
    if (user !== r.requester && user !== r.user) throw new LeaseRefused("not_yours", 403);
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

  /** How the node's Stop of `task` ended. However it did, the task stays stopped. */
  stopped(by: Node, task: string, fence: number, outcome: Outcome): void {
    if (!OUTCOMES.includes(outcome)) throw new LeaseRefused("bad_outcome", 400);
    const r = this.row(task);
    if (!this.holds(r, by, fence) || r.state !== "stopping") throw new LeaseRefused("stale_lease", 409);
    this.sql.exec("UPDATE leases SET state = ?, outcome = ? WHERE task = ?", outcome === "already_finished" ? "done" : "stopped", outcome, task);
    this.record(by.user, "stop", task, { outcome, node: by.node });
  }

  /** Puts stopped work back on the board because a person who could stop it says so; nothing else does. */
  allow(user: string, task: string): void {
    const r = this.row(task);
    if (!r || r.state !== "stopped") throw new LeaseRefused("not_stopped", 409);
    this.mayStop(user, r);
    this.sql.exec("UPDATE leases SET state = 'board', outcome = ? WHERE task = ?", r.outcome === "unconfirmed" ? "unconfirmed" : "cancelled", task);
    this.record(user, "stop.lifted", task, {});
  }

  /** The node was removed from its person's account and will never answer: what it held goes back to
   *  the board, and a Stop it hadn't answered, or one that comes before another Mac takes the work,
   *  ends as unconfirmed. */
  removed(by: Node): void {
    this.sql.exec("UPDATE leases SET outcome = 'unconfirmed' WHERE state = 'board' AND outcome IS NULL AND user = ? AND node = ?", by.user, by.node);
    const held = this.sql.exec<Row>("SELECT * FROM leases WHERE state IN ('leased', 'stopping') AND user = ? AND node = ? ORDER BY task", by.user, by.node).toArray();
    for (const r of held) {
      const state = r.state === "leased" ? "board" : "stopped";
      this.sql.exec("UPDATE leases SET state = ?, outcome = 'unconfirmed' WHERE task = ?", state, r.task);
      if (state === "board") {
        this.record(r.user, "lease.ended", r.task, { node: r.node, agent: r.agent });
      } else {
        this.record(r.user, "stop", r.task, { outcome: "unconfirmed", node: r.node });
      }
    }
  }
}
