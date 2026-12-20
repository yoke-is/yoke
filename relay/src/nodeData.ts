// A node's data connection: agent output and file transfers, kept off the control connection so a
// large transfer can't hold up a message or a Stop. Each node's is its own Durable Object, apart from
// the person's NodeHub, which runs the control connections: a busy data connection never shares an
// event loop with one. It signs in as the control connection does, with the node's key.

import { DurableObject } from "cloudflare:workers";
import { AUTH_TIMEOUT_MS, b64url, post, serverOrigin, shut, type NodeHub } from "./nodes";

export interface NodeDataEnv {
  NODES?: DurableObjectNamespace<NodeHub>;
  AUTH_TIMEOUT_MS?: string;
  NODE_SERVER_ORIGIN?: string;
}

/** What a node signs to open it, naming the server it dialed as `connecting` does. */
export const dataConnecting = (server: string, user: string, node: string, nonce: string) => `yoke-node-data/1\n${server}\n${user}\n${node}\n${nonce}`;

/** The data connection of `node`, one of `user`'s: named so only that node's connections meet in it. */
export const dataName = (env: { NODES: DurableObjectNamespace<NodeHub> }, user: string, node: string) => `${env.NODES.idFromName(user)}/${node}`;

/** The most one message may carry. Larger transfers go in parts. */
export const PART_BYTES = 1024 * 1024;
/** The most a frame may carry before the node has signed in: an auth frame is about 150 bytes. */
const AUTH_FRAME_MAX = 1024;
/** How often an open connection asks the node's NodeHub whether its key is still accepted, in case
 *  the hub's word of a revoke never arrived. */
export const RECHECK_MS = 60_000;

interface Attachment { server: string; user: string; node: string; nonce: string; deadline: number; authed?: true; closed?: true }

export class NodeData extends DurableObject<NodeDataEnv> {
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
    // A part of a transfer. Nothing on the server reads them yet: each is acknowledged, so the node
    // sends the next only as the last arrives.
    if (length > PART_BYTES + 1024) return shut(ws, 1009, "part too large");
    const bytes = typeof message === "string" ? new TextEncoder().encode(message).length : length;
    if (bytes > PART_BYTES + 1024) return shut(ws, 1009, "part too large");
    post(ws, { type: "ack", bytes });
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
