// A person's Macs on the server. Each Mac runs one node, which holds an Ed25519 key that never leaves
// its Keychain. Pairing ties that key's public half to the person's Clerk identity: the Mac app,
// signed in as them, sends the key with the node's signature over a challenge from here, so only a
// node that holds the private half can be paired. From then on the node connects with that key
// alone, signing a fresh challenge each time, and the server knows it by its key, never by its name
// or address. One Durable Object per person holds their nodes and every node's control connection.

import { DurableObject } from "cloudflare:workers";
import { verifyToken, type ClerkEnv } from "./clerk";
import { jsonWithin, pastSignIn } from "./body";
import { senderAddress } from "./senderAddress";
import type { Room } from "./room";
import type { Answer, NodeWork, Page } from "./projectLog";
import { leaseMs, type Lease, type LeaseEnv } from "./leases";
import { dataName, type NodeData } from "./nodeData";

export interface NodeEnv extends LeaseEnv {
  ROOMS?: DurableObjectNamespace<Room>;
  NODE_DATA?: DurableObjectNamespace<NodeData>;
  /** Seconds between a node's pings. */
  NODE_PING_SECONDS?: string;
  /** Seconds of silence after which a node is offline and its connection closed. */
  NODE_OFFLINE_SECONDS?: string;
  AUTH_TIMEOUT_MS?: string;
  /** This server's origin as nodes dial it, where the request's own can't be trusted to say. */
  NODE_SERVER_ORIGIN?: string;
}

export const PING_SECONDS = 15;
export const OFFLINE_SECONDS = 45;
/** How long a pairing or connection challenge may be answered. */
export const CHALLENGE_MS = 5 * 60_000;
const CHALLENGES_MAX = 20;
const NODES_MAX = 50;
/** Projects one node may follow at once. */
const ATTACHED_MAX = 200;
/** Tasks one node may hold at once, over all its projects. */
const HELD_MAX = 200;
/** How long before a project that couldn't be told a node was revoked is told again. */
const TELL_AGAIN_MS = 60_000;
/** How long a new connection, control or data, has to sign in. */
const AUTH_TIMEOUT_MS = 5000;

/** Close codes a node acts on: a revoked key pairs again; the others reconnect. */
export const CLOSE_REVOKED = 4003;
export const CLOSE_SILENT = 4008;
export const CLOSE_REPLACED = 4009;

/** What a node signs. Each names the person and what it is for, so one signature can't be used for another.
 *  `connecting` names the server the node dialed too, so a server can't sign in to another with it. */
export const pairing = (user: string, nonce: string, machine: string, key: string) => `yoke-node-pair/1\n${user}\n${nonce}\n${machine}\n${key}`;
export const connecting = (server: string, user: string, node: string, nonce: string) => `yoke-node-connect/1\n${server}\n${user}\n${node}\n${nonce}`;

/** This server's origin. Cloudflare's routes fix the host of a request; a plain workerd server takes
 *  any Host a caller sends, and one behind a TLS proxy sees http, so there NODE_SERVER_ORIGIN says it. */
export const serverOrigin = (request: Request, env: NodeEnv) => new URL(env.NODE_SERVER_ORIGIN || request.url).origin;

/** The ping interval and the silence after which a node is offline, in ms. Offline always allows two pings to go missing. */
export function timing(env: NodeEnv): { ping: number; offline: number } {
  const seconds = (s: string | undefined, fallback: number) => {
    const n = Number(s);
    return (s && Number.isFinite(n) && n > 0 ? n : fallback) * 1000;
  };
  const ping = seconds(env.NODE_PING_SECONDS, PING_SECONDS);
  const offline = seconds(env.NODE_OFFLINE_SECONDS, OFFLINE_SECONDS);
  return { ping, offline: offline >= 2 * ping ? offline : 3 * ping };
}

/** A refusal the hub makes: its code goes back to the Worker, which gives it a status from REFUSALS. */
class NodeRefused extends Error {}

type Refusable<T> = { ok: T } | { error: string };

async function refusable<T>(run: () => T | Promise<T>): Promise<Refusable<T>> {
  try {
    return { ok: await run() };
  } catch (e) {
    if (e instanceof NodeRefused) return { error: e.message };
    throw e;
  }
}

