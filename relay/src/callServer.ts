import type { Can } from "../../src/callFormats";

/** The server that carries calls: LiveKit's, hosted or your own. Calls are off unless all three are set. */
export interface CallServerEnv {
  /** Its address, `wss://…`. Only a server on this machine may be `ws://`. */
  LIVEKIT_URL?: string;
  LIVEKIT_API_KEY?: string;
  LIVEKIT_API_SECRET?: string;
}

/** How long someone has to use a pass to come in. The call server renews it while they are there. */
export const PASS_MS = 120_000;
/** How long the call server has to answer one request. */
export const REQUEST_MS = 10_000;
/** How long the call server keeps a room nobody is in: longer than the relay keeps its call. */
const ROOM_EMPTY_S = 300;

/** Whether the server lets someone in to a room nobody made. `makes`: it does, so a pass to a
 *  deleted room would open it again. `unknown`: it didn't answer, or not in words this knows. */
export type JoinRule = "refuses" | "makes" | "unknown";

const encoder = new TextEncoder();
export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const encoded = (value: unknown) => base64url(encoder.encode(JSON.stringify(value)));

/** The server's address, or undefined for one a pass mustn't be sent to. */
function address(url: string): URL | undefined {
  let at: URL;
  try {
    at = new URL(url);
  } catch {
    return;
  }
  const here = /^(localhost|127(\.\d+){3}|\[::1\])$/.test(at.hostname);
  return at.protocol === "wss:" || (at.protocol === "ws:" && here) ? at : undefined;
}

/** What is logged names the request and how it failed, never what was sent or answered. */
const log = (what: string, how: string) => console.error(`calls: ${what} failed: ${how}`);

export class CallServer {
  private constructor(readonly url: string, private key: string, private secret: string) {}

  /** The configured server, or null while calls are off. */
  static from(env: CallServerEnv): CallServer | null {
    const { LIVEKIT_URL: url, LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = env;
    if (!url || !key || !secret) return null;
    const at = address(url);
    if (at) return new CallServer(at.href.replace(/\/+$/, ""), key, secret);
    console.error("calls: off, because LIVEKIT_URL isn't a wss:// address");
    return null;
  }

  private async sign(video: Record<string, unknown>, expires: number, sub?: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const body = `${encoded({ alg: "HS256", typ: "JWT" })}.${encoded({ iss: this.key, ...(sub && { sub }), nbf: now - 5, exp: Math.floor(expires / 1000), video })}`;
    const key = await crypto.subtle.importKey("raw", encoder.encode(this.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return `${body}.${base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body))))}`;
  }

  /** Lets `p` in to `room`, which must exist: no pass can make one. */
  async pass(room: string, p: string, can: Can): Promise<{ pass: string; expires_at: number }> {
    const expires_at = Math.floor((Date.now() + PASS_MS) / 1000) * 1000;
    const video = { room, roomJoin: true, roomCreate: false, canPublish: can === "speak", canPublishData: false, canSubscribe: true };
    return { pass: await this.sign(video, expires_at, p), expires_at };
  }

  /** One request, never sent again by itself: a second one to make a room could bring back a deleted
   *  one. The token goes in a header, so no address, and no error that quotes one, holds it. */
  private async request(path: string, token: string, body?: unknown): Promise<Response> {
    return fetch(this.url.replace(/^ws/, "http") + path, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, ...(!!body && { "content-type": "application/json" }) },
      ...(!!body && { body: JSON.stringify(body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_MS),
    });
  }

  /** The answer to an API request, `missing` when it is about something that isn't there, or undefined
   *  when the server didn't say. */
  private async ask<T>(method: string, body: unknown, video: Record<string, unknown>): Promise<T | "missing" | undefined> {
    try {
      const res = await this.request(`/twirp/livekit.RoomService/${method}`, await this.sign(video, Date.now() + 60_000), body);
      const answer = (await res.json().catch(() => null)) as { code?: unknown } | null;
      if (res.status === 200 && answer) return answer as T;
      // The API's own word for it: a wrong address answers 404 too.
      if (res.status === 404 && answer?.code === "not_found") return "missing";
      log(method, `status ${res.status}`);
    } catch (e) {
      log(method, e instanceof Error ? e.name : "error");
    }
  }

  /** True once the server says it made `room`. False when that isn't known. */
  async make(room: string): Promise<boolean> {
    const made = await this.ask<{ name?: unknown }>("CreateRoom", { name: room, empty_timeout: ROOM_EMPTY_S, departure_timeout: ROOM_EMPTY_S }, { roomCreate: true });
    return typeof made === "object" && made.name === room;
  }

  /** True once the server says `room` is gone. */
  async drop(room: string): Promise<boolean> {
    return !!await this.ask("DeleteRoom", { room }, { roomCreate: true });
  }

  /** Who is in `room`, by their `p`; `gone` when there is no such room; undefined when the server
   *  didn't say. */
  async people(room: string): Promise<string[] | "gone" | undefined> {
    const list = await this.ask<{ participants?: { identity: string }[] }>("ListParticipants", { room }, { room, roomAdmin: true });
    if (list === undefined) return;
    if (list !== "missing" && list.participants?.length) return list.participants.map((x) => x.identity);
    // A server on your own machine says nobody is in a room it doesn't have.
    const found = await this.ask<{ rooms?: { name: string }[] }>("ListRooms", { names: [room] }, { roomList: true });
    if (found === undefined || found === "missing") return;
    return found.rooms?.some((x) => x.name === room) ? [] : "gone";
  }

  /** Asks to come in to a room that was never made, with a pass like anyone's. */
  async joinRule(): Promise<JoinRule> {
    const room = `never_${crypto.randomUUID()}`;
    try {
      const { pass } = await this.pass(room, "p_check", "watch");
      // The check a join goes through, without the joining.
      const res = await this.request("/rtc/validate", pass);
      const said = await res.text();
      if (res.status === 200) {
        console.error("calls: off, because the call server makes a room for whoever joins one. Turn that off (room.auto_create: false on your own server), or someone removed could open an old call again");
        return "makes";
      }
      if (res.status === 404 && /room does not exist/i.test(said)) return "refuses";
      log("checking the call server", `status ${res.status}`);
    } catch (e) {
      log("checking the call server", e instanceof Error ? e.name : "error");
    }
    return "unknown";
  }
}
