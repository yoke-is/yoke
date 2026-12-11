import { DurableObject } from "cloudflare:workers";

export const FRAME_TYPES = ["send", "event", "beads", "agents", "presence", "ack", "yjs"] as const;
export type FrameType = (typeof FRAME_TYPES)[number];
// Everything else (event, beads, agents, ack) is the host's to say.
const GUEST_TYPES: ReadonlySet<string> = new Set(["send", "presence", "yjs"]);

export const AUTH_TIMEOUT_MS = 5_000;
export const BACKLOG_MAX = 500;
export const BACKLOG_MS = 24 * 60 * 60 * 1000;
export const INVITE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_BODY = 256 * 1024;
export const NAME_MAX = 40;
/** Stored `send` frames a member may have waiting before the host admits them. */
export const HELD_MAX = 20;
export const HOST = "host";
/** The `from` of frames the relay itself writes. No client can send these. */
export const RELAY = "relay";

export interface Frame {
  v: 1;
  seq?: number;
  from: string;
  type: FrameType | "member";
  body: string;
  // A `member` frame's plaintext: the relay has no room key, so it can't seal them.
  member?: string;
  name?: string;
}

type Role = "host" | "guest";

// Kept on each socket so it survives hibernation.
interface Attachment {
  deadline: number;
  member?: string;
  role?: Role;
  admitted?: boolean;
  since?: number;
}

interface RoomEnv {
  AUTH_TIMEOUT_MS?: string;
}

export function randomToken(bytes = 32): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** A display name as D14 allows it: trimmed, 1–40 characters, no line breaks, brackets or control characters. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (!name || [...name].length > NAME_MAX) return null;
  if (/[\p{Cc}\p{Zl}\p{Zp}[\]{}<>()]/u.test(name)) return null;
  return name;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const error = (code: string, status: number) => json({ error: code }, status);

export class Room extends DurableObject<RoomEnv> {
  private sql: SqlStorage;
  private seq: number;

  constructor(ctx: DurableObjectState, env: RoomEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.seq = Number(this.meta("seq") ?? 0);
  }

  // A probe for a room that doesn't exist must not create storage, so the schema is made only by init().
  private exists(): boolean {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'meta'").toArray().length > 0;
  }

  private meta(k: string): string | undefined {
    if (!this.exists()) return undefined;
    return this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v;
  }

  private setMeta(k: string, v: string) {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }

