// Hourly totals for Yoke Analytics: how many requests this server answered, how many failed, and how
// many shared projects were in use. One Durable Object adds them up and sends PostHog each hour's
// totals once that hour is over, so nothing sent shows when any one person was active.
//
// Only the names below are counted. No id, address, path or error text is taken, but for a hash of each
// active room that differs every hour and is deleted when its hour ends.
import { DurableObject } from "cloudflare:workers";

/** The groups a request to the relay is counted under. `other` is any address the relay doesn't have. */
const ROUTES = ["rooms", "projects", "nodes", "account", "credits", "memory", "speech", "deploys", "previews", "mail", "link", "sign_in", "shared", "join", "health", "other"] as const;
type Route = (typeof ROUTES)[number];
/** `pages`, `refusals` and `errors` are the hosting dispatcher's; `deploys` and `takedowns` the relay's. */
const HOSTING = ["pages", "refusals", "errors", "deploys", "takedowns"] as const;
type Hosting = (typeof HOSTING)[number];
type Count = `${Route}:${"requests" | "4xx" | "5xx"}` | `hosting:${Hosting}`;
const COUNTS = new Set<string>([...ROUTES.flatMap((r) => [`${r}:requests`, `${r}:4xx`, `${r}:5xx`]), ...HOSTING.map((h) => `hosting:${h}`)]);

export interface HourEnv {
  /** The token of the PostHog project the hourly totals go to. Without it nothing is counted or sent. */
  POSTHOG_HOURLY_TOKEN?: string;
  COUNTS?: DurableObjectNamespace<HourCounts>;
}

const HOUR = 3_600_000;
const hourOf = (at: number) => Math.floor(at / HOUR);
/** How long totals PostHog didn't take are tried again, and how often. */
const KEEP_HOURS = 24;
const RETRY = 10 * 60_000;
/** How long a Worker gathers counts before it passes them on: one call then covers many requests. */
const GATHER = 10_000;
const BATCH = "https://us.i.posthog.com/batch/";

export const countsHours = (env: HourEnv) => !!(env.POSTHOG_HOURLY_TOKEN && env.COUNTS);
const counter = (env: HourEnv) => env.COUNTS!.get(env.COUNTS!.idFromName("hours"));

const PREFIXES: [string, Route][] = [
  ["/api/rooms", "rooms"], ["/api/projects", "projects"], ["/api/nodes", "nodes"], ["/api/account", "account"], ["/api/orgs", "account"],
  ["/api/credits", "credits"], ["/api/memory", "memory"], ["/api/speech", "speech"], ["/api/deploys", "deploys"], ["/api/mail", "mail"],
  ["/api/link", "link"], ["/api/health", "health"], ["/preview", "previews"], ["/preview-open", "previews"], ["/api/preview-access", "previews"], ["/api/preview-data", "previews"], ["/api/preview-wishes", "previews"],
  ["/api/preview-grants", "previews"], ["/sign-in", "sign_in"], ["/sign-up", "sign_in"], ["/signed-in", "sign_in"], ["/auth-logo.svg", "sign_in"], ["/.well-known/apple-app-site-association", "sign_in"], ["/s", "shared"], ["/m", "shared"], ["/join", "join"],
];
export const routeOf = (path: string): Route => PREFIXES.find(([p]) => path === p || path.startsWith(p + "/"))?.[1] ?? "other";

type Gathered = Partial<Record<Count, number>>;
let gathered: Gathered | null = null;
let began = 0;

/** Adds to this Worker's counts, and passes them on after the answer, a few seconds later. */
export function tally(env: HourEnv, ctx: ExecutionContext, names: Count[]) {
  if (!names.length) return;
  // A Worker's work after an answer can be cancelled: counts left waiting are then picked up by a later request.
  const first = !gathered || Date.now() - began > 3 * GATHER;
  if (first) began = Date.now();
  gathered ??= {};
  for (const name of names) gathered[name] = (gathered[name] ?? 0) + 1;
  if (first) ctx.waitUntil(passOn(env));
}