const B64URL = /^[A-Za-z0-9_-]+$/;
const MACHINE = /^[A-Za-z0-9_-]{16,64}$/;
export const PROJECT = /^[0-9a-f]{32}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
/** A Clerk user id, bounded so a Durable Object name made from it stays short. */
const USER = /^user_\w{1,64}$/;

function bytes(b64url: string): Uint8Array | null {
  if (!B64URL.test(b64url)) return null;
  try {
    return Uint8Array.from(atob(b64url.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export function b64url(b: Uint8Array): string {
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Whether `sig` is the Ed25519 signature of `message` by public key `key`, all base64url. */
export async function signedBy(key: string, message: string, sig: unknown): Promise<boolean> {
  const raw = bytes(key);
  const signature = typeof sig === "string" ? bytes(sig) : null;
  if (raw?.length !== 32 || signature?.length !== 64) return false;
  try {
    const k = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, k, signature, new TextEncoder().encode(message));
  } catch {
    return false;
  }
}

/** A node's id: from its key, so the same key is the same node wherever it connects from. */
export async function nodeId(key: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return `n-${[...d.slice(0, 8)].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

/** A node as its person sees it. */
export interface NodeInfo {
  id: string;
  key: string;
  machine: string;
  name: string;
  paired: number;
  online: boolean;
  /** When it last pinged or connected, or null if it never has. */
  seen: number | null;
  /** When and why its key stopped being accepted: `revoked` by its person, `replaced` by a new key from
   *  the same Mac, `account_deleted` with its person's account. */
  revoked?: { at: number; reason: string };
}

type NodeRow = { id: string; key: string; machine: string; name: string; paired: number; seen: number | null; revoked: number | null; reason: string | null };

/** Kept on each socket so it survives hibernation. Until `node` is set, the socket has only a challenge. */
interface Attachment { server: string; user: string; nonce: string; node?: string; seen?: number; closed?: true }

export class NodeHub extends DurableObject<NodeEnv> {
  private sql: SqlStorage;
  /** Whether this object has its tables. Anyone may open a connection naming any person, so they are
   *  made only once that person, signed in, asks for a challenge or pairs. */
  private made: boolean;

  constructor(ctx: DurableObjectState, env: NodeEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.made = this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'nodes'").toArray().length > 0;
    // One made before a table was added gets it here.
    if (this.made) this.make();
  }

  private make() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS nodes (id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, machine TEXT NOT NULL, name TEXT NOT NULL, paired INTEGER NOT NULL, seen INTEGER, revoked INTEGER, reason TEXT);
      CREATE TABLE IF NOT EXISTS challenges (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS changes (at INTEGER NOT NULL, kind TEXT NOT NULL, node TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cursors (node TEXT NOT NULL, project TEXT NOT NULL, since INTEGER NOT NULL, live INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (node, project));
      CREATE TABLE IF NOT EXISTS work (node TEXT NOT NULL, project TEXT NOT NULL, user TEXT NOT NULL, tell INTEGER, PRIMARY KEY (node, project));
    `);
    this.made = true;
  }

  /** Reads in progress, per project, and the projects with news since theirs began. */
  private pulling = new Map<string, Promise<void>>();
  private dirty = new Set<string>();

  /** A project of the person's changed. Answers whether any of their nodes follows it. One that only
   *  has work left there is told too, and asking for it keeps the project telling this hub, as a poke that fails does. */
  async poke(project: string): Promise<boolean> {
    if (!this.made) return false;
    const took = this.sql.exec<{ node: string }>("SELECT node FROM work WHERE project = ? AND tell IS NULL", project).toArray();
    const follow = this.followers(project).length > 0;
    await Promise.all([...took.map(({ node }) => this.tellStops(node, project)), follow && this.pull(project)]);
    return follow;
  }

  /** Sends `node`, when it no longer follows `project`, the Stops it hasn't answered there: only it can
   *  say how work it took ended. One that follows the project is sent them with its events. Once it has
   *  nothing left there, the project is forgotten. */
  private async tellStops(node: string, project: string) {
    const rooms = this.env.ROOMS;
    const user = this.sql.exec<{ user: string }>("SELECT user FROM work WHERE node = ? AND project = ? AND tell IS NULL", node, project).toArray()[0]?.user;
    if (!rooms || !user || this.cursorOf(node, project)) return;
    const { stops, holding } = await rooms.get(rooms.idFromName(project)).nodeLeft(user, node);
    const ws = this.sockets(node)[0];
    if (ws && stops.length) post(ws, { type: "leases", project, lost: [], stops });
    // Followed again meanwhile, it may have asked for work.
    if (!holding && !this.cursorOf(node, project)) this.sql.exec("DELETE FROM work WHERE node = ? AND project = ? AND tell IS NULL", node, project);
  }

  /** The cursors on `project` of nodes connected now, each with its socket. */
  private followers(project: string): { node: string; since: number; live: number; ws: WebSocket }[] {
    return this.sql.exec<{ node: string; since: number; live: number }>("SELECT node, since, live FROM cursors WHERE project = ?", project).toArray()
      .flatMap((c) => this.sockets(c.node).slice(0, 1).map((ws) => ({ ...c, ws })));
  }

  /** Reads what each node following `project` hasn't been sent. One read per project at a time; news
   *  that comes during one starts another after it. */
  private pull(project: string): Promise<void> {
    const running = this.pulling.get(project);
    if (running) {
      this.dirty.add(project);
      return running;
    }
    const run = (async () => {
      try {
        do {
          this.dirty.delete(project);
          await Promise.all(this.followers(project).map((f) => this.send(project, f.node)));
        } while (this.dirty.has(project));
      } finally {
        this.pulling.delete(project);
      }
    })();
    this.pulling.set(project, run);
    return run;
  }

  /** Sends `node` what happened in `project` after its cursor, page by page, then `live` once it has caught up. */
  private async send(project: string, node: string) {
    const rooms = this.env.ROOMS;
    if (!rooms) return;
    for (;;) {
      const cursor = this.sql.exec<{ since: number; live: number }>("SELECT since, live FROM cursors WHERE node = ? AND project = ?", node, project).toArray()[0];
      const ws = this.sockets(node)[0];
      if (!cursor || !ws) return;
      const { user } = ws.deserializeAttachment() as Attachment;
      let read: { page: Page; stops: Pick<Lease, "task" | "fence">[] } | { error: string };
      try {
        read = (await rooms.get(rooms.idFromName(project)).nodeSince(user, cursor.since, node)) as typeof read;
      } catch (e) {
        // What it missed may be a Stop: the node waits, then attaches again from the number it has.
        // Only this project is dropped, so the node's other projects, and their Stops, go on.
        console.error("reading a project for a node failed:", e);
        // Re-attached, detached or reconnected meanwhile: the cursor isn't this read's, so read again for it.
        if (this.stale(node, project, cursor, ws)) {
          if (this.cursorOf(node, project)) continue;
          return;
        }
        this.sql.exec("DELETE FROM cursors WHERE node = ? AND project = ?", node, project);
        return post(ws, { type: "detached", project, reason: "unread" });
      }
      // Re-attached, detached or disconnected meanwhile: this read is stale.
      if (this.stale(node, project, cursor, ws)) {
        if (this.cursorOf(node, project)) continue;
        return;
      }
      if ("error" in read) {
        this.sql.exec("DELETE FROM cursors WHERE node = ? AND project = ?", node, project);
        return post(ws, { type: "detached", project, reason: read.error });
      }
      const { events, seq, more } = read.page;
      // Ahead of the events and of `live`, so a Mac that was away learns what was stopped before it
      // runs anything. Sent with each read until the node answers them.
      if (read.stops.length) post(ws, { type: "leases", project, lost: [], stops: read.stops });
      for (const event of events) post(ws, { type: "event", project, ...event });
      const live = !more && !cursor.live;
      this.sql.exec("UPDATE cursors SET since = ?, live = ? WHERE node = ? AND project = ?", seq, cursor.live || live ? 1 : 0, node, project);
      if (live) post(ws, { type: "live", project, seq });
      if (!more) return;
    }
  }

  private cursorOf(node: string, project: string): { since: number; live: number } | undefined {
    return this.sql.exec<{ since: number; live: number }>("SELECT since, live FROM cursors WHERE node = ? AND project = ?", node, project).toArray()[0];
  }

  /** Whether a read from `was` for `ws` no longer answers the node's cursor: it attached again,
   *  detached, or reconnected while the read was out. Attaching again from the same number shows in
   *  `live`, which the node is waiting to hear again. */
  private stale(node: string, project: string, was: { since: number; live: number }, ws: WebSocket): boolean {
    const now = this.cursorOf(node, project);
    return now?.since !== was.since || now.live !== was.live || this.sockets(node)[0] !== ws;
  }

  /** The node asks to follow `project` from `since`, the last number it has: it is sent what came
   *  after, then `live`, then each event as it happens. */
  private async attach(ws: WebSocket, node: string, msg: Record<string, unknown>) {
    const { project, since } = msg;
    if (typeof project !== "string" || !PROJECT.test(project)) return post(ws, { type: "refused", error: "bad_project" });
    if (!Number.isSafeInteger(since) || (since as number) < 0) return post(ws, { type: "refused", project, error: "bad_since" });
    const known = this.sql.exec("SELECT 1 FROM cursors WHERE node = ? AND project = ?", node, project).toArray().length > 0;
    if (!known && this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM cursors WHERE node = ?", node).one().n >= ATTACHED_MAX) {
      return post(ws, { type: "refused", project, error: "too_many_projects" });
    }
    this.sql.exec("INSERT INTO cursors (node, project, since) VALUES (?1, ?2, ?3) ON CONFLICT (node, project) DO UPDATE SET since = ?3, live = 0", node, project, since as number);
    await this.pull(project);
  }

  /** Passes on what the node says of a task, and answers under the id it gave. */
  private async work(ws: WebSocket, user: string, node: string, type: NodeWork, msg: Record<string, unknown>) {
    const { type: _type, project, id, ...fields } = msg;
    const rooms = this.env.ROOMS;
    if (!rooms || typeof project !== "string" || !PROJECT.test(project)) return post(ws, { type: "refused", id, error: "bad_project" });
    if (type === "take") {
      // Live means the node has been sent every Stop it hasn't answered there, so it starts nothing
      // before hearing them, and that its person was let in, so only real projects are noted below.
      if (!this.cursorOf(node, project)?.live) return post(ws, { type: "answer", id, project, status: 409, body: { error: "not_live" } });
      // Noted first, so a revoke that lands meanwhile finds it.
      this.sql.exec("INSERT INTO work (node, project, user) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", node, project, user);
    }
    let answer: Answer;
    try {
      answer = (await rooms.get(rooms.idFromName(project)).nodeWork(user, node, type, id, fields)) as Answer;
    } catch (e) {
      console.error("passing on a node's work failed:", e);
      // It may have been stored: the same id sent again gets its answer.
      answer = { status: 503, body: { error: "unavailable" } };
    }
    // Noted again, in case the project was forgotten while the take was out.
    if (type === "take" && answer.status === 200 && this.accepts(node)) this.sql.exec("INSERT INTO work (node, project, user) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", node, project, user);
    if (type === "take" && !this.accepts(node)) {
      // Revoked while the take was out, which may have landed after the project was told.
      this.sql.exec("INSERT OR REPLACE INTO work (node, project, user, tell) VALUES (?, ?, ?, ?)", node, project, user, Date.now());
      await this.schedule();
    }
    post(ws, { type: "answer", id, project, status: answer.status, body: answer.body });
  }

  /** Renews the leases a ping names, and answers for each project which of them the node lost and
   *  what was stopped, with the ping's `id` when it has one, since the same message also comes unasked.
   *  A project that can't be asked isn't answered for: the next ping asks again. */
  private async renew(ws: WebSocket, user: string, node: string, held: unknown, id: unknown) {
    const rooms = this.env.ROOMS;
    const ok = Array.isArray(held) && held.length <= HELD_MAX && held.every((h) => h && typeof h === "object" && typeof h.project === "string" && PROJECT.test(h.project) && typeof h.task === "string" && Number.isSafeInteger(h.fence));
    if (!rooms || !ok) return post(ws, { type: "refused", error: "bad_held" });
    const by = new Map<string, Pick<Lease, "task" | "fence">[]>();
    for (const { project, task, fence } of held as (Pick<Lease, "task" | "fence"> & { project: string })[]) by.set(project, [...(by.get(project) ?? []), { task, fence }]);
    await Promise.all([...by].map(async ([project, tasks]) => {
      try {
        const { lost, stops } = await rooms.get(rooms.idFromName(project)).nodeRenew(user, node, tasks);
        post(ws, { type: "leases", project, lost, stops, ...(Number.isSafeInteger(id) && { ping: id }) });
      } catch (e) {
        console.error("renewing a node's leases failed:", e);
      }
    }));
  }

  /** Tells the projects a revoked node took work in that it will never answer for it, until each has heard. */
  private async tellRevoked(now: number) {
    const rooms = this.env.ROOMS;
    if (!rooms) return;
    const due = this.sql.exec<{ node: string; project: string; user: string }>("UPDATE work SET tell = ?2 WHERE tell <= ?1 RETURNING node, project, user", now, now + TELL_AGAIN_MS).toArray();
    await Promise.all(due.map(async ({ node, project, user }) => {
      try {
        await rooms.get(rooms.idFromName(project)).nodeRemoved(user, node);
        this.sql.exec("DELETE FROM work WHERE node = ? AND project = ? AND tell = ?", node, project, now + TELL_AGAIN_MS);
      } catch (e) {
        console.error("telling a project its node was revoked failed:", e);
      }
    }));
  }

  /** A challenge the Mac app has its node sign to pair. Each is answered once, within CHALLENGE_MS. */
  challenge(): Promise<Refusable<{ nonce: string; expires: number }>> {
    return refusable(() => this.newChallenge());
  }

  private newChallenge(): { nonce: string; expires: number } {
    const now = Date.now();
    if (!this.made) this.make();
    this.sql.exec("DELETE FROM challenges WHERE expires <= ?", now);
    if (this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM challenges").one().n >= CHALLENGES_MAX) throw new NodeRefused("too_many_challenges");
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const expires = now + CHALLENGE_MS;
    this.sql.exec("INSERT INTO challenges (nonce, expires) VALUES (?, ?)", nonce, expires);
    return { nonce, expires };
  }

  /** Pairs `key` to `user`, who is signed in, when the node's signature shows it holds the private
   *  half. A key the Mac already had paired is revoked as `replaced`: a reinstall or a lost Keychain
   *  leaves one key per Mac. A revoked key never pairs again. */
  async pair(user: string, body: unknown): Promise<Refusable<NodeInfo>> {
    return refusable(() => this.pairKey(user, body));
  }

  private async pairKey(user: string, body: unknown): Promise<NodeInfo> {
    const { key, machine, name, nonce, sig } = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const raw = typeof key === "string" ? bytes(key) : null;
    // One spelling per key: base64url's spare bits give 32 bytes four, and a revoked key is known by its text.
    if (typeof key !== "string" || raw?.length !== 32 || b64url(raw) !== key) throw new NodeRefused("bad_key");
    if (typeof machine !== "string" || !MACHINE.test(machine)) throw new NodeRefused("bad_machine");
    if (typeof name !== "string" || !name.trim() || name.length > 100) throw new NodeRefused("bad_name");
    if (typeof nonce !== "string" || !NONCE.test(nonce)) throw new NodeRefused("bad_nonce");
    const ok = await signedBy(key, pairing(user, nonce, machine, key), sig);
    const id = await nodeId(key);
    if (!this.made) this.make();
    // From here no await, so the challenge is spent and the key paired in one step.
    const spent = this.sql.exec("DELETE FROM challenges WHERE nonce = ? AND expires > ? RETURNING nonce", nonce, Date.now()).toArray().length > 0;
    if (!spent) throw new NodeRefused("bad_nonce");
    if (!ok) throw new NodeRefused("bad_signature");
    const paired = this.ctx.storage.transactionSync(() => {
      const was = this.row(id);
      if (was?.revoked) throw new NodeRefused("key_revoked");
      if (!was) {
        if (this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM nodes WHERE revoked IS NULL").one().n >= NODES_MAX) throw new NodeRefused("too_many_nodes");
        for (const old of this.sql.exec<NodeRow>("SELECT * FROM nodes WHERE machine = ? AND revoked IS NULL", machine).toArray()) this.revokeRow(old, "replaced");
        this.sql.exec("INSERT INTO nodes (id, key, machine, name, paired) VALUES (?, ?, ?, ?, ?)", id, key, machine, name.trim(), Date.now());
        this.note("paired", id, { machine, name: name.trim() });
      } else if (was.machine !== machine) {
        throw new NodeRefused("key_on_another_machine");
      }
      return this.info(this.row(id)!);
    });
    await this.schedule();
    return paired;
  }

  /** Every node the person paired, revoked ones too, newest first. */
  list(): NodeInfo[] {
    if (!this.made) return [];
    return this.sql.exec<NodeRow>("SELECT * FROM nodes ORDER BY paired DESC").toArray().map((r) => this.info(r));
  }

  /** Stops accepting a node's key and ends its connections. */
  revoke(id: string): Promise<Refusable<NodeInfo>> {
    return refusable(() => this.revokeNode(id));
  }

  private async revokeNode(id: string): Promise<NodeInfo> {
    const r = this.row(id);
    if (!r) throw new NodeRefused("no_node");
    if (!r.revoked) this.ctx.storage.transactionSync(() => this.revokeRow(r, "revoked"));
    await this.schedule();
    return this.info(this.row(id)!);
  }

  /** Revokes every node of the person's, whose account is being deleted: no key of theirs connects again. */
  async revokeAll(): Promise<void> {
    if (!this.made) return;
    this.ctx.storage.transactionSync(() => {
      for (const r of this.sql.exec<NodeRow>("SELECT * FROM nodes WHERE revoked IS NULL").toArray()) this.revokeRow(r, "account_deleted");
    });
    await this.schedule();
  }

  /** What was paired and revoked, oldest first: the person's record of who could act as their Macs. */
  changes(): { at: number; kind: string; node: string; data: unknown }[] {
    if (!this.made) return [];
    return this.sql.exec<{ at: number; kind: string; node: string; data: string }>("SELECT * FROM changes ORDER BY rowid").toArray().map((c) => ({ ...c, data: JSON.parse(c.data) }));
  }

  private revokeRow(r: NodeRow, reason: string) {
    this.sql.exec("UPDATE nodes SET revoked = ?, reason = ? WHERE id = ?", Date.now(), reason, r.id);
    this.note(reason, r.id, { machine: r.machine, name: r.name });
    // The alarm tells them, so it isn't lost if this object stops first.
    this.sql.exec("UPDATE work SET tell = ? WHERE node = ?", Date.now(), r.id);
    for (const ws of this.sockets(r.id)) shut(ws, CLOSE_REVOKED, "revoked");
    void this.endData(r.id);
  }

  /** Tells `node`'s data connection that its key was revoked, trying again a few times. A call that
   *  never lands is caught by the data connection's own check of its key (`NodeData.alarm`). */
  private async endData(node: string, tries = 3) {
    const data = this.env.NODE_DATA;
    if (!data) return;
    for (let i = 1; ; i++) {
      try {
        return await data.get(data.idFromName(`${this.ctx.id}/${node}`)).revoked();
      } catch (e) {
        if (i >= tries) return console.error("closing a revoked node's data connection failed:", e);
        await scheduler.wait(1000 * i);
      }
    }
  }

  /** Whether `node` is paired and its key still accepted. */
  accepts(node: string): boolean {
    const r = this.row(node);
    return !!r && !r.revoked;
  }

  /** Whether `sig` is `node`'s signature over `message` and its key is still accepted: how a data
   *  connection, which runs apart from this object, signs in. */
  async admits(node: string, message: string, sig: unknown): Promise<boolean> {
    const r = this.row(node);
    if (!r || r.revoked || !(await signedBy(r.key, message, sig))) return false;
    return !this.row(node)!.revoked;
  }

  private note(kind: string, node: string, data: Record<string, unknown>) {
    this.sql.exec("INSERT INTO changes (at, kind, node, data) VALUES (?, ?, ?, ?)", Date.now(), kind, node, JSON.stringify(data));
  }

  private row(id: string): NodeRow | undefined {
    if (!this.made) return undefined;
    return this.sql.exec<NodeRow>("SELECT * FROM nodes WHERE id = ?", id).toArray()[0];
  }

  private info(r: NodeRow): NodeInfo {
    return {
      id: r.id, key: r.key, machine: r.machine, name: r.name, paired: r.paired, seen: r.seen,
      online: !r.revoked && this.sockets(r.id).length > 0,
      ...(r.revoked && { revoked: { at: r.revoked, reason: r.reason! } }),
    };
  }

  /** The authenticated, open control connections of `node`. */
  private sockets(node: string): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      const att = ws.deserializeAttachment() as Attachment;
      return ws.readyState === WebSocket.OPEN && !att.closed && att.node === node;
    });
  }

  /** A node's control connection for `user`. It is sent a challenge, and must answer it signed with a
   *  paired key before the deadline; nothing else is read until then. */
  async fetch(request: Request): Promise<Response> {
    const user = new URL(request.url).searchParams.get("user") ?? "";
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return Response.json({ error: "upgrade_required" }, { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
    server.serializeAttachment({ server: serverOrigin(request, this.env), user, nonce } satisfies Attachment);
    post(server, { type: "challenge", nonce });
    closeUnlessSignedIn(server, this.env, (att) => !!(att as Attachment).node);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment;
    if (att.closed) return;
    if (!att.node && pastSignIn(message)) return shut(ws, 1009, "sign in first");
    let msg: Record<string, unknown>;
    try {
      if (typeof message !== "string") throw new Error("binary");
      msg = JSON.parse(message);
      if (!msg || typeof msg !== "object") throw new Error("not an object");
    } catch {
      return shut(ws, 1007, "frames are JSON text");
    }
    if (!att.node) return this.authenticate(ws, att, msg);
    const now = Date.now();
    att.seen = now;
    ws.serializeAttachment(att);
    this.sql.exec("UPDATE nodes SET seen = ? WHERE id = ?", now, att.node);
    if (msg.type === "ping") post(ws, { type: "pong", at: now });
    await this.schedule();
    if (msg.type === "ping" && msg.held !== undefined) await this.renew(ws, att.user, att.node, msg.held, msg.id);
    else if (msg.type === "take" || msg.type === "finish" || msg.type === "stopped") await this.work(ws, att.user, att.node, msg.type, msg);
    else if (msg.type === "attach") await this.attach(ws, att.node, msg);
    else if (msg.type === "detach" && typeof msg.project === "string") this.sql.exec("DELETE FROM cursors WHERE node = ? AND project = ?", att.node, msg.project);
  }

  private async authenticate(ws: WebSocket, att: Attachment, msg: Record<string, unknown>) {
    const id = typeof msg.node === "string" ? msg.node : "";
    const r = msg.type === "auth" ? this.row(id) : undefined;
    if (!r || r.revoked || !(await signedBy(r.key, connecting(att.server, att.user, r.id, att.nonce), msg.sig))) {
      return shut(ws, r?.revoked ? CLOSE_REVOKED : 4001, r?.revoked ? "revoked" : "unauthorized");
    }
    // Read again after the await: a revoke or another connection may have landed meanwhile.
    if ((ws.deserializeAttachment() as Attachment).closed) return;
    if (this.row(id)!.revoked) return shut(ws, CLOSE_REVOKED, "revoked");
    for (const old of this.sockets(id)) shut(old, CLOSE_REPLACED, "replaced");
    // A new connection attaches afresh, each project from the number the node has.
    this.sql.exec("DELETE FROM cursors WHERE node = ?", id);
    const now = Date.now();
    ws.serializeAttachment({ ...att, node: id, seen: now } satisfies Attachment);
    this.sql.exec("UPDATE nodes SET seen = ? WHERE id = ?", now, id);
    const { ping, offline } = timing(this.env);
    post(ws, { type: "hello", node: id, ping_ms: ping, offline_ms: offline, lease_ms: leaseMs(this.env) });
    await this.schedule();
    const took = this.sql.exec<{ project: string }>("SELECT project FROM work WHERE node = ? AND tell IS NULL", id).toArray();
    await Promise.all(took.map(({ project }) => this.tellStops(id, project).catch((e) => console.error("reading a node's Stops failed:", e))));
  }

  /** Wakes for the earliest node falling silent or project to tell of a revoked node. */
  private async schedule() {
    const { offline } = timing(this.env);
    let next = this.sql.exec<{ at: number | null }>("SELECT min(tell) AS at FROM work").one().at ?? Infinity;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (ws.readyState !== WebSocket.OPEN || att.closed || !att.node) continue;
      next = Math.min(next, att.seen! + offline);
    }
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }

  /** Closes the connections of nodes silent for too long: they are offline. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const { offline } = timing(this.env);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.closed) continue;
      if (att.node && att.seen! + offline <= now) shut(ws, CLOSE_SILENT, "no ping");
    }
    await this.tellRevoked(now);
    await this.schedule();
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "bye");
    } catch {
      // Already closed.
    }
  }
}

/** Closes a socket from the server's side; what its client sends from then on is ignored. */
export function shut(ws: WebSocket, code: number, reason: string) {
  const att = ws.deserializeAttachment() as object;
  ws.serializeAttachment({ ...att, closed: true });
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

/** Closes a new connection that hasn't signed in in time. By a timer, not the object's alarm: an alarm
 *  is stored, and a connection stores nothing until it has signed in. The object stays in memory
 *  while a timer is set, and a connection doesn't outlive a restart of it. */
export function closeUnlessSignedIn(ws: WebSocket, env: { AUTH_TIMEOUT_MS?: string }, signedIn: (att: unknown) => boolean) {
  setTimeout(() => {
    const att = ws.deserializeAttachment() as { closed?: true };
    if (!att.closed && !signedIn(att)) shut(ws, 4001, "auth timeout");
  }, Number(env.AUTH_TIMEOUT_MS) || AUTH_TIMEOUT_MS);
}

export function post(ws: WebSocket, msg: unknown) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // Closed between the check and the send.
  }
}

interface RateLimiter { limit(options: { key: string }): Promise<{ success: boolean }> }
export interface NodeRoutesEnv extends ClerkEnv, NodeEnv {
  NODES: DurableObjectNamespace<NodeHub>;
  ROOMS_RL?: RateLimiter;
}

/** `/api/nodes…`: the person's own Macs, read and changed with their sign-in, and each node's
 *  connection, which signs in with its key alone. */
export async function nodes(request: Request, env: NodeRoutesEnv, path: string): Promise<Response> {
  const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
  const limited = async (key: string) => !!env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key })).success;
  const method = request.method;
  if (path === "/data") {
    const params = new URL(request.url).searchParams;
    const [user, node] = [params.get("user") ?? "", params.get("node") ?? ""];
    if (!USER.test(user) || !/^n-[0-9a-f]{16}$/.test(node) || !env.NODE_DATA) return json({ error: "bad_node" }, 400);
    if (await limited(`node-data:${senderAddress(request)}`)) return json({ error: "rate_limited" }, 429);
    return env.NODE_DATA.get(env.NODE_DATA.idFromName(dataName(env, user, node))).fetch(request);
  }
  if (path === "/connect") {
    const user = new URL(request.url).searchParams.get("user") ?? "";
    if (!USER.test(user)) return json({ error: "bad_user" }, 400);
    if (await limited(`node-connect:${senderAddress(request)}`)) return json({ error: "rate_limited" }, 429);
    return env.NODES.get(env.NODES.idFromName(user)).fetch(request);
  }
  const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!token) return json({ error: "unauthorized" }, 401);
  const hub = env.NODES.get(env.NODES.idFromName(token.user));
  const one = /^\/(n-[0-9a-f]{16})$/.exec(path);
  const answer = <T>(r: Refusable<T>, wrap: (ok: T) => unknown, status = 200) =>
    "error" in r ? json({ error: r.error }, REFUSALS[r.error] ?? 400) : json(wrap(r.ok), status);
  if (path === "" && method === "GET") return json({ nodes: await hub.list(), ...timingOf(env) });
  if (path === "/changes" && method === "GET") return json({ changes: await hub.changes() });
  if (path === "/challenge" && method === "POST") {
    if (await limited(`node-pair:${token.user}`)) return json({ error: "rate_limited" }, 429);
    return answer(await hub.challenge(), (c) => c, 201);
  }
  if (path === "" && method === "POST") {
    const read = await jsonWithin<unknown>(request);
    if (read instanceof Response) return read;
    return answer(await hub.pair(token.user, read.body), (node) => ({ node, ...timingOf(env) }), 201);
  }
  if (one && method === "DELETE") return answer(await hub.revoke(one[1]), (node) => ({ node }));
  return json({ error: "not_found" }, 404);
}

const timingOf = (env: NodeEnv) => {
  const { ping, offline } = timing(env);
  return { ping_ms: ping, offline_ms: offline };
};

/** The status of each refusal the hub makes. */
const REFUSALS: Record<string, number> = {
  bad_key: 400, bad_machine: 400, bad_name: 400, bad_nonce: 400, bad_signature: 403, key_revoked: 409,
  key_on_another_machine: 409, too_many_nodes: 409, too_many_challenges: 429, no_node: 404,
};
