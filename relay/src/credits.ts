import { DurableObject } from "cloudflare:workers";
import { SparkleBudget, MEMORY_UNITS_PER_SECOND, MEMORY_LEASE_MS, type Lease } from "./sparkleBudget";
import type { SparkleEnv } from "./sparkle";
import { catalogId, setUpMoments, type Setup } from "./sparkleMoments";
import { ClerkUnavailable, verifiedAddresses, verifyToken, type ClerkEnv } from "./clerk";
import { DEPLOYS_PER_DAY, LIVE_PREVIEWS } from "./deploy";
import { creditAccount, markSignupSpent, noVerifiedEmail, StartLimited } from "./creditAccount";
import { PurchaseLedger, type Purchase, type PurchaseOrder, type PurchaseSession, type PurchaseRefund, type PurchaseHold, type PurchaseResolution, type PurchaseFailure } from "./purchaseLedger";

/** Millionths of a credit keep per-second prices exact without floating point money. */
export const UNITS_PER_CREDIT = 1_000_000;
export const SIGNUP_UNITS = 100 * UNITS_PER_CREDIT;

export type Entry = {
  sequence: number;
  operation: string;
  delta_units: number;
  balance_units: number;
  feature: string;
  created_at: string;
}
export interface Charge {
  operation: string;
  amount_units: number;
  feature: string;
}
export type DebitResult =
  | { ok: true; entry: Entry }
  | { ok: false; error: "invalid_charge" | "operation_conflict" | "insufficient_credits" | "billing_hold" | "account_closed"; balance_units?: number };

type MeterState = { baseline: number; charged: number; organization: string; waived?: number; authorized?: number };
type SpeechLease = {
  operation: string; reservation: string; day: string; input_chars: number; billable_chars: number;
  units_per_char: number; delivered_chars: number; expires: number;
};
/** The catalog last put in `organization`; with `retry`, it isn't all there and is tried again then. */
type MomentSetup = { catalog: string; organization: string; retry?: number };
const MOMENTS_RETRY_MS = 10 * 60_000;
/** How long after a try at marking an older account's mailboxes the next one may be made. */
const SIGNUP_MARK_RETRY_MS = 60 * 60_000;
/** How long a request waits for that: the app gives a whole credits request 5 s. */
const SIGNUP_MARK_WAIT_MS = 2_000;
const SPEECH_DAILY_CHARS = 20_000;
const SPEECH_LEASE_MS = 60_000;

/** Refunds consume previously waived usage first, so a write-off can never become a cash refund. */
function measuredCost(meter: MeterState, used: number) {
  const observed = Math.max(0, used - meter.baseline) * MEMORY_UNITS_PER_SECOND;
  const waived = Math.max(0, (meter.waived ?? 0) - Math.max(0, meter.charged + (meter.waived ?? 0) - observed));
  return { observed, waived, payable: observed - waived };
}

/** One object per verified Clerk subject, shared across that person's devices and organizations.
 * Only trusted Worker code calls debit over RPC; there is no client-facing write endpoint. */
