// A project on the server, with people let in to it, for the project API's tests. Clerk is mocked:
// it knows everyone `person` made until `gone` names them, and puts on a team only who `teams` lists.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { SignJWT, importPKCS8 } from "jose";
import { expect, vi } from "vitest";

export const BASE = "https://relay.test";
export type Msg = Record<string, any>;
export interface Someone { user: string; token: string }

let n = 0;
export const gone = new Set<string>();
/** Clerk's name fields for a user, in place of the first name `person` gives everyone. */
export const named = new Map<string, { first_name?: string | null; last_name?: string | null; username?: string | null }>();
/** More addresses Clerk has for someone, besides their verified primary one. */
export const addresses = new Map<string, { id: string; email_address: string; verification: { status: string; strategy?: string } | null }[]>();
/** The colours people chose. */
export const rings = new Map<string, string>();
/** Who is on each team (Clerk org), by user id: Clerk says anyone else isn't. `project` adds its host. */
export const teams = new Map<string, Set<string>>();
export const joinTeam = (org: string, who: Someone) => void teams.set(org, (teams.get(org) ?? new Set()).add(who.user));
/** People Clerk says are banned. */
export const banned = new Set<string>();
/** `gate`: while set, Clerk's answers wait on it, so a test can act while a request is mid-await.
 *  `answers`: how many more requests Clerk answers before it only says 429. */
export const clerk = { gate: null as Promise<void> | null, asked: 0, answers: Infinity };

export function mockClerk() {
  clerk.gate = null;
  clerk.answers = Infinity;
  teams.clear();
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== "https://api.clerk.test") return real(input, init);
    clerk.asked++;
    if (clerk.gate) await clerk.gate;
    if (clerk.answers-- <= 0) return Response.json({}, { status: 429 });
    const user = url.searchParams.get("user_id") ?? url.pathname.split("/").pop()!;
    const here = !gone.has(user);
    const name = named.get(user) ?? { first_name: user.slice(5) };
    if (url.pathname.startsWith("/v1/users/")) {
      return here ? Response.json({ id: user, ...name, ...(banned.has(user) && { banned: true }), public_metadata: { ring: rings.get(user) }, email_addresses: [{ id: "e", email_address: `${user}@example.com`, verification: { status: "verified" } }, ...(addresses.get(user) ?? [])], primary_email_address_id: "e" }) : Response.json({}, { status: 404 });
    }
    const org = url.pathname.match(/^\/v1\/organizations\/([^/]+)\/memberships$/)?.[1];
    if (org && !teams.get(org)?.has(user)) return Response.json({ data: [] });
    return Response.json({ data: here ? [{ role: "org:admin", public_user_data: { user_id: user, ...name, identifier: `${user}@example.com` } }] : [] });
  });
  // Clerk always says how an address was verified: by a code, when a test doesn't say.
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const res = await answer(input, init);
    if (new URL(input instanceof Request ? input.url : String(input)).origin !== "https://api.clerk.test") return res;
    const body = (await res.json()) as { email_addresses?: { verification?: { status: string; strategy?: string } | null }[] };
    for (const { verification: v } of body.email_addresses ?? []) if (v?.status === "verified") v.strategy ??= "email_code";
    return Response.json(body, { status: res.status });
  });
}

const key = importPKCS8(env.TEST_JWT_PRIVATE, "RS256");
export async function person(name: string): Promise<Someone> {
  const user = `user_${name}${++n}`;
  const token = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" }).setSubject(user).setIssuer(env.CLERK_ISSUER).setIssuedAt().setExpirationTime("1h").sign(await key);
  return { user, token };
}

export async function call(who: Someone | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: Msg }> {
  const res = await SELF.fetch(BASE + path, {
    method,
    headers: { "cf-connecting-ip": `198.51.100.${++n % 250}`, ...(who && { authorization: `Bearer ${who.token}` }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

export const requestId = () => crypto.randomUUID();

/** `team`: only people on the host's team can be let in, as in rooms made before `guest_scope`, which a Mac's app has used. */
export async function project({ moved = true, team = false } = {}) {
  const host = await person("host");
  joinTeam("org_t", host);
  const { body: { room } } = await call(host, "POST", "/api/rooms", { org: "org_t", ...(!team && { guest_scope: "project" }) });
  expect(room).toMatch(/^[0-9a-f]{32}$/);
  const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
  if (team) await runInDurableObject(stub, (_, ctx) => void ctx.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('host_app', '1')"));
  const api = (who: Someone | null, method: string, path: string, body?: Msg) =>
    call(who, method, `/api/projects/${room}${path}`, body && { id: requestId(), ...body });
  /** Moves the project here with `tasks`, in batches as a Mac sends them. */
  const move = async (tasks: Msg[]) => {
    let held: Msg = {};
    for (let i = 0; i === 0 || i < tasks.length; i += 200) {
      const sent = await api(host, "POST", "/import", { tasks: tasks.slice(i, i + 200), ...(!i && { first: true }) });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      held = sent.body;
    }
    expect((await api(host, "POST", "/import/finish", held)).status).toBe(200);
  };
  if (moved) await move([]);
  const rooms = (method: string, path: string, body?: Msg) => call(host, method, `/api/rooms/${room}${path}`, body);
  const join = async (who: Someone, role: string, admit = true) => {
    const { body } = await rooms("POST", "/invites", { role });
    expect((await call(who, "POST", `/api/rooms/${room}/redeem`, { invite: body.secret })).status).toBe(201);
    if (admit) expect((await rooms("POST", `/members/${who.user}/admit`)).status).toBe(204);
  };
  const member = async (name: string, role = "collaborator", admit = true) => {
    const who = await person(name);
    await join(who, role, admit);
    return who;
  };
  /** `host` invites an address; the body and status as the route answers them. */
  const invite = (email: string, role = "collaborator") => api(host, "POST", "/invites", { email, role });
  return { invite, room: room as string, host, api, move, rooms, join, member, stub };
}

/** A socket that keeps what it is sent. `log` connects to the project's log, else to the room's frames. */
export async function socket(room: string, who: Someone, since?: number, log = true) {
  const res = await SELF.fetch(`${BASE}/api/${log ? "projects" : "rooms"}/${room}/ws`, { headers: { upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const got: Msg[] = [];
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  ws.addEventListener("message", (e) => void got.push(JSON.parse(e.data as string)));
  const send = (m: Msg) => ws.send(JSON.stringify(m));
  /** Waits for the first message `is` accepts. */
  const until = (is: (m: Msg) => boolean) => vi.waitFor(() => {
    const m = got.find(is);
    if (!m) throw new Error(`not among ${JSON.stringify(got)}`);
    return m;
  }, { timeout: 3000, interval: 10 });
  send({ type: "auth", token: who.token, since });
  /** The events it got, but for who joined or left: those come with every `member` a test adds. */
  const events = () => got.filter((m) => m.type === "event" && m.kind !== "member");
  return { ws, got, closed, send, until, events };
}
