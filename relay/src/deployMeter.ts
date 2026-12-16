import { DurableObject } from "cloudflare:workers";
import { UNITS_PER_CREDIT, type CreditEnv } from "./credits";
import { pause, rollBack, type DeployEnv } from "./deploy";
import { DEPLOY_CREDITS_PER_MONTH, DEPLOY_PERIOD_MS } from "./deployPrice";
import { accessHash, GRANT_MS, PREVIEW_SESSION_MS, type DeployAccess } from "./deployAccess";
import type { Room } from "./room";

export { DEPLOY_CREDITS_PER_MONTH, DEPLOY_PERIOD_MS };
/** How soon a renewal that couldn't reach the ledger or Cloudflare tries again. */
export const RENEW_RETRY_MS = 10 * 60 * 1000;

/** live: up and paid for; paused: there weren't enough credits for its next period, so it serves the paused page;
 * down: taken down. none: this person never deployed the project. */
export type MeterState = "none" | "live" | "paused" | "down";
type Meter = { user: string; project: string; name: string; period: number; paid_until: number; state: MeterState };
type AccessGrant = { hash: string; user: string; expires: number; kind?: "bootstrap" | "session" };
export type Status = { state: MeterState; paid_until: number | null; price_credits: number };

export interface MeterEnv extends CreditEnv, DeployEnv {
  DEPLOY_METERS: DurableObjectNamespace<DeployMeter>;
  ROOMS: DurableObjectNamespace<Room>;
}

/** One object per hosted preview (its ydp- Worker name), with its own alarm for the monthly
 * renewal. Each period is a separate ledger receipt, `deploy:<name>:<period>`, so a retried
 * charge never debits twice. The lock is held across the ledger call (another Durable Object)
 * and the paused-page upload, which `pause` caps at 10 s, so it stays far under the 30 s limit. */
