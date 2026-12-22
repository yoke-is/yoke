import type { SparkleEnv } from "./sparkle";

export const MEMORY_UNITS_PER_SECOND = 50_000;
export const MEMORY_LEASE_MS = 120_000;
export type Lease = {
  operation: string; user: string; reserved: number; baseline: number | null;
  requested?: number; expires: number; recovery?: "identity" | "usage"; recovery_used?: number; state: "opening" | "active" | "closing" | "closed";
};

/** Only counts and scoped credentials pass through the relay. Chat stays on the direct SDK path. */
export class SparkleBudget {
  /** Sparkle's public API, without a trailing slash. */
  readonly base: string;
  private member: string;
  organization: string | undefined;
  constructor(private env: SparkleEnv, user: string) {
    const base = new URL(env.SPARKLE_API_URL ?? "https://api.sparkle.ai/public/v1");
    if (!env.SPARKLE_PARTNER_KEY || base.protocol !== "https:" || base.username || base.password || base.search || base.hash
      || !/^[A-Za-z0-9_-]{1,128}$/.test(user)) throw new Error("memory_not_configured");
    this.base = base.href.replace(/\/$/, "");
    this.member = `${this.base}/partner/members/${user}`;
  }
  private async send(suffix: string, method: string, body?: unknown, operation?: string, missingOk = false) {
    const response = await fetch(`${this.member}${suffix}`, {
      method, redirect: "manual", signal: AbortSignal.timeout(4_000),
      headers: { "X-API-Key": this.env.SPARKLE_PARTNER_KEY!, "content-type": "application/json",
        ...(operation ? { "Idempotency-Key": operation } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok && !(missingOk && response.status === 404)) {
      void response.body?.cancel().catch(() => {});
      throw new Error("memory_unavailable");
    }
    return response;
  }
  async cap(seconds: number): Promise<number> {
    // The funded cumulative ceiling is the whole budget: it survives calendar rollovers and
    // transcript deletion. The body names no monthly cap, so whatever monthly cap Sparkle holds
    // for the member is left as it is.
    const response = await this.send("", "PUT", { total_seconds: seconds }, crypto.randomUUID());
    const value = await response.json<{ total_seconds?: number; used_seconds?: number; organization_id?: string }>();
    if (!value.organization_id || !/^[A-Za-z0-9_-]{1,128}$/.test(value.organization_id) || value.total_seconds !== seconds || !Number.isSafeInteger(value.used_seconds) || value.used_seconds! < 0
      || value.used_seconds! > 1_000_000_000) throw new Error("memory_protocol_unavailable");
    this.organization = value.organization_id;
    return value.used_seconds!;
  }
  async purge() { await this.send("", "DELETE", undefined, undefined, true); }
  async revoke() { await this.send("/keys", "DELETE"); }
  async revokeKey(id: string) { await this.send(`/keys/${id}`, "DELETE", undefined, undefined, true); }
  async key(lease: Lease): Promise<{ raw_key: string; key_id: string }> {
    // Operation IDs are not secrets. Namespace the provider's idempotency cache by member,
    // so another person's chosen nonce can never recover this person's credential.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${this.member}:${lease.operation}`));
    const keyOperation = `yoke-memory-${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")}`;
    return this.mint(["conversation:view", "conversation:create", "conversation:edit", "custom_moment:view"], lease.expires, keyOperation);
  }
  /** A key for the member's custom moments alone, good for a minute. It never leaves the relay. */
  async momentsKey(write: boolean) {
    return this.mint(["custom_moment:view", ...(write ? ["custom_moment:create", "custom_moment:edit"] : [])], Date.now() + 60_000, crypto.randomUUID());
  }
  private async mint(scopes: string[], expires: number, operation: string): Promise<{ raw_key: string; key_id: string }> {
    const response = await this.send("/keys", "POST", { expires_at: new Date(expires).toISOString(), scopes }, operation);
    // A parse error can quote the body, which holds a key.
    const value = await response.json<{ raw_key?: string; api_key?: { id?: string } }>().catch(() => { throw new Error("memory_unavailable"); });
    if (!value.raw_key || !/^spk_(test|live)_[A-Za-z0-9_-]+$/.test(value.raw_key)
      || !value.api_key?.id || !/^[A-Za-z0-9_-]{1,128}$/.test(value.api_key.id)) throw new Error("memory_unavailable");
    return { raw_key: value.raw_key, key_id: value.api_key.id };
  }
}
