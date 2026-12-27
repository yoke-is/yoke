// A node's data connection: agent output and file transfers, kept off the control connection so a
// large transfer can't hold up a message or a Stop. Each node's is its own Durable Object, apart from
// the person's NodeHub, which runs the control connections: a busy data connection never shares an
// event loop with one. It signs in as the control connection does, with the node's key.

import { DurableObject } from "cloudflare:workers";
import { AUTH_TIMEOUT_MS, b64url, post, PROJECT, serverOrigin, shut, type NodeHub } from "./nodes";
import type { Room } from "./room";

export interface NodeDataEnv {
  NODES?: DurableObjectNamespace<NodeHub>;
  ROOMS?: DurableObjectNamespace<Room>;
  AUTH_TIMEOUT_MS?: string;
  NODE_SERVER_ORIGIN?: string;
}

/** What a node signs to open it, naming the server it dialed as `connecting` does. */
export const dataConnecting = (server: string, user: string, node: string, nonce: string) => `yoke-node-data/1\n${server}\n${user}\n${node}\n${nonce}`;

/** The data connection of `node`, one of `user`'s: named so only that node's connections meet in it. */
export const dataName = (env: { NODES: DurableObjectNamespace<NodeHub> }, user: string, node: string) => `${env.NODES.idFromName(user)}/${node}`;

/** The most one message may carry. Larger transfers go in parts. */
export const PART_BYTES = 1024 * 1024;
/** The most the line before a part's bytes may be. */
const HEAD_BYTES = 1024;
/** The most a frame may carry before the node has signed in: an auth frame is about 150 bytes. */
const AUTH_FRAME_MAX = 1024;
/** How often an open connection asks the node's NodeHub whether its key is still accepted, in case
 *  the hub's word of a revoke never arrived. */
export const RECHECK_MS = 60_000;

interface Output { agent: string; project: string; channel: string | null; offset: number; data: Uint8Array }

/** The part of an agent's output `message` carries, a line of JSON naming it and then its bytes, or null
 *  when it isn't one. */
function outputOf(message: string | ArrayBuffer): Output | null {
  if (typeof message === "string") return null;
  const frame = new Uint8Array(message);
  const line = frame.subarray(0, HEAD_BYTES).indexOf(10);
  if (line < 0) return null;
  try {
    const { type, agent, project, channel = null, offset, bytes } = JSON.parse(new TextDecoder().decode(frame.subarray(0, line))) as Record<string, unknown>;
    const data = frame.subarray(line + 1);
    const ok = type === "output" && typeof agent === "string" && /^[\w-]{1,64}$/.test(agent) && typeof project === "string" && PROJECT.test(project)
      && (channel === null || (typeof channel === "string" && /^[\w-]{1,64}$/.test(channel)))
      && Number.isSafeInteger(offset) && (offset as number) >= 0 && Number.isSafeInteger((offset as number) + data.length) && bytes === data.length;
    return ok ? { agent: agent as string, project: project as string, channel, offset: offset as number, data } : null;
  } catch {
    return null;
  }
}

interface Attachment { server: string; user: string; node: string; nonce: string; deadline: number; authed?: true; closed?: true }

