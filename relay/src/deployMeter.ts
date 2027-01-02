import { DurableObject } from "cloudflare:workers";
import { answerAppData, APP_DATA_KEEP_MS, eraseAppData, hasAppData, type AppDataAnswer, type AppDataAsk } from "./appData";
import { UNITS_PER_CREDIT, type CreditEnv } from "./credits";
import { pause, rollBack, takeDown, type DeployEnv } from "./deploy";
import { DEPLOY_CREDITS_PER_MONTH, DEPLOY_PERIOD_MS } from "./deployPrice";
import { accessHash, GRANT_MS, LINK_MS, PREVIEW_SESSION_MS, type DeployAccess } from "./deployAccess";
import { randomHex, type Room } from "./room";
import { pacificDay, pacificDayEnd, type VisitorDay } from "./visitorDay";
import { Wishes, type Waiting, type WishAnswer, type WishAsk } from "./wishes";

export { DEPLOY_CREDITS_PER_MONTH, DEPLOY_PERIOD_MS };
/** How soon a renewal that couldn't reach the ledger or Cloudflare tries again. */
export const RENEW_RETRY_MS = 10 * 60 * 1000;

/** live: up and paid for; paused: there weren't enough credits for its next period, so it serves the paused page;
 * down: taken down. none: this person never deployed the project. */
export type MeterState = "none" | "live" | "paused" | "down";
type Meter = { user: string; project: string; name: string; period: number; paid_until: number; state: MeterState };
/** `state` marks the browser that asked to sign in, by a hash only it can match. `own` is a session that browser
 * then got: a link opened from anywhere else can hold someone else's sign-in. */
type AccessGrant = { hash: string; user: string; expires: number; kind?: "bootstrap" | "session"; brief?: boolean; state?: string; own?: boolean };
/** One person's way in from outside the project. Only the link itself holds the secret. */
type AccessLink = { id: string; hash?: string; made: number; expires: number; used?: { by: string; at: number }; shared?: SharedLink };
/** What a link for several people adds: its secret's hash, until when it lets people in, how many
 * it has, when the first came, and who is in by it. A relay from before these links finds no
 * `hash` to match and an `expires` far off, so it lets nobody in by one and keeps it. */
type SharedLink = { hash: string; until: number; taken: number; first?: number; people: { id: string; user: string; at: number }[] };
/** A link as its owner sees it, with the account ids that `listLinks` in deploy.ts swaps for names. */
type LinkRow = { id: string; made: number; expires: number | null; used: number | null; limit?: number; taken?: number; people?: { id: string; user: string; at: number }[] };
/** The most links a preview keeps, used and unused together. */
export const MAX_LINKS = 50;
/** How many people a link for several can ever let in: someone taken off it keeps their place. */
const LINK_PEOPLE = 25;
export type Status = { state: MeterState; paid_until: number | null; price_credits: number };

export interface MeterEnv extends CreditEnv, DeployEnv {
  DEPLOY_METERS: DurableObjectNamespace<DeployMeter>;
  ROOMS: DurableObjectNamespace<Room>;
}

/** Counting must not keep anyone out, and an error leaving `blockConcurrencyWhile` resets the object. */
const uncounted = (e: unknown): undefined => { console.error("visitor secret not made:", e instanceof Error ? e.name : "error"); };

/** One object per hosted preview (its ydp- Worker name), with its own alarm for the monthly
 * renewal. Each period is a separate ledger receipt, `deploy:<name>:<period>`, so a retried
 * charge never debits twice. The lock is held across the ledger call (another Durable Object)
 * and the paused-page upload, which `pause` caps at 10 s, so it stays far under the 30 s limit. */