async function passOn(env: HourEnv) {
  await new Promise((r) => setTimeout(r, GATHER));
  const counts = gathered;
  gathered = null;
  if (!counts) return;
  try {
    await counter(env).add(counts);
  } catch (e) {
    console.error("hourly counts lost:", e instanceof Error ? e.name : "error");
  }
}

/** `answer`, with its request counted. Never slows or changes the answer. */
export async function countRequest(request: Request, answer: Promise<Response>, env: HourEnv, ctx?: ExecutionContext): Promise<Response> {
  const { hostname, pathname } = new URL(request.url);
  // A preview's own Worker asks the relay about each of its visits this way: not a request from outside.
  if (!ctx || !countsHours(env) || hostname === "relay.internal") return answer;
  const route = routeOf(pathname);
  const count = (status: number) => {
    const names: Count[] = [`${route}:requests`];
    if (status >= 500) names.push(`${route}:5xx`);
    else if (status >= 400) names.push(`${route}:4xx`);
    if (status === 200 && /^\/api\/deploys\/[^/]+$/.test(pathname)) {
      if (request.method === "POST") names.push("hosting:deploys");
      if (request.method === "DELETE") names.push("hosting:takedowns");
    }
    tally(env, ctx, names);
  };
  try {
    const response = await answer;
    count(response.status);
    return response;
  } catch (e) {
    count(500);
    throw e;
  }
}

const hex = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Says that a room is in use, with `people` connected to it now. `room` is hashed with the hour first,
 *  so what is kept can't be matched from one hour to the next. */
export async function countRoom(env: HourEnv, room: string, people: number): Promise<void> {
  try {
    const hour = hourOf(Date.now());
    await counter(env).room(hour, await hex(`${hour}\n${room}`), people);
  } catch (e) {
    console.error("active room not counted:", e instanceof Error ? e.name : "error");
  }
}

interface Hour extends Record<string, SqlStorageValue> { hour: number; id: string; whole: number; people: number; busiest: number }