export class NodeData extends DurableObject<NodeDataEnv> {
  /** The parts taken so far, kept one after another: one sent again must not be overtaken by its first try. */
  private keeping: Promise<unknown> = Promise.resolve();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const [user, node] = [url.searchParams.get("user") ?? "", url.searchParams.get("node") ?? ""];
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return Response.json({ error: "upgrade_required" }, { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const deadline = Date.now() + (Number(this.env.AUTH_TIMEOUT_MS) || AUTH_TIMEOUT_MS);
    server.serializeAttachment({ server: serverOrigin(request, this.env), user, node, nonce, deadline } satisfies Attachment);
    post(server, { type: "challenge", nonce });
    await this.schedule();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment;
    if (att.closed) return;
    // A string's UTF-16 length never exceeds its UTF-8 size, so a frame too long by it is too large.
    const length = typeof message === "string" ? message.length : message.byteLength;
    if (!att.authed) {
      if (length > AUTH_FRAME_MAX) return shut(ws, 1009, "sign in first");
      if (typeof message !== "string") return shut(ws, 4001, "unauthorized");
      let msg: Record<string, unknown> = {};
      try {
        msg = JSON.parse(message);
      } catch {
        // Refused below.
      }
      const hub = this.env.NODES;
      const ok = msg?.type === "auth" && !!hub && (await hub.get(hub.idFromName(att.user)).admits(att.node, dataConnecting(att.server, att.user, att.node, att.nonce), msg.sig));
      if (!ok) return shut(ws, 4001, "unauthorized");
      if ((ws.deserializeAttachment() as Attachment).closed) return;
      for (const old of this.open()) shut(old, 4009, "replaced");
      ws.serializeAttachment({ ...att, authed: true } satisfies Attachment);
      post(ws, { type: "hello", node: att.node, part_bytes: PART_BYTES });
      return this.schedule();
    }
    if (length > PART_BYTES + HEAD_BYTES) return shut(ws, 1009, "part too large");
    const bytes = typeof message === "string" ? new TextEncoder().encode(message).length : length;
    if (bytes > PART_BYTES + HEAD_BYTES) return shut(ws, 1009, "part too large");
    const kept = this.keeping.then(() => this.keep(ws, message));
    this.keeping = kept.catch(() => {});
    let refused: string | null;
    try {
      refused = await kept;
    } catch (e) {
      // Not acknowledged, so the node sends it again on its next connection.
      console.error("keeping a part of an agent's output failed:", e);
      return shut(ws, 1013, "try again");
    }
    // One refused is answered for too: the node goes on to its other projects' output.
    post(ws, { type: "ack", bytes, ...(refused && { refused }) });
  }

  /** Has the project a part names keep it, or says why it wasn't kept. */
  private async keep(ws: WebSocket, message: string | ArrayBuffer): Promise<string | null> {
    const { user, node, closed } = ws.deserializeAttachment() as Attachment;
    if (closed) return "closed";
    const part = outputOf(message);
    if (!part) return "bad_part";
    const rooms = this.env.ROOMS;
    if (!rooms) throw new Error("no rooms");
    return rooms.get(rooms.idFromName(part.project)).keepOutput(user, node, part.agent, part.channel, part.offset, part.data);
  }

  /** The node's key was revoked: its data connection ends with its control connection. */
  revoked(): void {
    for (const ws of this.ctx.getWebSockets()) shut(ws, 4003, "revoked");
  }

  /** Closes connections that missed their sign-in deadline, and asks the hub again about the key of
   *  the one signed in. */
  async alarm(): Promise<void> {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (!att.authed && !att.closed && att.deadline <= now) shut(ws, 4001, "auth timeout");
    }
    const hub = this.env.NODES;
    try {
      for (const ws of this.open()) {
        const { user, node } = ws.deserializeAttachment() as Attachment;
        try {
          if (hub && !(await hub.get(hub.idFromName(user)).accepts(node))) shut(ws, 4003, "revoked");
        } catch (e) {
          // Kept open until the next check can ask.
          console.error("checking a data connection's key failed:", e);
        }
      }
    } finally {
      await this.schedule();
    }
  }

  /** Wakes for the earliest sign-in deadline, or for the next check of the key while one is signed in.
   *  An alarm set for sooner is kept. */
  private async schedule() {
    let next = Infinity;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (ws.readyState !== WebSocket.OPEN || att.closed) continue;
      next = Math.min(next, att.authed ? Date.now() + RECHECK_MS : att.deadline);
    }
    const set = await this.ctx.storage.getAlarm();
    if (set !== null) next = Math.min(next, set);
    if (next !== Infinity && next !== set) await this.ctx.storage.setAlarm(next);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "bye");
    } catch {
      // Already closed.
    }
  }

  private open(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      const att = ws.deserializeAttachment() as Attachment;
      return ws.readyState === WebSocket.OPEN && att.authed && !att.closed;
    });
  }
}
