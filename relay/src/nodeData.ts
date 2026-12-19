// A node's data connection: agent output and file transfers, kept off the control connection so a
// large transfer can't hold up a message or a Stop. Each node's is its own Durable Object, apart from
// the person's NodeHub, which runs the control connections: a busy data connection never shares an
// event loop with one. It signs in as the control connection does, with the node's key.

import { DurableObject } from "cloudflare:workers";
import { serverOrigin, type NodeHub } from "./nodes";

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
const AUTH_TIMEOUT_MS = 5000;

interface Attachment { server: string; user: string; node: string; nonce: string; deadline: number; authed?: true; closed?: true }

export class NodeData extends DurableObject<NodeDataEnv> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const [user, node] = [url.searchParams.get("user") ?? "", url.searchParams.get("node") ?? ""];
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return Response.json({ error: "upgrade_required" }, { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const deadline = Date.now() + (Number(this.env.AUTH_TIMEOUT_MS) || AUTH_TIMEOUT_MS);
    server.serializeAttachment({ server: serverOrigin(request, this.env), user, node, nonce, deadline } satisfies Attachment);
    server.send(JSON.stringify({ type: "challenge", nonce }));
    await this.ctx.storage.setAlarm(deadline);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment;
    if (att.closed) return;
    if (!att.authed) {
      let msg: Record<string, unknown> = {};
      try {
        msg = typeof message === "string" ? JSON.parse(message) : {};
      } catch {
        // Refused below.
      }
      const hub = this.env.NODES;
      const ok = msg?.type === "auth" && !!hub && (await hub.get(hub.idFromName(att.user)).admits(att.node, dataConnecting(att.server, att.user, att.node, att.nonce), msg.sig));
      if (!ok) return shut(ws, 4001, "unauthorized");
      if ((ws.deserializeAttachment() as Attachment).closed) return;
      for (const old of this.open()) shut(old, 4009, "replaced");
      ws.serializeAttachment({ ...att, authed: true } satisfies Attachment);
      return send(ws, { type: "hello", node: att.node, part_bytes: PART_BYTES });
    }
    // A part of a transfer. Nothing on the server reads them yet: each is acknowledged, so the node
    // sends the next only as the last arrives.
    const bytes = typeof message === "string" ? new TextEncoder().encode(message).length : message.byteLength;
    if (bytes > PART_BYTES + 1024) return shut(ws, 1009, "part too large");
    send(ws, { type: "ack", bytes });
  }

  /** The node's key was revoked: its data connection ends with its control connection. */
  revoked(): void {
    for (const ws of this.ctx.getWebSockets()) shut(ws, 4003, "revoked");
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (!att.authed && !att.closed && att.deadline <= now) shut(ws, 4001, "auth timeout");
    }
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

function shut(ws: WebSocket, code: number, reason: string) {
  ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), closed: true });
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

function send(ws: WebSocket, msg: unknown) {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // Closed meanwhile.
  }
}