export class DeployMeter extends DurableObject<MeterEnv> {
  private wishes = new Wishes(this.ctx.storage);
  async namespaceTarget(): Promise<{ script: string; tenant: string } | null> {
    return await this.ctx.storage.get<{ script: string; tenant: string }>("namespace_current") ?? null;
  }
  async namespaceScripts(): Promise<string[]> { return await this.ctx.storage.get<string[]>("namespace_scripts") ?? []; }
  async namespaceConfig(): Promise<string | null> { return await this.ctx.storage.get<string>("namespace") ?? null; }
  async namespacePending(script: string, namespace: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (!meter || !new RegExp(`^${meter.name}-v[a-f0-9]{20}$`).test(script) || !/^[a-z0-9_-]{1,64}$/.test(namespace)) throw new Error("invalid pending namespace upload");
      const current = await this.namespaceConfig();
      if (current && current !== namespace) throw new Error("take down before changing namespaces");
      await this.ctx.storage.put({ namespace, namespace_scripts: [...new Set([...(await this.namespaceScripts()), script])] });
      const pending = await this.ctx.storage.get<{ script: string; expires: number }[]>("namespace_pending") ?? [];
      // The PUT has a one-minute deadline. A longer lease protects in-flight uploads,
      // while allowing the next deploy to reclaim one whose request died.
      await this.ctx.storage.put("namespace_pending", [...pending.filter(p => p.script !== script), { script, expires: Date.now() + 300_000 }]);
    });
  }
  async namespaceDeleted(script: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.put("namespace_scripts", (await this.namespaceScripts()).filter(s => s !== script));
      await this.namespaceAbandoned(script);
      if (!(await this.namespaceScripts()).length && !await this.namespaceTarget()
        && !await this.ctx.storage.get("namespace_previous")) await this.clearNamespace();
    });
  }
  async namespaceAbandoned(script: string): Promise<void> {
    await this.ctx.storage.put("namespace_pending", (await this.ctx.storage.get<{ script: string; expires: number }[]>("namespace_pending") ?? []).filter(p => p.script !== script));
  }
  async clearNamespace(options: { keepPlane?: boolean; keepPending?: boolean } = {}): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const pending = options.keepPending ? (await this.ctx.storage.get<{ script: string; expires: number }[]>("namespace_pending") ?? []).filter(p => p.expires > Date.now()) : [];
      await this.ctx.storage.delete(["namespace_current", "namespace_previous"]);
      if (pending.length) {
        // An aborted PUT can finish after DELETE; retain its identity until a later sweep.
        await this.ctx.storage.put({ namespace_pending: pending, namespace_scripts: pending.map(p => p.script) });
      } else {
        await this.ctx.storage.delete(["namespace_scripts", "namespace_pending", ...(options.keepPlane ? [] : ["namespace"])]);
      }
    });
  }

  /** Keep two immutable uploads and swap their pointers for rollback; namespaces have no
   * version-deployment API. Retired scripts stay listed until deletion succeeds. */
  async namespaceUploaded(script: string, tenant: string, namespace: string, room?: string): Promise<string[] | null> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (!meter || !new RegExp(`^${meter.name}-v[a-f0-9]{20}$`).test(script) || !/^[a-f0-9]{20}$/.test(tenant) || !/^[a-z0-9_-]{1,64}$/.test(namespace)) throw new Error("invalid namespace upload identity");
      const pending = await this.ctx.storage.get<{ script: string; expires: number }[]>("namespace_pending") ?? [];
      if (!pending.some(p => p.script === script && p.expires > Date.now())) return null;
      await this.ctx.storage.put("namespace", namespace);
      await this.publishRoom(room);
      const current = await this.namespaceTarget();
      await this.ctx.storage.put("namespace_current", { script, tenant });
      if (current && current.script !== script) await this.ctx.storage.put("namespace_previous", current);
      const scripts = [...new Set([...(await this.namespaceScripts()), script])];
      await this.ctx.storage.put("namespace_scripts", scripts);
      await this.namespaceAbandoned(script);
      const previous = await this.ctx.storage.get<{ script: string; tenant: string }>("namespace_previous");
      return scripts.filter(candidate => candidate !== script && candidate !== previous?.script && !pending.some(p => p.script === candidate && p.expires > Date.now()));
    });
  }
  /** Uploads that are neither served nor kept for rollback. `expired` have no live lease, so no
   * request still writes them; `leased` may still be in flight. */
  async namespaceLeftovers(): Promise<{ expired: string[]; leased: string[] }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const keep = [(await this.namespaceTarget())?.script, (await this.ctx.storage.get<{ script: string }>("namespace_previous"))?.script];
      const pending = await this.ctx.storage.get<{ script: string; expires: number }[]>("namespace_pending") ?? [];
      const now = Date.now();
      const left = (await this.namespaceScripts()).filter(script => !keep.includes(script));
      const leased = left.filter(script => pending.some(p => p.script === script && p.expires > now));
      return { expired: left.filter(script => !leased.includes(script)), leased };
    });
  }
  async guarded(): Promise<boolean> { return await this.ctx.storage.get<boolean>("guarded") ?? false; }
  async markGuarded(url: string): Promise<void> { await this.ctx.storage.put({ guarded: true, preview_url: url }); }
  async previewUrl(): Promise<string | null> { return await this.ctx.storage.get<string>("preview_url") ?? null; }
  /** Resolve authorization and its build under one gate, so an ACL change cannot be paired
   * with a different upload between two RPCs. Identity fetches have a bounded deadline.
   * `counting` adds the day's visitor secret, for the dispatcher to count this view with. `wishes` says
   * whether a Private app's people can send wishes, or could once: none of it for an app that never took any. */
  async resolveAccess(token: string, counting = false): Promise<{ status: number; script?: string; tenant?: string; visitors?: VisitorDay; wishes?: "open" | "closed" }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (await this.checkAccess(token)) {
        const open = await this.access() === "public" ? null : await this.wishes.isOpen();
        return { status: 200, ...await this.namespaceTarget(), ...(open === null ? {} : { wishes: open ? "open" as const : "closed" as const }), ...(counting ? { visitors: await this.visitorDay().catch(uncounted) } : {}) };
      }
      return { status: await this.refusal() };
    });
  }
  /** A random secret for this preview and this Pacific day. Without it, that day's
   * visitor ids can't be tied to an address, or to the ids of another day or preview. */
  private async visitorDay(): Promise<VisitorDay> {
    const day = pacificDay(Date.now());
    const kept = await this.ctx.storage.get<VisitorDay>("visitor_day");
    if (kept?.day === day) return kept;
    const made = { day, secret: randomHex(32) };
    // The alarm first, so no secret is kept without one to delete it. Never later than what it is
    // already set for: a renewal, or its retry, which can then run early, at the day's end.
    const due = await this.ctx.storage.getAlarm(), end = pacificDayEnd(Date.now());
    await this.ctx.storage.setAlarm(due === null ? end : Math.min(due, end));
    await this.ctx.storage.put("visitor_day", made);
    return made;
  }
  /** Sets the one alarm for the renewal, or sooner for the end of the day while there is a visitor secret
   * to delete, or for wishes nobody came for. It replaces an alarm that may be due, so a secret whose day is over goes now. */
  private async wakeFor(renewal: number): Promise<void> {
    const now = Date.now(), visitors = await this.ctx.storage.get<VisitorDay>("visitor_day");
    const today = visitors?.day === pacificDay(now);
    if (visitors && !today) await this.ctx.storage.delete("visitor_day");
    await this.ctx.storage.setAlarm(Math.min(renewal, today ? pacificDayEnd(now) : Infinity, await this.wishes.due() ?? Infinity));
  }
  /** The alarm of an app that isn't up, so has nothing to renew: for wishes that wait, if any do. */
  private async wakeForWishes(): Promise<void> {
    const due = await this.wishes.due();
    if (due === null) await this.ctx.storage.deleteAlarm(); else await this.ctx.storage.setAlarm(due);
  }
  /** Why someone was refused: the preview is paused (402) or nobody can open it (404), else it isn't open to them (403). */
  async refusal(): Promise<402 | 403 | 404> {
    if ((await this.status()).state === "paused") return 402;
    return await this.open() && await this.guarded() ? 403 : 404;
  }
  private async signingKey(): Promise<CryptoKey> {
    let bytes = await this.ctx.storage.get<Uint8Array>("access_key");
    if (!bytes) {
      bytes = crypto.getRandomValues(new Uint8Array(32));
      await this.ctx.storage.put("access_key", bytes);
    }
    return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  }
  /** The meter, while its preview is live and its owner isn't blocked. */
  private async open(): Promise<Meter | undefined> {
    const meter = await this.meter();
    if (meter?.state !== "live" || await this.env.CREDITS.get(this.env.CREDITS.idFromName(meter.user)).deployBlocked()) return undefined;
    return meter;
  }
  /** Whether this person can open the preview: anyone while it is Public, else its owner, whoever
   * is in by a link to it, and the project's people, or its Admins alone for any setting but
   * Permissioned. The room comes last, since it may ask Clerk. */
  private async member(user: string): Promise<boolean> {
    const meter = await this.open();
    if (!meter) return false;
    const access = await this.access();
    if (user === meter.user || access === "public") return true;
    if ((await this.links()).some(l => l.used?.by === user || l.shared?.people.some(p => p.user === user))) return true;
    const room = await this.ctx.storage.get<string>("access_room");
    return !!room && await this.env.ROOMS.get(this.env.ROOMS.idFromName(room)).canViewDeploy(meter.user, user, access !== "permissioned");
  }

  /** Without those past their date that nobody is in by, which then drop out of storage with the next write. */
  private async links(): Promise<AccessLink[]> {
    const now = Date.now();
    return (await this.ctx.storage.get<AccessLink[]>("access_links") ?? []).filter(l => l.shared ? l.shared.people.length || l.shared.until > now : l.used || l.expires > now);
  }

  /** For the owner, who sees that a link for one person was used and when, never by whom. A used one
   * no longer expires. One for several says who is in by it. */
  async listLinks(): Promise<LinkRow[]> {
    return (await this.links()).map(({ id, made, expires, used, shared }) => shared
      ? { id, made, expires: shared.until, used: shared.first ?? null, limit: LINK_PEOPLE, taken: shared.taken, people: shared.people }
      : { id, made, expires: used ? null : expires, used: used?.at ?? null });
  }

  async makeLink(owner: string, several = false): Promise<{ ok: true; id: string; secret: string; expires: number } | { ok: false; error: "nothing_live" | "redeploy_required" | "too_many_links" }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (meter?.user !== owner || meter.state !== "live") return { ok: false as const, error: "nothing_live" as const };
      if (!await this.guarded()) return { ok: false as const, error: "redeploy_required" as const };
      const links = await this.links();
      if (links.length >= MAX_LINKS) return { ok: false as const, error: "too_many_links" as const };
      const id = randomHex(16), secret = randomHex(32), made = Date.now(), expires = made + LINK_MS;
      const hash = await accessHash(secret);
      const link: AccessLink = several ? { id, made, expires: Number.MAX_SAFE_INTEGER, shared: { hash, until: expires, taken: 0, people: [] } } : { id, hash, made, expires };
      await this.ctx.storage.put("access_links", [...links, link]);
      return { ok: true as const, id, secret, expires };
    });
  }

  /** Takes back what a link gave, with the sessions of whoever is in by it. A project member signs in again. */
  async removeLink(id: string): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const links = await this.links();
      const link = links.find(l => l.id === id);
      if (!link) return false;
      const grants = await this.ctx.storage.get<AccessGrant[]>("access_grants") ?? [];
      const out = [link.used?.by, ...(link.shared?.people ?? []).map(p => p.user)];
      await this.ctx.storage.put({ access_links: links.filter(l => l !== link), access_grants: grants.filter(g => !out.includes(g.user)) });
      return true;
    });
  }

  /** Lets nobody new in by a link for several people, and leaves in those who are. */
  async closeLink(id: string): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const links = await this.links();
      const shared = links.find(l => l.id === id)?.shared;
      if (!shared) return false;
      shared.until = Math.min(shared.until, Date.now());
      await this.ctx.storage.put("access_links", links);
      return true;
    });
  }

  /** Takes one person off a link for several, with their sessions. They may still hold a link like
   * it, so `access_out` keeps them from using any to this preview until it is taken down. */
  async removePerson(id: string, person: string): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const links = await this.links();
      const shared = links.find(l => l.id === id)?.shared, gone = shared?.people.find(p => p.id === person);
      if (!shared || !gone) return false;
      shared.people = shared.people.filter(p => p !== gone);
      const grants = await this.ctx.storage.get<AccessGrant[]>("access_grants") ?? [];
      const out = await this.ctx.storage.get<string[]>("access_out") ?? [];
      await this.ctx.storage.put({ access_links: links, access_grants: grants.filter(g => g.user !== gone.user), access_out: [...new Set([...out, gone.user])] });
      return true;
    });
  }

  /** Spends a link on this person, or one of its places, for good. The caller holds the lock, so it
   * lets in no more people than it has places for. */
  private async useLink(user: string, secret: string): Promise<boolean> {
    if (!await this.open()) return false;
    const hash = await accessHash(secret), links = await this.links(), at = Date.now();
    const link = links.find(l => l.hash === hash && !l.used), shared = links.find(l => l.shared?.hash === hash)?.shared;
    if (link) link.used = { by: user, at };
    else if (shared && shared.until > at && shared.taken < LINK_PEOPLE && !(await this.ctx.storage.get<string[]>("access_out"))?.includes(user)) {
      shared.taken++;
      shared.first ??= at;
      shared.people.push({ id: randomHex(16), user, at });
    } else return false;
    await this.ctx.storage.put("access_links", links);
    return true;
  }

  /** A preview that is down keeps no links, grants or sessions, so deploying it again brings nobody back. */
  private async clearAccess(): Promise<void> {
    await this.ctx.storage.delete(["access_links", "access_grants", "access_out"]);
  }

  async setAccess(owner: string, access: DeployAccess, room?: string): Promise<boolean> {
    return (await this.changeAccess(owner, access, room)).ok;
  }

  async changeAccess(owner: string, access: DeployAccess, room?: string): Promise<{ ok: true; before: DeployAccess } | { ok: false }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (!meter || meter.user !== owner || meter.state !== "live") return { ok: false as const };
      if (room && !await this.env.ROOMS.get(this.env.ROOMS.idFromName(room)).canViewDeploy(owner, owner)) return { ok: false as const };
      const before = await this.access();
      await this.ctx.storage.put("access", access);
      if (room) await this.ctx.storage.put("access_room", room);
      else await this.ctx.storage.delete("access_room");
      // A switch invalidates all outstanding grants, even when switched back later.
      await this.ctx.storage.delete("access_grants");
      return { ok: true as const, before };
    });
  }

  /** A `brief` grant is for a screenshot: its session lasts no longer than the link, and is
   * counted apart, so it never pushes out one of the person's own browser sessions. `link` is the
   * secret of a link to this preview, used only when they can't open it without one. */
  async issueGrant(user: string, brief = false, link?: string, state?: string): Promise<string | null> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!await this.guarded()) return null;
      if (!await this.member(user) && !(link && await this.useLink(user, link))) return null;
      return this.mintGrant(user, "bootstrap", GRANT_MS, brief, { state });
    });
  }

  private async mintGrant(user: string, kind: "bootstrap" | "session", lifetime: number, brief: boolean, browser: Pick<AccessGrant, "state" | "own">): Promise<string> {
    const now = Date.now();
    const grants = (await this.ctx.storage.get<AccessGrant[]>("access_grants") ?? []).filter(g => g.expires > now);
    const alike = (g: AccessGrant) => (g.kind ?? "session") === kind && !!g.brief === brief;
    const mine = grants.filter(g => g.user === user && alike(g));
    if (mine.length >= 5) grants.splice(grants.indexOf(mine[0]), 1);
    const family = grants.filter(alike);
    if (family.length >= 100) grants.splice(grants.indexOf(family[0]), 1);
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await this.signingKey(), new TextEncoder().encode(nonce)));
    const token = nonce + "." + Array.from(signature, b => b.toString(16).padStart(2, "0")).join("");
    grants.push({ hash: await accessHash(token), user, expires: now + lifetime, kind, brief, ...browser });
    await this.ctx.storage.put("access_grants", grants);
    return token;
  }

  /** A URL capability is spent once; the longer credential travels only in an HttpOnly cookie.
   * Both remain scoped to this preview and current membership is checked on every asset. */
  async exchangeGrant(token: string, state?: string): Promise<string | null> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const grant = await this.readGrant(token);
      if (!grant || grant.kind === "session" || !await this.member(grant.user)) return null;
      await this.ctx.storage.put("access_grants", (await this.ctx.storage.get<AccessGrant[]>("access_grants") ?? []).filter(g => g.hash !== grant.hash));
      return this.mintGrant(grant.user, "session", grant.brief ? GRANT_MS : PREVIEW_SESSION_MS, !!grant.brief, { own: !!grant.state && grant.state === state });
    });
  }

  private async readGrant(token: string): Promise<AccessGrant | undefined> {
    if (!/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token)) return undefined;
    const [nonce, signature] = token.split(".");
    const bytes = await this.ctx.storage.get<Uint8Array>("access_key");
    if (!bytes) return undefined;
    const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify("HMAC", key, Uint8Array.from(signature.match(/../g)!, b => parseInt(b, 16)), new TextEncoder().encode(nonce))) return undefined;
    const hash = await accessHash(token);
    const grants = await this.ctx.storage.get<AccessGrant[]>("access_grants") ?? [];
    return grants.find(g => g.hash === hash && g.expires > Date.now());
  }

  async checkAccess(token: string): Promise<boolean> {
    if (!await this.open()) return false;
    if (await this.access() === "public") return true;
    const grant = await this.readGrant(token);
    return !!grant && (grant.kind === "session" || grant.kind === undefined) && await this.member(grant.user);
  }

  /** One request for what this app keeps for the person signed in, checked under the same gate as it is
   * answered, so nothing is stored for someone who has just lost access. A Public app keeps nothing for
   * anyone. A session must be this browser's own sign-in: with one from a link someone sent, what this
   * person saves would go to the sender. That refuses a screenshot's too, whose picture others may see. */
  async appData(token: string, ask: AppDataAsk): Promise<AppDataAnswer> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const asked = await this.asking(token);
      return asked.ok ? answerAppData(this.ctx.storage, asked.user, ask, asked.note) : asked;
    });
  }
  /** Who a request about a person's own things is from, by the rules above. `note` puts the app on the list
   * their account deletion goes by, and is false for an account that is being deleted. */
  private async asking(token: string): Promise<{ ok: true; user: string; note: () => Promise<boolean> } | { ok: false; error: "paused" | "not_found" | "private_only" | "sign_in_required" }> {
    const meter = await this.open();
    if (!meter) return { ok: false, error: (await this.status()).state === "paused" ? "paused" : "not_found" };
    if (await this.access() === "public") return { ok: false, error: "private_only" };
    const grant = await this.readGrant(token);
    if (!grant || grant.kind !== "session" || !grant.own || !await this.member(grant.user)) return { ok: false, error: "sign_in_required" };
    return { ok: true, user: grant.user, note: () => this.env.CREDITS.get(this.env.CREDITS.idFromName(grant.user)).noteAppData(meter.name) };
  }
  /** One request about the signed-in person's own wishes, under the rules of `appData`. An app that never
   * had them on says so before it asks anyone to sign in. */
  async wish(token: string, ask: WishAsk): Promise<WishAnswer> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (await this.wishes.isOpen() === null) return { ok: false as const, error: ask.op === "send" ? "wishes_off" as const : "not_found" as const };
      const asked = await this.asking(token);
      if (!asked.ok) return asked;
      return this.wishes.answer(asked.user, ask, async (until) => {
        if (!await asked.note()) return false;
        // The alarm first, so no words are kept without one to drop them.
        const due = await this.ctx.storage.getAlarm();
        if (due === null || due > until) await this.ctx.storage.setAlarm(until);
        return true;
      });
    });
  }
  /** False when `owner` has no app up or paused here, or one from before the hosting server, which has no
   * page for wishes. */
  async openWishes(owner: string, open: boolean): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (meter?.user !== owner || !["live", "paused"].includes(meter.state) || !await this.namespaceConfig()) return false;
      await this.wishes.setOpen(open);
      return true;
    });
  }
  /** What waits for the owner's app, also once the product is down: ids taken back before then. */
  async waitingWishes(): Promise<Waiting> {
    return this.ctx.blockConcurrencyWhile(() => this.wishes.waiting());
  }
  async wishesTaken(ids: string[], deleted: string[]): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => this.wishes.taken(ids, deleted));
  }
  async blockWisher(person: string, blocked: boolean): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => this.wishes.block(person, blocked));
  }
  /** Everything this app keeps for one person, when their account goes. */
  async eraseAppData(user: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      await eraseAppData(this.ctx.storage, user);
      await this.wishes.erase(user);
    });
  }
  /** Once the app is down there is nothing to renew: the alarm, if any, is for deleting its data. The time to
   * keep it starts when a live app goes down (`fresh`), and a deploy that fails after that doesn't move it. */
  private async wakeForData(fresh = false): Promise<void> {
    if (fresh) await this.ctx.storage.delete("app_data_until");
    if (!await hasAppData(this.ctx.storage)) { await this.ctx.storage.deleteAlarm(); return; }
    const until = await this.ctx.storage.get<number>("app_data_until") ?? Date.now() + APP_DATA_KEEP_MS;
    await this.ctx.storage.put("app_data_until", until);
    await this.ctx.storage.setAlarm(until);
  }

  async access(): Promise<DeployAccess> {
    return await this.ctx.storage.get<DeployAccess>("access") ?? "permissioned";
  }
  private meter() {
    return this.ctx.storage.get<Meter>("meter");
  }

  private async charge(meter: Meter, now: number): Promise<"paid" | "insufficient_credits" | "billing_hold"> {
    const account = this.env.CREDITS.get(this.env.CREDITS.idFromName(meter.user));
    const period = meter.period + 1;
    const result = await account.debit({
      operation: `deploy:${meter.name}:${period}`,
      amount_units: DEPLOY_CREDITS_PER_MONTH * UNITS_PER_CREDIT,
      feature: "deploy_pack",
    });
    if (!result.ok) {
      if (result.error === "insufficient_credits" || result.error === "billing_hold") return result.error;
      throw new Error(`deploy charge refused: ${result.error}`);
    }
    meter.period = period;
    meter.paid_until = now + DEPLOY_PERIOD_MS;
    return "paid";
  }

  /** Before an upload: a preview inside a paid period deploys again for free; otherwise the next
   * period is charged now. Refuses at zero credits, before anything reaches Cloudflare. Once paid
   * the preview counts as live and its renewal is armed before the upload starts, so no upload
   * can leave a site up without one. Answers the state before, for `uploadFailed`. */
  async beforeDeploy(user: string, project: string, name: string, now = Date.now(), room?: string): Promise<{ ok: true; was: MeterState } | { ok: false; error: "insufficient_credits" | "billing_hold" | "not_project_owner" }> {
    if (room && !await this.env.ROOMS.get(this.env.ROOMS.idFromName(room)).canViewDeploy(user, user)) return { ok: false, error: "not_project_owner" };
    return this.ctx.blockConcurrencyWhile(async () => {
      const meter = (await this.meter()) ?? { user, project, name, period: 0, paid_until: 0, state: "none" as MeterState };
      const was = meter.state;
      if (meter.paid_until <= now) {
        const charged = await this.charge(meter, now);
        if (charged !== "paid") return { ok: false as const, error: charged };
      }
      // A new preview starts permissioned and open to nobody else, whatever one taken down here allowed.
      if (was === "none" || was === "down") { await this.ctx.storage.delete("access"); await this.clearAccess(); }
      meter.state = "live";
      await this.ctx.storage.put("meter", meter);
      await this.wakeFor(meter.paid_until);
      return { ok: true as const, was };
    });
  }

  /** Publish sharing scope only after Cloudflare has accepted the build. A failed upload leaves
   * the old build's room and grants in place. */
  async commitRoom(room?: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(() => this.publishRoom(room));
  }

  private async publishRoom(room?: string): Promise<void> {
    const previous = await this.ctx.storage.get<string>("access_room");
    if (room) await this.ctx.storage.put("access_room", room); else await this.ctx.storage.delete("access_room");
    if (previous !== room) await this.ctx.storage.delete("access_grants");
  }

  /** The upload failed: what was up before still is (the paused page, or nothing), so the state
   * goes back. The period stays paid; a deploy inside it is free. */
  async uploadFailed(was: MeterState): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (!meter || was === "live") return;
      await this.ctx.storage.put("meter", { ...meter, state: was });
      if (was !== "paused") { await this.clearAccess(); await this.wishes.clear(); }
      await this.ctx.storage.delete("visitor_day");
      if (was === "down") await this.wakeForData(); else await this.wakeForWishes();
    });
  }

  /** Taken down: no more renewals. A redeploy inside the paid period is still free. */
  async takenDown(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (meter) await this.ctx.storage.put("meter", { ...meter, state: "down" });
      await this.clearAccess();
      await this.wishes.clear();
      await this.ctx.storage.delete("visitor_day");
      await this.wakeForData(meter?.state !== "down");
    });
  }

  /** Points the preview back at the upload before, unless it is paused or down: the upload
   * before a paused page is the site that went unpaid. Held across the rollback so a renewal
   * can't pause the preview between the check and Cloudflare. A preview from before the Deploy
   * pack has no meter and rolls back as before. */
  async rollBack(name: string): Promise<{ ok: true; url: string | null } | { ok: false; error: "paused" }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (meter && meter.state !== "live") return { ok: false as const, error: "paused" as const };
      if (await this.namespaceConfig()) {
        const current = await this.namespaceTarget();
        const previous = await this.ctx.storage.get<{ script: string; tenant: string }>("namespace_previous");
        if (!current || !previous) return { ok: true as const, url: null };
        await this.ctx.storage.put({ namespace_current: previous, namespace_previous: current });
        return { ok: true as const, url: await this.previewUrl() };
      }
      return { ok: true as const, url: await rollBack(this.env, name) };
    });
  }

  async status(): Promise<Status> {
    const meter = await this.meter();
    return { state: meter?.state ?? "none", paid_until: meter?.paid_until || null, price_credits: DEPLOY_CREDITS_PER_MONTH };
  }

  /** At the end of a Pacific day: delete its visitor secret. Once wishes have waited long enough: drop their
   * words. At the end of a paid period: charge the
   * next one, or put up the paused page. A preview taken down some other way (a
   * takedown that didn't reach this object) is left down and never charged. */
  override async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const meter = await this.meter();
      const visitors = await this.ctx.storage.get<VisitorDay>("visitor_day");
      if (visitors && (visitors.day !== pacificDay(now) || meter?.state !== "live")) await this.ctx.storage.delete("visitor_day");
      if (meter?.state === "down") {
        if ((await this.ctx.storage.get<number>("app_data_until") ?? Infinity) > now) return this.wakeForData();
        await eraseAppData(this.ctx.storage);
        await this.ctx.storage.delete("app_data_until");
      }
      await this.wishes.expire(now);
      if (!meter || meter.state !== "live") return this.wakeForWishes();
      if (meter.paid_until > now) { await this.wakeFor(meter.paid_until); return; }
      try {
        const account = this.env.CREDITS.get(this.env.CREDITS.idFromName(meter.user));
        if (!(await account.isDeployLive(meter.project))) {
          await this.ctx.storage.put("meter", { ...meter, state: "down" });
          await this.clearAccess();
          await this.wishes.clear();
          await this.ctx.storage.delete("visitor_day");
          await this.wakeForData(true);
          return;
        }
        const charged = await this.charge(meter, now);
        if (charged === "paid") {
          await this.ctx.storage.put("meter", meter);
          await this.wakeFor(meter.paid_until);
          return;
        }
        if (charged === "billing_hold") {
          await this.wakeFor(now + RENEW_RETRY_MS);
          return;
        }
        const namespace = await this.namespaceConfig();
        if (namespace) {
          for (const script of await this.namespaceScripts()) { await takeDown({ ...this.env, DEPLOY_DISPATCH_NAMESPACE: namespace }, script); await this.namespaceDeleted(script); }
          await this.clearNamespace({ keepPlane: true });
        } else await pause(this.env, meter.name);
        await this.ctx.storage.put("meter", { ...meter, state: "paused" });
        await this.ctx.storage.delete("visitor_day");
        await this.wakeForWishes();
      } catch (e) {
        console.error("deploy renewal failed", e instanceof Error ? e.message : e);
        await this.wakeFor(now + RENEW_RETRY_MS);
      }
    });
  }
}