export class DeployMeter extends DurableObject<MeterEnv> {
  async guarded(): Promise<boolean> { return await this.ctx.storage.get<boolean>("guarded") ?? false; }
  async markGuarded(url: string): Promise<void> { await this.ctx.storage.put({ guarded: true, preview_url: url }); }
  async previewUrl(): Promise<string | null> { return await this.ctx.storage.get<string>("preview_url") ?? null; }
  private async signingKey(): Promise<CryptoKey> {
    let bytes = await this.ctx.storage.get<Uint8Array>("access_key");
    if (!bytes) {
      bytes = crypto.getRandomValues(new Uint8Array(32));
      await this.ctx.storage.put("access_key", bytes);
    }
    return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  }
  private async member(user: string): Promise<boolean> {
    const meter = await this.meter();
    if (!meter || meter.state !== "live") return false;
    if (await this.env.CREDITS.get(this.env.CREDITS.idFromName(meter.user)).deployBlocked()) return false;
    if (user === meter.user) return true;
    const room = await this.ctx.storage.get<string>("access_room");
    return !!room && await this.env.ROOMS.get(this.env.ROOMS.idFromName(room)).canViewDeploy(meter.user, user);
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

  async issueGrant(user: string): Promise<string | null> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!await this.guarded()) return null;
      if (!await this.member(user)) return null;
      return this.mintGrant(user, "bootstrap", GRANT_MS);
    });
  }

  private async mintGrant(user: string, kind: "bootstrap" | "session", lifetime: number): Promise<string> {
    const now = Date.now();
    const grants = (await this.ctx.storage.get<AccessGrant[]>("access_grants") ?? []).filter(g => g.expires > now);
    const mine = grants.filter(g => g.user === user && (g.kind ?? "session") === kind);
    if (mine.length >= 5) grants.splice(grants.indexOf(mine[0]), 1);
    const family = grants.filter(g => (g.kind ?? "session") === kind);
    if (family.length >= 100) grants.splice(grants.indexOf(family[0]), 1);
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await this.signingKey(), new TextEncoder().encode(nonce)));
    const token = nonce + "." + Array.from(signature, b => b.toString(16).padStart(2, "0")).join("");
    grants.push({ hash: await accessHash(token), user, expires: now + lifetime, kind });
    await this.ctx.storage.put("access_grants", grants);
    return token;
  }

  /** A URL capability is spent once; the longer credential travels only in an HttpOnly cookie.
   * Both remain scoped to this preview and current membership is checked on every asset. */
  async exchangeGrant(token: string): Promise<string | null> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const grant = await this.readGrant(token);
      if (!grant || grant.kind === "session" || !await this.member(grant.user)) return null;
      await this.ctx.storage.put("access_grants", (await this.ctx.storage.get<AccessGrant[]>("access_grants") ?? []).filter(g => g.hash !== grant.hash));
      return this.mintGrant(grant.user, "session", PREVIEW_SESSION_MS);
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
    const meter = await this.meter();
    if (!meter || meter.state !== "live" || await this.env.CREDITS.get(this.env.CREDITS.idFromName(meter.user)).deployBlocked()) return false;
    if (await this.ctx.storage.get<DeployAccess>("access") === "public") return true;
    const grant = await this.readGrant(token);
    return !!grant && (grant.kind === "session" || grant.kind === undefined) && await this.member(grant.user);
  }

  async access(): Promise<DeployAccess> {
    return await this.ctx.storage.get<DeployAccess>("access") ?? "permissioned";
  }
  private meter() {
    return this.ctx.storage.get<Meter>("meter");
  }

  private async charge(meter: Meter, now: number): Promise<boolean> {
    const account = this.env.CREDITS.get(this.env.CREDITS.idFromName(meter.user));
    const period = meter.period + 1;
    const result = await account.debit({
      operation: `deploy:${meter.name}:${period}`,
      amount_units: DEPLOY_CREDITS_PER_MONTH * UNITS_PER_CREDIT,
      feature: "deploy_pack",
    });
    if (!result.ok) {
      if (result.error === "insufficient_credits") return false;
      throw new Error(`deploy charge refused: ${result.error}`);
    }
    meter.period = period;
    meter.paid_until = now + DEPLOY_PERIOD_MS;
    return true;
  }

  /** Before an upload: a preview inside a paid period deploys again for free; otherwise the next
   * period is charged now. Refuses at zero credits, before anything reaches Cloudflare. Once paid
   * the preview counts as live and its renewal is armed before the upload starts, so no upload
   * can leave a site up without one. Answers the state before, for `uploadFailed`. */
  async beforeDeploy(user: string, project: string, name: string, now = Date.now(), room?: string): Promise<{ ok: true; was: MeterState } | { ok: false; error: "insufficient_credits" | "not_project_owner" }> {
    if (room && !await this.env.ROOMS.get(this.env.ROOMS.idFromName(room)).canViewDeploy(user, user)) return { ok: false, error: "not_project_owner" };
    return this.ctx.blockConcurrencyWhile(async () => {
      const meter = (await this.meter()) ?? { user, project, name, period: 0, paid_until: 0, state: "none" as MeterState };
      const was = meter.state;
      if (meter.paid_until <= now && !(await this.charge(meter, now))) return { ok: false as const, error: "insufficient_credits" as const };
      meter.state = "live";
      await this.ctx.storage.put("meter", meter);
      await this.ctx.storage.setAlarm(meter.paid_until);
      return { ok: true as const, was };
    });
  }

  /** Publish sharing scope only after Cloudflare has accepted the build. A failed upload leaves
   * the old build's room and grants in place. */
  async commitRoom(room?: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const previous = await this.ctx.storage.get<string>("access_room");
      if (room) await this.ctx.storage.put("access_room", room); else await this.ctx.storage.delete("access_room");
      if (previous !== room) await this.ctx.storage.delete("access_grants");
    });
  }

  /** The upload failed: what was up before still is (the paused page, or nothing), so the state
   * goes back. The period stays paid; a deploy inside it is free. */
  async uploadFailed(was: MeterState): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (!meter || was === "live") return;
      await this.ctx.storage.put("meter", { ...meter, state: was });
      await this.ctx.storage.deleteAlarm();
    });
  }

  /** Taken down: no more renewals. A redeploy inside the paid period is still free. */
  async takenDown(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (meter) await this.ctx.storage.put("meter", { ...meter, state: "down" });
      await this.ctx.storage.deleteAlarm();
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
      return { ok: true as const, url: await rollBack(this.env, name) };
    });
  }

  async status(): Promise<Status> {
    const meter = await this.meter();
    return { state: meter?.state ?? "none", paid_until: meter?.paid_until || null, price_credits: DEPLOY_CREDITS_PER_MONTH };
  }

  /** At the end of a paid period: charge the next one, or put up the paused page. A preview taken
   * down some other way (a takedown that didn't reach this object) is left down and never charged. */
  override async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const meter = await this.meter();
      if (!meter || meter.state !== "live") return;
      const now = Date.now();
      if (meter.paid_until > now) { await this.ctx.storage.setAlarm(meter.paid_until); return; }
      try {
        const account = this.env.CREDITS.get(this.env.CREDITS.idFromName(meter.user));
        if (!(await account.isDeployLive(meter.project))) {
          await this.ctx.storage.put("meter", { ...meter, state: "down" });
          return;
        }
        if (await this.charge(meter, now)) {
          await this.ctx.storage.put("meter", meter);
          await this.ctx.storage.setAlarm(meter.paid_until);
          return;
        }
        await pause(this.env, meter.name);
        await this.ctx.storage.put("meter", { ...meter, state: "paused" });
      } catch (e) {
        console.error("deploy renewal failed", e instanceof Error ? e.message : e);
        await this.ctx.storage.setAlarm(now + RENEW_RETRY_MS);
      }
    });
  }
}