export class HourCounts extends DurableObject<HourEnv> {
  /** Which server's totals these are, as PostHog is told. */
  protected source: "relay" | "hosted" = "relay";
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: HourEnv) {
    super(ctx, env);
    this.sql.exec("CREATE TABLE IF NOT EXISTS hours (hour INTEGER PRIMARY KEY, id TEXT NOT NULL, whole INTEGER NOT NULL, people INTEGER NOT NULL DEFAULT 0, busiest INTEGER NOT NULL DEFAULT 0)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS counts (hour INTEGER, name TEXT, n INTEGER NOT NULL, PRIMARY KEY (hour, name))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS rooms (hour INTEGER, room TEXT, people INTEGER NOT NULL, PRIMARY KEY (hour, room))");
  }

  async add(counts: Record<string, number>): Promise<void> {
    const known = Object.entries(counts).filter(([name, n]) => COUNTS.has(name) && Number.isSafeInteger(n) && n > 0);
    if (!known.length) return;
    const hour = await this.now();
    for (const [name, n] of known) this.count(hour, name, n);
  }

  async room(hour: number, room: string, people: number): Promise<void> {
    // One that comes in after its hour ended would leave its hash behind.
    if (!/^[0-9a-f]{64}$/.test(room) || !Number.isSafeInteger(people) || people < 0 || hour !== (await this.now())) return;
    const before = this.sql.exec<{ people: number }>("SELECT people FROM rooms WHERE hour = ? AND room = ?", hour, room).toArray()[0];
    if (!before) this.count(hour, "rooms", 1);
    this.sql.exec("INSERT OR REPLACE INTO rooms VALUES (?, ?, ?)", hour, room, people);
    this.sql.exec("UPDATE hours SET people = people + ?1, busiest = max(busiest, people + ?1) WHERE hour = ?2", people - (before?.people ?? 0), hour);
  }

  private count(hour: number, name: string, n: number) {
    this.sql.exec("INSERT INTO counts VALUES (?1, ?2, ?3) ON CONFLICT DO UPDATE SET n = n + ?3", hour, name, n);
  }

  /** The hour it is, with its row made and the alarm that ends it set. */
  private async now(): Promise<number> {
    const hour = hourOf(Date.now());
    if (!this.sql.exec("SELECT 1 FROM hours WHERE hour = ?", hour).toArray().length) {
      // The hour counting began in is only part of one.
      const since = (await this.ctx.storage.get<number>("since")) ?? Date.now();
      await this.ctx.storage.put("since", since);
      this.sql.exec("INSERT OR IGNORE INTO hours (hour, id, whole) VALUES (?, ?, ?)", hour, crypto.randomUUID(), since <= hour * HOUR ? 1 : 0);
    }
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm((hour + 1) * HOUR);
    return hour;
  }

  /** Sends the hours that are over and deletes what PostHog took. */
  async alarm(): Promise<void> {
    const now = hourOf(Date.now());
    this.sql.exec("DELETE FROM rooms WHERE hour < ?", now);
    this.forget("hour < ?", now - KEEP_HOURS);
    if (!this.env.POSTHOG_HOURLY_TOKEN) {
      this.forget("hour < ?", now);
      await this.ctx.storage.delete("since");
    }
    let failed = false;
    for (const hour of this.sql.exec<Hour>("SELECT * FROM hours WHERE hour < ? ORDER BY hour", now).toArray()) {
      if (await this.send(hour)) this.forget("hour = ?", hour.hour);
      else failed = true;
    }
    // No later than the hour's end, when its rooms' hashes go.
    if (failed) await this.ctx.storage.setAlarm(Math.min(Date.now() + RETRY, (now + 1) * HOUR));
    else if (this.sql.exec("SELECT 1 FROM hours").toArray().length) await this.ctx.storage.setAlarm((now + 1) * HOUR);
  }

  private forget(which: "hour < ?" | "hour = ?", hour: number) {
    for (const table of ["hours", "counts", "rooms"]) this.sql.exec(`DELETE FROM ${table} WHERE ${which}`, hour);
  }

  private async send(hour: Hour): Promise<boolean> {
    try {
      const answer = await fetch(BATCH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: this.env.POSTHOG_HOURLY_TOKEN, batch: await this.events(hour) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!answer.ok) console.error("hourly totals not sent: HTTP", answer.status);
      return answer.ok;
    } catch (e) {
      console.error("hourly totals not sent:", e instanceof Error ? e.name : "error");
      return false;
    }
  }

  private async events({ hour, id, whole, busiest }: Hour) {
    const n = Object.fromEntries(this.sql.exec<{ name: string; n: number }>("SELECT name, n FROM counts WHERE hour = ?", hour).toArray().map((r) => [r.name, r.n]));
    const totals: [string, Record<string, string | number>][] = ROUTES.filter((r) => n[`${r}:requests`]).map((route) =>
      ["relay_hour", { route, requests: n[`${route}:requests`], errors_4xx: n[`${route}:4xx`] ?? 0, errors_5xx: n[`${route}:5xx`] ?? 0 }]);
    if (n.rooms) totals.push(["rooms_hour", { rooms: n.rooms, people_at_busiest: busiest }]);
    const hosting = HOSTING.filter((h) => n[`hosting:${h}`]).map((h) => [h, n[`hosting:${h}`]]);
    if (hosting.length) totals.push(["hosting_hour", Object.fromEntries(hosting)]);
    return Promise.all(totals.map(async ([event, properties]) => ({
      event,
      // The same each time an hour is sent, so PostHog drops a second copy of one it took.
      uuid: (await hex(`${id}\n${event}\n${properties.route ?? ""}`)).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5"),
      distinct_id: this.source,
      timestamp: new Date(hour * HOUR).toISOString(),
      properties: { ...properties, source: this.source, whole_hour: !!whole, $process_person_profile: false, $geoip_disable: true },
    })));
  }
}