export class CreditAccount extends DurableObject {
  private budgetEnv: Cloudflare.Env & SparkleEnv & Pick<CreditEnv, "CREDIT_PURCHASES_MODE">;
  private momentSetup: Promise<void> | undefined;
  private purchases: PurchaseLedger;
  constructor(ctx: DurableObjectState, env: Cloudflare.Env & SparkleEnv) {
    super(ctx, env);
    this.budgetEnv = env;
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS entries (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      operation TEXT NOT NULL UNIQUE,
      delta_units INTEGER NOT NULL,
      balance_units INTEGER NOT NULL CHECK(balance_units >= 0),
      feature TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS speech_usage (
      period TEXT PRIMARY KEY, chars INTEGER NOT NULL CHECK(chars >= 0)
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS speech_active (
      slot INTEGER PRIMARY KEY CHECK(slot = 1), operation TEXT NOT NULL, reservation TEXT NOT NULL, day TEXT NOT NULL,
      input_chars INTEGER NOT NULL, billable_chars INTEGER NOT NULL, units_per_char INTEGER NOT NULL,
      delivered_chars INTEGER NOT NULL, expires INTEGER NOT NULL
    )`);
    this.purchases = new PurchaseLedger(ctx.storage.sql, {
      latest: () => this.latest(),
      append: (operation, delta, balance, feature) => this.append(operation, delta, balance, feature),
    });
  }

  private async purchaseWork<T>(work: () => T | Promise<T>): Promise<T | PurchaseFailure> {
    return this.ctx.blockConcurrencyWhile(async () => {
      try { return await work(); }
      catch { return { ok: false, error: "billing_unavailable" }; }
    });
  }

  /** This marker survives account deletion, even for a person who never opened their ledger. */
  async closed(): Promise<boolean> { return this.purchases.closed(); }
  async closeCreditAccount(): Promise<void> {
    this.ctx.storage.transactionSync(() => this.purchases.close());
  }

  async createPurchaseOrder(input: PurchaseOrder) {
    return this.purchaseWork(() => this.ctx.storage.transactionSync(() => this.purchases.create(input, this.budgetEnv.CREDIT_PURCHASES_MODE === "test")));
  }
  async recordPurchaseSession(input: PurchaseSession) {
    return this.purchaseWork(() => this.ctx.storage.transactionSync(() => this.purchases.session(input)));
  }
  async purchaseOrder(order: string) { return this.purchases.read(order); }
  async purchaseResolution(resolution: string) { return this.purchases.resolution(resolution); }

  /** Refunded reservations and later provider corrections must still fit after a purchase grant. */
  private async refundableMemory(): Promise<number> {
    const [lease, meter] = await Promise.all([
      this.ctx.storage.get<Lease>("memory_lease"), this.ctx.storage.get<MeterState>("memory_meter"),
    ]);
    const charged = meter?.charged ?? 0, reserved = lease && lease.state !== "closed" ? lease.reserved : 0;
    return Number.isSafeInteger(charged) && charged >= 0 && Number.isSafeInteger(reserved) && reserved >= 0
      && charged <= Number.MAX_SAFE_INTEGER - reserved ? charged + reserved : NaN;
  }
  private refundable(memory: number): number {
    const speech = this.speechLease();
    const refund = speech ? (speech.billable_chars - speech.delivered_chars) * speech.units_per_char : 0;
    return Number.isSafeInteger(refund) && refund >= 0 && memory <= Number.MAX_SAFE_INTEGER - refund ? memory + refund : NaN;
  }

  async applyPurchase(input: Purchase) {
    return this.purchaseWork(async () => {
      const refundable = await this.refundableMemory();
      return this.ctx.storage.transactionSync(() => {
        this.recoverSpeech(Date.now());
        return this.purchases.apply(input, this.refundable(refundable));
      });
    });
  }

  /** A billing hold revokes Memory's funded access through its existing settlement protocol.
   * Speech keeps its lease until the caller reports withheld audio, or its existing expiry.
   * Only Memory's own retry is scheduled; purchase receipts never borrow its alarm. */
  private async reconcileBillingReservations(): Promise<boolean> {
    this.ctx.storage.transactionSync(() => this.recoverSpeech(Date.now()));
    const lease = await this.ctx.storage.get<Lease>("memory_lease");
    if (lease) {
      try {
        if (lease.state !== "closed") await this.closeMemoryLease(lease);
        if (lease.state !== "closed") return false;
        await this.reconcileMemory(lease);
      } catch {
        await this.ctx.storage.setAlarm(Date.now() + 30_000);
        return false;
      }
    }
    return !this.speechLease();
  }

  async holdPurchase(input: PurchaseHold) {
    return this.purchaseWork(async () => {
      const kept = this.ctx.storage.transactionSync(() => this.purchases.hold(input));
      if (!kept.ok || !kept.active) return kept;
      return await this.reconcileBillingReservations() ? kept : { ok: false as const, error: "billing_recovery_pending" as const };
    });
  }
  async reversePurchase(input: PurchaseRefund) {
    return this.purchaseWork(async () => {
      const begun = this.ctx.storage.transactionSync(() => this.purchases.beginRefund(input));
      if (!begun.ok || !("pending" in begun)) return begun;
      if (!await this.reconcileBillingReservations()) return { ok: false as const, error: "billing_recovery_pending" as const };
      return this.ctx.storage.transactionSync(() => this.purchases.finishRefund(input));
    });
  }
  async previewPurchaseResolution(hold: string, delta: number) {
    return this.purchaseWork(async () => {
      if (this.purchases.closed()) return { ok: false as const, error: "account_closed" as const };
      if (!this.purchases.held()) return { ok: false as const, error: "operation_conflict" as const };
      if (!await this.reconcileBillingReservations()) return { ok: false as const, error: "billing_recovery_pending" as const };
      const refundable = await this.refundableMemory();
      return this.ctx.storage.transactionSync(() => this.purchases.preview(hold, delta, this.refundable(refundable)));
    });
  }
  async resolvePurchase(input: PurchaseResolution) {
    return this.purchaseWork(async () => {
      // Replaying a resolution must not close a fresh allowance opened after that hold ended.
      if (input && this.purchases.resolution(input.resolution)) {
        return this.ctx.storage.transactionSync(() => this.purchases.resolve(input, 0));
      }
      if (this.purchases.closed()) return { ok: false as const, error: "account_closed" as const };
      if (this.purchases.held() && !await this.reconcileBillingReservations()) return { ok: false as const, error: "billing_recovery_pending" as const };
      const refundable = await this.refundableMemory();
      return this.ctx.storage.transactionSync(() => this.purchases.resolve(input, this.refundable(refundable)));
    });
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T | { error: string }> {
    // A rejected blockConcurrencyWhile resets the object and can log its exception. Return a
    // fixed public failure inside the gate so a transient upstream error leaves recovery live.
    // At most five fetches, each capped at 4 s, leave margin under the 30 s gate limit.
    return this.ctx.blockConcurrencyWhile(async () => {
      try { return await work(); }
      catch { return { error: "memory_unavailable" }; }
    });
  }

  /** The journal survives loss of an HTTP response and object eviction. A reservation reduces
   * spendable credits before any upstream key or allowance can be opened. */
  async authorizeMemory(user: string, operation: string, requestedSeconds = 2000) {
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(operation)) return { error: "invalid_operation" };
    if (!Number.isSafeInteger(requestedSeconds) || requestedSeconds < 1 || requestedSeconds > 2000) return { error: "invalid_allowance" };
    return this.exclusive(async () => {
      const problem = this.purchases.problem();
      if (problem) return { error: problem };
      if (await this.ctx.storage.get("memory_purging")) return { error: "memory_busy" };
      let lease = await this.ctx.storage.get<Lease>("memory_lease");
      if (lease && lease.state !== "closed") {
        if (lease.operation !== operation || lease.state !== "active" || lease.expires <= Date.now()) {
          if (lease.expires <= Date.now()) await this.closeMemoryLease(lease);
          return { error: "memory_busy" };
        }
        if ((lease.requested ?? lease.reserved / MEMORY_UNITS_PER_SECOND) !== requestedSeconds) return { error: "operation_conflict" };
        try {
          const upstream = new SparkleBudget(this.budgetEnv, user);
          const used = await upstream.cap(0);
          const meter = await this.ctx.storage.get<{ organization: string }>("memory_meter");
          if (meter?.organization !== upstream.organization) {
            await this.closeMemoryLease(lease);
            return { error: "memory_recovery_pending" };
          }
          const ceiling = lease.baseline! + lease.reserved / MEMORY_UNITS_PER_SECOND;
          if (used >= ceiling) { await this.closeMemoryLease(lease); return { error: "insufficient_credits" }; }
          await upstream.cap(ceiling);
          const key = await upstream.key(lease);
          return { ...key, operation, seconds: lease.reserved / MEMORY_UNITS_PER_SECOND, expires_in_ms: Math.max(0, lease.expires - Date.now()) };
        } catch {
          await this.ctx.storage.setAlarm(Date.now() + 30_000);
          return { error: "memory_unavailable" };
        }
      }
      // An operation cannot be reused after settlement, including after a newer lease.
      if (this.ctx.storage.sql.exec("SELECT 1 FROM entries WHERE operation = ?", `memory:${operation}:reserve`).toArray().length) {
        return { error: "operation_closed" };
      }
      this.ctx.storage.transactionSync(() => this.recoverSpeech(Date.now()));
      let seconds = Math.min(requestedSeconds, Math.floor(this.initialize().balance_units / MEMORY_UNITS_PER_SECOND));
      if (!seconds) return { error: "insufficient_credits" };
      if (lease?.state === "closed") {
        await this.reconcileMemory(lease);
        seconds = Math.min(requestedSeconds, Math.floor(this.initialize().balance_units / MEMORY_UNITS_PER_SECOND));
        if (!seconds) return { error: "insufficient_credits" };
      }
      // Validate configuration before taking a hold. No upstream request happens on zero credit.
      const upstream = new SparkleBudget(this.budgetEnv, user);
      lease = { operation, user, reserved: seconds * MEMORY_UNITS_PER_SECOND, baseline: null,
        requested: requestedSeconds, expires: Date.now() + MEMORY_LEASE_MS, state: "opening" };
      const current = lease;
      await this.ctx.storage.transaction(async (tx) => {
        const balance = this.initialize().balance_units;
        this.append(`memory:${operation}:reserve`, -current.reserved, balance - current.reserved, "memory_reserve");
        await tx.put("memory_lease", current);
        await tx.setAlarm(current.expires);
      });
      try {
        const baseline = await upstream.cap(0);
        // Old keys must be revoked before the funded allowance is opened.
        await upstream.revoke();
        lease.baseline = baseline;
        const meter = await this.ctx.storage.get<{ organization: string }>("memory_meter");
        if (meter && meter.organization !== upstream.organization) throw new Error("memory_identity_changed");
        if (!meter) await this.ctx.storage.put("memory_meter", { baseline, charged: 0, organization: upstream.organization });
        await this.ctx.storage.put("memory_lease", lease);
        const organization = upstream.organization;
        await upstream.cap(baseline + seconds);
        if (upstream.organization !== organization) {
          await this.closeMemoryLease(lease);
          return { error: "memory_recovery_pending" };
        }
        lease.state = "active";
        await this.ctx.storage.put("memory_lease", lease);
        const key = await upstream.key(lease);
        return { ...key, operation, seconds, expires_in_ms: Math.max(0, lease.expires - Date.now()) };
      } catch {
        // A timeout can mean the allowance opened. Keep the reservation until recovery closes
        // the cap and revokes all keys; never turn an ambiguous result into free usage.
        await this.ctx.storage.setAlarm(Date.now() + 30_000);
        return { error: "memory_unavailable" };
      }
    });
  }

  /** Puts Yoke's moments in this person's Sparkle organization, once per catalog. It never fails the
   * read it runs ahead of. Past `deadline` it only revokes the key it made. Outside `exclusive`, whose 30 s
   * gate is too short for a first run's two dozen requests. */
  async setUpMoments(user: string, deadline: number): Promise<void> {
    await (this.momentSetup ??= this.runMomentSetup(user, deadline).finally(() => { this.momentSetup = undefined; }));
  }

  private async runMomentSetup(user: string, deadline: number) {
    const current = async () => (await this.ctx.storage.get<MeterState>("memory_meter"))?.organization;
    const organization = await current();
    const catalog = await catalogId();
    const last = await this.ctx.storage.get<MomentSetup>("memory_moments");
    if (!organization || Date.now() >= deadline
      || (last?.catalog === catalog && last.organization === organization && !(last.retry && last.retry <= Date.now()))) return;
    const dryRun = this.budgetEnv.SPARKLE_MOMENTS === "dry-run";
    let setup: Setup | { stopped: string };
    try {
      const upstream = new SparkleBudget(this.budgetEnv, user);
      const key = await upstream.momentsKey(!dryRun);
      try { setup = await setUpMoments(upstream.base, key.raw_key, deadline, dryRun); }
      finally { await upstream.revokeKey(key.key_id).catch(() => {}); }
    } catch (e) { setup = { stopped: (e as Error).message }; }
    console.log("memory moments", JSON.stringify({ ...(dryRun ? { dry_run: true } : {}), ...setup }));
    // Deleting the organization meanwhile deletes this record too, so don't write it back.
    if (dryRun || await current() !== organization) return;
    await this.ctx.storage.put<MomentSetup>("memory_moments", { catalog, organization,
      ...(setup.stopped ? { retry: Date.now() + MOMENTS_RETRY_MS } : {}) });
  }

  private async closeMemoryLease(lease: Lease) {
    if (lease.state === "closed") return;
    if (lease.recovery) { await this.recoverMemoryLease(lease); return; }
    lease.state = "closing";
    await this.ctx.storage.put("memory_lease", lease);
    if (lease.baseline === null) {
      // No funded ceiling or credential can be issued before the baseline is journaled.
      // Even an older API or an unreachable provider cannot turn this empty lease into usage.
      await this.ctx.storage.transaction(async (tx) => {
        const balance = this.initialize().balance_units;
        this.append(`memory:${lease.operation}:settle`, lease.reserved, balance + lease.reserved, "memory_settle");
        lease.state = "closed";
        await tx.put("memory_lease", lease);
        await tx.deleteAlarm();
      });
      return;
    }
    const upstream = new SparkleBudget(this.budgetEnv, lease.user);
    const used = await upstream.cap(0);
    await upstream.revoke();
    const meter = await this.ctx.storage.get<MeterState>("memory_meter");
    if (meter && meter.organization !== upstream.organization) {
      lease.recovery = "identity";
      await this.recoverMemoryLease(lease);
      return;
    }
    const measured = meter ? measuredCost(meter, used) : { payable: 0, waived: 0 };
    const charged = measured.payable;
    const released = lease.reserved + (meter?.charged ?? 0) - charged;
    if (released < 0 || !Number.isSafeInteger(released)) {
      lease.recovery = "usage";
      lease.recovery_used = used;
      await this.recoverMemoryLease(lease);
      return;
    }
    await this.ctx.storage.transaction(async (tx) => {
      const balance = this.initialize().balance_units;
      this.append(`memory:${lease.operation}:settle`, released, balance + released, "memory_settle");
      if (meter) await tx.put("memory_meter", { ...meter, charged, waived: measured.waived, authorized: meter.charged + lease.reserved });
      lease.state = "closed";
      await tx.put("memory_lease", lease);
      await tx.setAlarm(Math.max(Date.now() + 30_000, lease.expires + 30_000));
    });
  }

  /** A replaced organization cannot prove the old lease's consumption. Wait out every old
   * credential before releasing an unprovable hold; never invent a charge from the new meter.
   * An over-cap count proves the whole hold was consumed, but cannot take balance below zero. */
  private async recoverMemoryLease(lease: Lease) {
    const safeAfter = lease.expires + 30_000;
    if (Date.now() < safeAfter) {
      await this.ctx.storage.put("memory_lease", lease);
      await this.ctx.storage.setAlarm(safeAfter);
      return;
    }
    const released = lease.recovery === "identity" ? lease.reserved : 0;
    const meter = await this.ctx.storage.get<MeterState>("memory_meter");
    await this.ctx.storage.transaction(async (tx) => {
      const balance = this.initialize().balance_units;
      this.append(`memory:${lease.operation}:recover:${lease.recovery}`, released, balance + released, "memory_recovery");
      if (lease.recovery === "usage" && meter) {
        const measured = measuredCost(meter, lease.recovery_used ?? lease.baseline! + lease.reserved / MEMORY_UNITS_PER_SECOND);
        const charged = meter.charged + lease.reserved;
        await tx.put("memory_meter", { ...meter, charged, authorized: charged,
          waived: measured.waived + Math.max(0, measured.payable - charged) });
        await tx.setAlarm(Date.now() + 30_000);
      } else {
        await tx.delete("memory_meter");
        await tx.deleteAlarm();
      }
      lease.state = "closed";
      await tx.put("memory_lease", lease);
    });
  }

  /** An upstream transaction can refund its reservation after a timed-out upload. Compare
   * retained cumulative counts again, so those refunds return credit even across leases. */
  private async reconcileMemory(lease: Lease) {
    const meter = await this.ctx.storage.get<MeterState>("memory_meter");
    if (!meter) return;
    const upstream = new SparkleBudget(this.budgetEnv, lease.user);
    const used = await upstream.cap(0);
    if (meter.organization !== upstream.organization) {
      await this.resetMemoryMeter(lease, "identity");
      return;
    }
    const measured = measuredCost(meter, used);
    const correction = meter.charged - measured.payable;
    if (!correction) {
      if (measured.waived !== (meter.waived ?? 0)) await this.ctx.storage.put("memory_meter", { ...meter, waived: measured.waived });
      return;
    }
    await this.ctx.storage.transaction(async (tx) => {
      const balance = this.initialize().balance_units;
      const event = this.latest()!.sequence + 1;
      if (correction > 0) {
        this.append(`memory:${lease.operation}:refund:${event}`, correction, balance + correction, "memory_refund");
        await tx.put("memory_meter", { ...meter, charged: measured.payable, waived: measured.waived });
      } else {
        // A late count is still real usage, but cannot exceed the original funded authorization
        // or take spendable credit negative. Any provider excess is explicitly written off.
        const collectible = Math.min(-correction, balance, Math.max(0, (meter.authorized ?? Math.max(0, (lease.baseline ?? meter.baseline) - meter.baseline) * MEMORY_UNITS_PER_SECOND + lease.reserved) - meter.charged));
        this.append(`memory:${lease.operation}:late:${event}`, -collectible, balance - collectible, "memory_late");
        await tx.put("memory_meter", { ...meter, charged: meter.charged + collectible,
          waived: measured.waived + (-correction - collectible) });
      }
    });
  }

  private async resetMemoryMeter(lease: Lease, reason: "identity" | "usage") {
    await this.ctx.storage.transaction(async (tx) => {
      const balance = this.initialize().balance_units;
      this.append(`memory:${lease.operation}:reset:${reason}`, 0, balance, "memory_recovery");
      await tx.delete("memory_meter");
    });
  }

  async settleMemory(operation?: string) {
    return this.exclusive(async () => {
      const lease = await this.ctx.storage.get<Lease>("memory_lease");
      if (!lease) return { ok: true, balance_units: this.initialize().balance_units };
      if (operation !== undefined && lease.operation !== operation) return { error: "unknown_operation" };
      await this.closeMemoryLease(lease);
      return lease.state === "closed" ? { ok: true, balance_units: this.initialize().balance_units }
        : { pending: true, balance_units: this.initialize().balance_units };
    });
  }

  /** Whether Yoke ever opened a Sparkle allowance for this person. The hold is entered before the first
   * request to Sparkle and receipts are never removed, so without one Yoke made no member there. */
  async memoryEverFunded(): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM entries WHERE feature = 'memory_reserve' LIMIT 1").toArray().length > 0;
  }

  async purgeMemory(user: string) {
    return this.exclusive(async () => {
      const lease = await this.ctx.storage.get<Lease>("memory_lease");
      await this.ctx.storage.put("memory_purging", user);
      await this.ctx.storage.setAlarm(Date.now() + 30_000);
      if (lease && lease.state !== "closed") {
        await this.closeMemoryLease(lease);
        if ((await this.ctx.storage.get<Lease>("memory_lease"))?.state !== "closed") return { error: "memory_recovery_pending" };
      }
      // A close can clear its own alarm; arm the purge retry after that close has finished.
      await this.ctx.storage.setAlarm(Date.now() + 30_000);
      await this.finishPurge(user);
      return { ok: true };
    });
  }

  private async finishPurge(user: string) {
    await new SparkleBudget(this.budgetEnv, user).purge();
    // A fresh organization starts a new usage epoch. Keep the historical credit receipts;
    // deleting transcripts/member must never turn historical consumption into a refund.
    await this.ctx.storage.transaction(async (tx) => {
      await tx.delete(["memory_meter", "memory_lease", "memory_purging", "memory_moments"]);
      await tx.deleteAlarm();
    });
  }

  override async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const purging = await this.ctx.storage.get<string>("memory_purging");
      const lease = await this.ctx.storage.get<Lease>("memory_lease");
      if (!lease && !purging) return;
      try {
        if (purging) {
          if (lease && lease.state !== "closed") {
            await this.closeMemoryLease(lease);
            if ((await this.ctx.storage.get<Lease>("memory_lease"))?.state !== "closed") return;
          }
          await this.finishPurge(purging);
          return;
        }
        if (!lease) return;
        if (lease.state === "closed") {
          await this.reconcileMemory(lease);
          await this.ctx.storage.deleteAlarm();
        } else await this.closeMemoryLease(lease);
      } catch { await this.ctx.storage.setAlarm(Date.now() + 30_000); }
    });
  }

  private latest(): Entry | undefined {
    return this.ctx.storage.sql.exec<Entry>("SELECT * FROM entries ORDER BY sequence DESC LIMIT 1").toArray()[0];
  }

  private append(operation: string, delta: number, balance: number, feature: string): Entry {
    if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(balance) || balance < 0) throw new Error("unsafe credit journal arithmetic");
    return this.ctx.storage.sql.exec<Entry>(
      "INSERT INTO entries (operation, delta_units, balance_units, feature, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *",
      operation, delta, balance, feature, new Date().toISOString(),
    ).one();
  }

  /** A ledger nothing opened (`open`) starts without the sign-up grant. */
  private initialize(): Entry {
    const prior = this.latest();
    if (prior) return prior;
    if (this.purchases.closed()) throw new Error("credit account is closed");
    return this.append("signup", 0, 0, "signup");
  }

  /** Whether the ledger has started (`open`), so its sign-up grant is decided. */
  async started(): Promise<boolean> {
    return this.latest() !== undefined;
  }

  /** Where the sign-up grant stands: `undecided` before the ledger starts, `unmarked` when it had a
   * grant and its mailboxes aren't known to be marked (`signupMarker`), else `settled`. */
  async signupState(): Promise<"undecided" | "unmarked" | "settled" | "closed"> {
    if (this.purchases.closed()) return "closed";
    if (!this.latest()) return "undecided";
    return (await this.hadSignupGrant()) && (await this.ctx.storage.get("signup_mark")) !== "done" ? "unmarked" : "settled";
  }

  /** Marks the mailboxes of an `unmarked` ledger, whose account is `person`'s, at most one try per
   * SIGNUP_MARK_RETRY_MS. Waits SIGNUP_MARK_WAIT_MS at most; a slower try goes on after that. */
  async markSignupMailboxes(person: { user: string; issuer: string }): Promise<void> {
    const last = await this.ctx.storage.get<number | "done">("signup_mark");
    if (last === "done" || (last !== undefined && Date.now() < last + SIGNUP_MARK_RETRY_MS)) return;
    await this.ctx.storage.put("signup_mark", Date.now());
    const mark = async () => {
      const addresses = await verifiedAddresses(this.budgetEnv, person.user, person.issuer);
      if (!addresses.length) return;
      await markSignupSpent(this.budgetEnv, person.user, addresses);
      await this.ctx.storage.put("signup_mark", "done");
    };
    const marking = mark().catch((e) => {
      console.warn("an older account's mailboxes weren't marked, trying again later:", e instanceof ClerkUnavailable ? e.message : "storage failed");
    });
    this.ctx.waitUntil(marking);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([marking, new Promise<void>((done) => { timer = setTimeout(done, SIGNUP_MARK_WAIT_MS); })]);
    if (timer !== undefined) clearTimeout(timer);
  }

  /** Whether the ledger started with a sign-up grant of more than nothing. */
  async hadSignupGrant(): Promise<boolean> {
    const first = this.ctx.storage.sql.exec<{ delta_units: number }>("SELECT delta_units FROM entries WHERE operation = 'signup' LIMIT 1").toArray()[0];
    return (first?.delta_units ?? 0) > 0;
  }

  /** On the object named by `signupMarker`: claims that mailbox's sign-up grant for `user`. True when
   * it is theirs, unclaimed until now or claimed by them before; false when another account has it.
   * Storage calls with no other await between them run without another request interleaving. */
  async claimSignup(user: string): Promise<boolean> {
    const owner = await this.ctx.storage.get<string>("signup_owner");
    if (owner === undefined) {
      await this.ctx.storage.put("signup_owner", user);
      return true;
    }
    return owner === user;
  }

  /** On the object named by `signupMarker`: gives back `user`'s claim, for an account whose grant
   * another of its mailboxes withheld. */
  async releaseSignup(user: string): Promise<void> {
    if ((await this.ctx.storage.get<string>("signup_owner")) === user) await this.ctx.storage.delete("signup_owner");
  }

  /** Starts the ledger with the sign-up grant, or without it; one already started keeps what it has.
   * `marked` when the grant's mailboxes are marked already. */
  async open(grant: boolean, marked = false): Promise<void> {
    if (this.purchases.closed()) return;
    if (grant && marked && !this.latest()) void this.ctx.storage.put("signup_mark", "done");
    this.ctx.storage.transactionSync(() => {
      if (!this.latest()) this.append("signup", grant ? SIGNUP_UNITS : 0, grant ? SIGNUP_UNITS : 0, "signup");
    });
  }

  private speechLease(): SpeechLease | undefined {
    return this.ctx.storage.sql.exec<SpeechLease>("SELECT * FROM speech_active WHERE slot = 1").toArray()[0];
  }

  private speechUsage(period: string) {
    return this.ctx.storage.sql.exec<{ chars: number }>("SELECT chars FROM speech_usage WHERE period = ?", period).toArray()[0]?.chars ?? 0;
  }

  private addSpeechUsage(period: string, chars: number) {
    this.ctx.storage.sql.exec(`INSERT INTO speech_usage (period, chars) VALUES (?, ?)
      ON CONFLICT(period) DO UPDATE SET chars = chars + excluded.chars`, period, chars);
  }

  private settleSpeech(lease: SpeechLease, attempted: boolean) {
    const refund = (lease.billable_chars - lease.delivered_chars) * lease.units_per_char;
    if (refund) {
      const balance = this.initialize().balance_units;
      this.append(`speech:${lease.operation}:refund`, refund, balance + refund, "read_aloud");
    }
    if (!attempted) this.ctx.storage.sql.exec("UPDATE speech_usage SET chars = chars - ? WHERE period = ?", lease.input_chars, lease.day);
    this.ctx.storage.sql.exec("DELETE FROM speech_active WHERE slot = 1");
  }

  /** Recover the refundable balance before it can be read or spent after a Worker disconnect. */
  private recoverSpeech(now: number) {
    const lease = this.speechLease();
    if (lease && lease.expires <= now) this.settleSpeech(lease, true);
  }

  async reserveSpeech(operation: string, reservation: string, inputChars: number, billableChars: number, unitsPerChar: number) {
    return this.ctx.storage.transactionSync(() => {
      const problem = this.purchases.problem();
      if (problem) return problem;
      const now = Date.now();
      this.recoverSpeech(now);
      const receipt = `speech:${operation}:charge`;
      if (this.ctx.storage.sql.exec("SELECT 1 FROM entries WHERE operation = ?", receipt).toArray().length) return "operation_closed";
      if (this.speechLease()) return "speech_busy";
      const day = new Date(now).toISOString().slice(0, 10);
      if (this.speechUsage(day) + inputChars > SPEECH_DAILY_CHARS) return "daily_limit";
      const balance = this.initialize().balance_units;
      const due = billableChars * unitsPerChar;
      if (balance < due) return "insufficient_credits";
      this.append(receipt, -due, balance - due, "read_aloud");
      this.addSpeechUsage(day, inputChars);
      this.ctx.storage.sql.exec("INSERT INTO speech_active VALUES (1, ?, ?, ?, ?, ?, ?, 0, ?)",
        operation, reservation, day, inputChars, billableChars, unitsPerChar, now + SPEECH_LEASE_MS);
      return null;
    });
  }

  /** Called only on the account whose Clerk subject authorized this operation. */
  async deliverSpeech(reservation: string, billableChars: number) {
    return this.ctx.storage.transactionSync(() => {
      if (this.purchases.problem()) return false;
      this.recoverSpeech(Date.now());
      const lease = this.speechLease();
      if (lease?.reservation !== reservation || lease.delivered_chars + billableChars > lease.billable_chars) return false;
      this.ctx.storage.sql.exec("UPDATE speech_active SET delivered_chars = delivered_chars + ? WHERE slot = 1", billableChars);
      return true;
    });
  }

  async finishSpeech(reservation: string, attempted: boolean, withheldChars = 0) {
    this.ctx.storage.transactionSync(() => {
      const lease = this.speechLease();
      if (lease?.reservation !== reservation) return;
      // An abort can leave a ready clip journaled even though the response never took it.
      lease.delivered_chars = Math.max(0, lease.delivered_chars - withheldChars);
      this.settleSpeech(lease, attempted || lease.delivered_chars > 0);
    });
  }

  /** Used on the singleton budget object, whose name cannot be a Clerk subject. A provider
   * can bill an attempted call even when audio or alignment is unusable, so this cap is gross. */
  async spendSpeechBudget(billableChars: number, ceiling: number) {
    return this.ctx.storage.transactionSync(() => {
      const month = new Date().toISOString().slice(0, 7);
      if (billableChars > ceiling - this.speechUsage(month)) return false;
      this.addSpeechUsage(month, billableChars);
      return true;
    });
  }

  async account(before?: number): Promise<{ balance_units: number; units_per_credit: number; entries: Entry[]; next_before: number | null; problem?: "billing_hold" | "account_closed" }> {
    return this.ctx.storage.transactionSync(() => {
      this.recoverSpeech(Date.now());
      const balance = this.purchases.closed() ? this.latest()?.balance_units ?? 0 : this.initialize().balance_units;
      const entries = this.ctx.storage.sql.exec<Entry>(
        "SELECT * FROM entries WHERE sequence < ? ORDER BY sequence DESC LIMIT 100",
        before ?? Number.MAX_SAFE_INTEGER,
      ).toArray();
      return { balance_units: balance, units_per_credit: UNITS_PER_CREDIT, entries, ...(this.purchases.problem() ? { problem: this.purchases.problem()! } : {}),
        next_before: entries.length === 100 ? entries[entries.length - 1].sequence : null };
    });
  }

  /** Counts a deploy of `project` against this person's quotas before it is uploaded: at most
   * DEPLOYS_PER_DAY in the UTC `day`, and no project past LIVE_PREVIEWS live ones. The project
   * counts as live from here, so two deploys at once can't both take the last place; `was_live`
   * lets a failed upload put it back. A refused deploy isn't counted; one that fails at Cloudflare is. */
  async reserveDeploy(project: string, day: string): Promise<{ ok: true; was_live: boolean } | { ok: false; error: "blocked" | "daily_quota" | "live_quota" }> {
    if (this.purchases.closed()) return { ok: false, error: "blocked" };
    if (await this.ctx.storage.get<boolean>("deploys_blocked")) return { ok: false, error: "blocked" };
    const used = await this.ctx.storage.get<{ day: string; count: number }>("deploys_today");
    const count = used?.day === day ? used.count : 0;
    if (count >= DEPLOYS_PER_DAY) return { ok: false, error: "daily_quota" };
    const live = (await this.ctx.storage.get<string[]>("deploys_live")) ?? [];
    const wasLive = live.includes(project);
    if (!wasLive && live.length >= LIVE_PREVIEWS) return { ok: false, error: "live_quota" };
    await this.ctx.storage.put({ deploys_today: { day, count: count + 1 }, deploys_live: wasLive ? live : [...live, project] });
    return { ok: true, was_live: wasLive };
  }

  async isDeployLive(project: string): Promise<boolean> {
    return ((await this.ctx.storage.get<string[]>("deploys_live")) ?? []).includes(project);
  }

  /** The ids of this person's live previews: a project's, or `<project>.<product>`. */
  async liveDeploys(): Promise<string[]> {
    return (await this.ctx.storage.get<string[]>("deploys_live")) ?? [];
  }

  /** Blocks (or unblocks) this person's deploys; a takedown still works while blocked. */
  async setDeployBlocked(blocked: boolean): Promise<void> {
    if (blocked) await this.ctx.storage.put("deploys_blocked", true);
    else await this.ctx.storage.delete("deploys_blocked");
  }

  /** Forgets this person's deploy count and live list, once their previews are down. A block
   * stays: a deleted account's ids aren't reused, and it stops a still-valid token deploying. */
  async clearDeploys(): Promise<void> {
    await this.ctx.storage.delete(["deploys_today", "deploys_live"]);
  }

  /** Lists a hosted app that is about to keep data for this person, so deleting their account finds it.
   * False once they are blocked, as deleting the account does first: nothing new is kept for them then. */
  async noteAppData(name: string): Promise<boolean> {
    if (await this.deployBlocked()) return false;
    const names = await this.appDataNames();
    if (!names.includes(name)) await this.ctx.storage.put("app_data", [...names, name]);
    return true;
  }
  async appDataNames(): Promise<string[]> {
    return (await this.ctx.storage.get<string[]>("app_data")) ?? [];
  }
  async forgetAppData(name: string): Promise<void> {
    await this.ctx.storage.put("app_data", (await this.appDataNames()).filter((n) => n !== name));
  }

  async deployBlocked(): Promise<boolean> {
    return this.purchases.closed() || (await this.ctx.storage.get<boolean>("deploys_blocked")) === true;
  }

  /** Records whether `project`'s preview is live: false after a takedown or a failed first upload. */
  async setDeployLive(project: string, live: boolean): Promise<void> {
    const list = ((await this.ctx.storage.get<string[]>("deploys_live")) ?? []).filter((p) => p !== project);
    await this.ctx.storage.put("deploys_live", live ? [...list, project] : list);
  }

  /** Atomically debit an immutable, server-assigned usage ID. Retry with the same facts returns
   * the original receipt, even after other charges; conflicting reuse is refused. */
  async debit(charge: Charge): Promise<DebitResult> {
    if (!charge || typeof charge.operation !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(charge.operation)
      || charge.operation === "signup" || /^purchase(?:-refund|-resolve)?:/.test(charge.operation) || !Number.isSafeInteger(charge.amount_units) || charge.amount_units <= 0
      || typeof charge.feature !== "string" || !/^[a-z][a-z0-9_]{0,39}$/.test(charge.feature)) {
      return { ok: false, error: "invalid_charge" };
    }
    return this.ctx.storage.transactionSync(() => {
      const problem = this.purchases.problem();
      if (problem) return { ok: false, error: problem };
      this.recoverSpeech(Date.now());
      const balance = this.initialize().balance_units;
      const prior = this.ctx.storage.sql.exec<Entry>("SELECT * FROM entries WHERE operation = ?", charge.operation).toArray()[0];
      if (prior) return prior.delta_units === -charge.amount_units && prior.feature === charge.feature
        ? { ok: true, entry: prior }
        : { ok: false, error: "operation_conflict" };
      if (balance < charge.amount_units) return { ok: false, error: "insufficient_credits", balance_units: balance };
      return { ok: true, entry: this.append(charge.operation, -charge.amount_units, balance - charge.amount_units, charge.feature) };
    });
  }
}

export interface CreditEnv extends ClerkEnv {
  CREDITS: DurableObjectNamespace<CreditAccount>;
  /** Only an isolated test deployment may create purchase orders; off by default. Recovery stays available. */
  CREDIT_PURCHASES_MODE?: string;
  /** Worker secret keying the HMAC that names each mailbox's sign-up record (`signupMarker`).
   * Without it, where Clerk can be read, no new account gets the sign-up grant. */
  SIGNUP_MAILBOX_KEY?: string;
  ROOMS_RL?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

/** Identity comes only from Clerk, never a query parameter or request body. */
export async function credits(request: Request, env: CreditEnv): Promise<Response> {
  const respond = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  if (request.method !== "GET") return respond({ error: "method_not_allowed" }, 405);
  const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!token) return respond({ error: "unauthorized" }, 401);
  const before = new URL(request.url).searchParams.get("before");
  if (before !== null && (!/^[1-9]\d{0,15}$/.test(before) || !Number.isSafeInteger(Number(before)))) {
    return respond({ error: "bad_cursor" }, 400);
  }
  let account: Awaited<ReturnType<typeof creditAccount>>;
  try {
    account = await creditAccount(env, token);
  } catch (e) {
    if (e instanceof StartLimited) return respond({ error: "rate_limited" }, 429);
    return noVerifiedEmail(e) ?? respond({ error: "credits_unavailable" }, 503);
  }
  return respond(await account.account(before === null ? undefined : Number(before)));
}