  /** Called once by the Worker when it creates the room. False if the room already exists. */
  async init(hostHash: string): Promise<boolean> {
    if (this.meta("host")) return false;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, admitted INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS frames (seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, frame TEXT NOT NULL);
    `);
    this.setMeta("host", hostHash);
    return true;
  }

  private async who(token: unknown): Promise<{ member: string; role: Role; admitted: boolean } | null> {
    if (typeof token !== "string" || !token) return null;
    const hash = await sha256(token);
    if (hash === this.meta("host")) return { member: HOST, role: "host", admitted: true };
    const row = this.sql
      .exec<{ id: string; admitted: number }>("SELECT id, admitted FROM members WHERE token_hash = ?", hash)
      .toArray()[0];
    return row ? { member: row.id, role: "guest", admitted: row.admitted === 1 } : null;
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.meta("host")) return error("no_room", 404);
    const { pathname } = new URL(request.url);
    const method = request.method;

    if (pathname === "/ws") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return error("upgrade_required", 426);
      return this.accept();
    }
    if (pathname === "/redeem" && method === "POST") return this.redeem(request);

    // Everything below is the host's alone.
    const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const caller = await this.who(bearer);
    if (!caller) return error("unauthorized", 401);
    if (caller.role !== "host") return error("host_only", 403);

    if (pathname === "/invites" && method === "POST") {
      const id = randomHex(8);
      const secret = randomToken();
      const expires = Date.now() + INVITE_MS;
      this.sql.exec("INSERT INTO invites (id, hash, expires) VALUES (?, ?, ?)", id, await sha256(secret), expires);
      return json({ id, secret, expires }, 201);
    }
    let m = pathname.match(/^\/invites\/([0-9a-f]{16})$/);
    if (m && method === "DELETE") {
      const n = this.sql.exec("DELETE FROM invites WHERE id = ?", m[1]).rowsWritten;
      return n ? new Response(null, { status: 204 }) : error("no_invite", 404);
    }
    if (pathname === "/members" && method === "GET") {
      const members = this.sql
        .exec<{ id: string; name: string; admitted: number; created: number }>(
          "SELECT id, name, admitted, created FROM members ORDER BY created",
        )
        .toArray()
        .map((r) => ({ ...r, admitted: r.admitted === 1, online: this.sockets(r.id).length > 0 }));
      return json({ members });
    }
    m = pathname.match(/^\/members\/(m_[0-9a-f]{16})\/admit$/);
    if (m && method === "POST") return this.admit(m[1]);
    m = pathname.match(/^\/members\/(m_[0-9a-f]{16})$/);
    if (m && method === "DELETE") {
      const n = this.sql.exec("DELETE FROM members WHERE id = ?", m[1]).rowsWritten;
      if (!n) return error("no_member", 404);
      this.sql.exec(
        "DELETE FROM frames WHERE json_extract(frame, '$.from') = ?1 OR json_extract(frame, '$.member') = ?1",
        m[1],
      );
      // Every socket of theirs, including one already closing whose client withholds the close reply.
      for (const ws of this.ctx.getWebSockets()) {
        if ((ws.deserializeAttachment() as Attachment).member !== m[1]) continue;
        ws.serializeAttachment({ deadline: 0 } satisfies Attachment);
        ws.close(4003, "revoked");
      }
      return new Response(null, { status: 204 });
    }
    return error("not_found", 404);
  }

  private async redeem(request: Request): Promise<Response> {
    const body = await request.json<{ invite?: unknown; name?: unknown }>().catch(() => null);
    const name = cleanName(body?.name);
    if (!name) return error("bad_name", 400);
    if (typeof body?.invite !== "string") return error("bad_invite", 400);
    const hash = await sha256(body.invite);
    const invite = this.sql
      .exec<{ id: string; expires: number; used: number }>("SELECT id, expires, used FROM invites WHERE hash = ?", hash)
      .toArray()[0];
    if (!invite || invite.used) return error("invite_used_or_unknown", 403);
    if (invite.expires <= Date.now()) return error("invite_expired", 410);
    this.sql.exec("UPDATE invites SET used = 1 WHERE id = ?", invite.id);
    const member = "m_" + randomHex(8);
    const token = randomToken();
    this.sql.exec(
      "INSERT INTO members (id, name, token_hash, created) VALUES (?, ?, ?, ?)",
      member, name, await sha256(token), Date.now(),
    );
    // So the host can offer Admit without polling /members. It ages out of the backlog like any frame,
    // so a host back after longer than that reads /members once after its hello.
    this.forward({ v: 1, from: RELAY, type: "member", body: "", member, name });
    return json({ member, token, name }, 201);
  }

  private admit(member: string): Response {
    const n = this.sql.exec("UPDATE members SET admitted = 1 WHERE id = ?", member).rowsWritten;
    if (!n) return error("no_member", 404);
    for (const ws of this.sockets(member)) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.admitted) continue;
      att.admitted = true;
      ws.serializeAttachment(att);
      this.hello(ws, att);
      this.replay(ws, att);
    }
    return new Response(null, { status: 204 });
  }

  private async accept(): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const deadline = Date.now() + (Number(this.env.AUTH_TIMEOUT_MS) || AUTH_TIMEOUT_MS);
    server.serializeAttachment({ deadline } satisfies Attachment);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > deadline) await this.ctx.storage.setAlarm(deadline);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Closes sockets that never authenticated. */
  async alarm(): Promise<void> {
    const now = Date.now();
    let next = Infinity;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.member) continue;
      if (att.deadline <= now) ws.close(4001, "auth timeout");
      else next = Math.min(next, att.deadline);
    }
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }

  private sockets(member: string): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.OPEN && (ws.deserializeAttachment() as Attachment).member === member);
  }

  private hello(ws: WebSocket, att: Attachment) {
    post(ws, JSON.stringify({ v: 1, type: "hello", member: att.member, role: att.role, admitted: att.admitted, seq: this.seq }));
  }

  private replay(ws: WebSocket, att: Attachment) {
    const rows = this.sql.exec<{ frame: string }>(
      "SELECT frame FROM frames WHERE seq > ? AND ts >= ? ORDER BY seq",
      att.since ?? 0,
      Date.now() - BACKLOG_MS,
    );
    for (const { frame } of rows) if (deliverable(JSON.parse(frame), att)) post(ws, frame);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN) return;
    const att = ws.deserializeAttachment() as Attachment;
    let msg: Record<string, unknown>;
    try {
      if (typeof message !== "string") throw new Error("binary");
      msg = JSON.parse(message);
      if (typeof msg !== "object" || msg === null) throw new Error("not an object");
    } catch {
      ws.close(1007, "frames are JSON text");
      return;
    }

    if (!att.member) {
      const who = msg.type === "auth" ? await this.who(msg.token) : null;
      if (!who) {
        ws.close(4001, "unauthorized");
        return;
      }
      const since = Number(msg.since);
      Object.assign(att, who, { since: Number.isSafeInteger(since) && since > 0 ? since : 0 });
      ws.serializeAttachment(att);
      this.hello(ws, att);
      this.replay(ws, att);
      return;
    }

    const type = msg.type as FrameType;
    if (!FRAME_TYPES.includes(type)) return this.reject(ws, "bad_type");
    if (typeof msg.body !== "string" || msg.body.length > MAX_BODY) return this.reject(ws, "bad_body");
    if (att.role === "guest" && !GUEST_TYPES.has(type)) return this.reject(ws, "host_only");
    if (att.role === "guest" && !att.admitted) {
      if (type !== "send") return this.reject(ws, "not_admitted");
      const held = this.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM frames WHERE json_extract(frame, '$.from') = ? AND ts >= ?",
          att.member,
          Date.now() - BACKLOG_MS,
        )
        .one().n;
      if (held >= HELD_MAX) return this.reject(ws, "held_full");
    }

    // `from` comes from the authenticated socket, never from the frame (D14).
    this.forward({ v: 1, from: att.member!, type, body: msg.body }, ws);
  }

  /** Stores the frame (unless it is presence) and passes it to every socket that may see it. */
  private forward(frame: Frame, sender?: WebSocket) {
    if (frame.type !== "presence") frame.seq = this.store(frame);
    const text = JSON.stringify(frame);
    for (const other of this.ctx.getWebSockets()) {
      if (other !== sender && deliverable(frame, other.deserializeAttachment() as Attachment)) post(other, text);
    }
  }

  private reject(ws: WebSocket, code: string) {
    post(ws, JSON.stringify({ v: 1, type: "error", error: code }));
  }

  private store(frame: Frame): number {
    const seq = ++this.seq;
    frame.seq = seq;
    const now = Date.now();
    this.setMeta("seq", String(seq));
    this.sql.exec("INSERT INTO frames (seq, ts, frame) VALUES (?, ?, ?)", seq, now, JSON.stringify(frame));
    this.sql.exec("DELETE FROM frames WHERE seq <= ? OR ts < ?", seq - BACKLOG_MAX, now - BACKLOG_MS);
    return seq;
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "bye");
    } catch {
      // Already closed.
    }
  }
}

function post(ws: WebSocket, text: string) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(text);
  } catch {
    // Closed between the check and the send; it catches up from the backlog when it reconnects.
  }
}

/** Whether a socket should receive a frame: never its own, never unauthenticated or un-admitted, and `send` and `member` reach the host only. */
export function deliverable(frame: Frame, to: Attachment): boolean {
  if (!to.member || to.member === frame.from) return false;
  if (to.role === "host") return true;
  return !!to.admitted && frame.type !== "send" && frame.type !== "member";
}
