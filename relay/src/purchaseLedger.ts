import type { Entry } from "./credits";

export interface PurchaseOrder {
  order: string; buyer: string; issuer: string; merchant: string; mode: "test";
  catalog: string; pack: string; price: string; tax_behavior: "inclusive" | "exclusive" | "unspecified";
  amount_minor: number; currency: "usd"; credit_units: number;
}
export interface Purchase {
  order: string; session: string; payment_intent: string; mode: "test";
  catalog: string; pack: string; amount_minor: number; currency: "usd"; credit_units: number;
}
export interface PurchaseSession { order: string; session: string; payment_intent?: string }
export interface PurchaseRefund { order: string; session: string; payment_intent: string; refund: string; mode: "test" }
export interface PurchaseHold { order: string; hold: string; reason: "partial_refund" | "dispute" | "spent_refund" }
export interface ResolutionPreview {
  hold: string; delta_units: number; expected_balance_units: number; expected_revision: number;
  acknowledged_unreversed_units: number;
}
export interface PurchaseResolution extends ResolutionPreview { resolution: string; operator: string }
export type PurchaseFailure = { ok: false; error: "invalid_purchase" | "operation_conflict" | "unknown_order" | "account_unopened" | "account_closed" | "purchases_unavailable" | "order_refunded" | "billing_hold" | "billing_recovery_pending" | "billing_unavailable" | "unsafe_balance" | "stale_resolution" };
export type GrantReceipt = { ok: true; operation: string; credited_units: number; duplicate: boolean };
export type RefundReceipt = { ok: true; operation: string; reversed_units: number; duplicate: boolean };
export type HoldReceipt = { ok: true; hold: string; active: boolean; duplicate: boolean };
export type ResolutionReceipt = { ok: true; operation: string; adjusted_units: number; balance_units: number; duplicate: boolean };

type Row = {
  order_id: string; facts: string; merchant: string; mode: string; session: string | null; intent: string | null;
  credited: number; reversed: number; grant_receipt: string | null; full_refund: string | null;
  refund_receipt: string | null; refund_blocked: number; revision: number; created: number;
};
type HoldRow = { hold_id: string; order_id: string; reason: string; active: number };
interface Journal { latest(): Entry | undefined; append(operation: string, delta: number, balance: number, feature: string): Entry }
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const TAG = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION = /^cs_test_[A-Za-z0-9]{1,160}$/;
const INTENT = /^pi_[A-Za-z0-9]{1,160}$/;
const REFUND = /^(?:re_|loss_pi_)[A-Za-z0-9]{1,160}$/;
const ORDER_FIELDS = ["order", "buyer", "issuer", "merchant", "mode", "catalog", "pack", "price", "tax_behavior", "amount_minor", "currency", "credit_units"];
const PURCHASE_FIELDS = ["order", "session", "payment_intent", "mode", "catalog", "pack", "amount_minor", "currency", "credit_units"];
const RESOLUTION_FIELDS = ["hold", "delta_units", "expected_balance_units", "expected_revision", "acknowledged_unreversed_units"];
const fail = (error: PurchaseFailure["error"]): PurchaseFailure => ({ ok: false, error });
const integer = (n: unknown, min = 0): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= min;
const matches = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);
function fields(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && required.every((k) => Object.hasOwn(value, k))
    && Object.keys(value).every((k) => required.includes(k) || optional.includes(k));
}
function issuer(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 200) return false;
  try { const u = new URL(value); return u.protocol === "https:" && u.origin === value; } catch { return false; }
}
/** Fixed field order makes replay comparisons independent of the caller's property order. */
function facts(value: object, names: string[]): string {
  return JSON.stringify(Object.fromEntries(names.map((k) => [k, (value as Record<string, unknown>)[k]])));
}

/** All writes run in the owning CreditAccount's SQLite transaction. No method opens the journal,
 *  fetches payment proof, charges a card, or schedules a purchase alarm. */
export class PurchaseLedger {
  constructor(private sql: SqlStorage, private journal: Journal) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS purchase_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS purchase_orders (
        order_id TEXT PRIMARY KEY, facts TEXT NOT NULL, merchant TEXT NOT NULL, mode TEXT NOT NULL,
        session TEXT, intent TEXT, credited INTEGER NOT NULL DEFAULT 0 CHECK(credited >= 0),
        reversed INTEGER NOT NULL DEFAULT 0 CHECK(reversed >= 0 AND reversed <= credited),
        grant_receipt TEXT, full_refund TEXT, refund_receipt TEXT, refund_blocked INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS purchase_sessions ON purchase_orders (merchant, mode, session) WHERE session IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS purchase_intents ON purchase_orders (merchant, mode, intent) WHERE intent IS NOT NULL;
      CREATE TABLE IF NOT EXISTS purchase_holds (hold_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, reason TEXT NOT NULL, active INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS purchase_active_holds ON purchase_holds (active, order_id, hold_id);
      CREATE TABLE IF NOT EXISTS purchase_resolutions (resolution TEXT PRIMARY KEY, order_id TEXT NOT NULL, facts TEXT NOT NULL, receipt TEXT NOT NULL, created INTEGER NOT NULL);
    `);
  }

  closed(): boolean { return !!this.sql.exec("SELECT 1 FROM purchase_state WHERE key = 'closed'").toArray().length; }
  close(): void { this.sql.exec("INSERT OR IGNORE INTO purchase_state VALUES ('closed', 1)"); }
  problem(): "account_closed" | "billing_hold" | null {
    return this.closed() ? "account_closed" : this.held() ? "billing_hold" : null;
  }
  held(order?: string): boolean {
    return this.sql.exec(`SELECT 1 FROM purchase_holds WHERE active = 1${order ? " AND order_id = ?" : ""} LIMIT 1`, ...(order ? [order] : [])).toArray().length > 0;
  }
  private row(order: string): Row | undefined { return this.sql.exec<Row>("SELECT * FROM purchase_orders WHERE order_id = ?", order).toArray()[0]; }
  private writable(): PurchaseFailure | null { return this.closed() ? fail("account_closed") : !this.journal.latest() ? fail("account_unopened") : null; }
  private balance(): number { return this.journal.latest()!.balance_units; }
  private operation(row: Row, kind: string, id = row.session!): string { return `${kind}:${row.merchant}:test:${id}`; }
  private receipt<T>(text: string): T { return { ...JSON.parse(text), duplicate: true }; }

  create(input: PurchaseOrder, enabled: boolean) {
    const unavailable = this.writable();
    if (unavailable) return unavailable;
    if (!enabled) return fail("purchases_unavailable");
    if (!fields(input, ORDER_FIELDS) || !matches(input.order, ULID) || !matches(input.buyer, /^user_[A-Za-z0-9_]{1,100}$/)
      || !issuer(input.issuer) || !matches(input.merchant, /^acct_[A-Za-z0-9]{1,80}$/) || input.mode !== "test"
      || !matches(input.catalog, TAG) || !matches(input.pack, TAG) || !matches(input.price, /^price_[A-Za-z0-9]{1,160}$/)
      || !["inclusive", "exclusive", "unspecified"].includes(input.tax_behavior) || input.currency !== "usd"
      || !integer(input.amount_minor, 1) || !integer(input.credit_units, 1)) return fail("invalid_purchase");
    const encoded = facts(input, ORDER_FIELDS), prior = this.row(input.order);
    if (prior) return prior.facts === encoded ? { ok: true as const, duplicate: true } : fail("operation_conflict");
    this.sql.exec("INSERT INTO purchase_orders (order_id, facts, merchant, mode, created) VALUES (?, ?, ?, ?, ?)", input.order, encoded, input.merchant, input.mode, Date.now());
    return { ok: true as const, duplicate: false };
  }

  read(order: string) {
    if (!matches(order, ULID)) return null;
    const row = this.row(order);
    if (!row) return null;
    const holds = this.sql.exec<HoldRow>("SELECT hold_id, order_id, reason, active FROM purchase_holds WHERE order_id = ? AND active = 1 ORDER BY hold_id LIMIT 100", order).toArray();
    return { ...JSON.parse(row.facts) as PurchaseOrder, session: row.session, payment_intent: row.intent,
      credited_units: row.credited, reversed_units: row.reversed, revision: row.revision, created_at: row.created, closed: this.closed(),
      state: holds.length ? "review" : row.full_refund ? "refunded" : row.grant_receipt ? "credited" : row.session ? "checkout" : "creating",
      holds: holds.map((h) => ({ hold: h.hold_id, reason: h.reason })) };
  }

  private references(row: Row, session: string, intent?: string): PurchaseFailure | null {
    if (row.session && row.session !== session || intent && row.intent && row.intent !== intent) return fail("operation_conflict");
    const used = this.sql.exec("SELECT 1 FROM purchase_orders WHERE merchant = ? AND mode = 'test' AND order_id != ? AND (session = ? OR intent = ?) LIMIT 1", row.merchant, row.order_id, session, intent ?? null).toArray();
    return used.length ? fail("operation_conflict") : null;
  }
  private bind(row: Row, session: string, intent?: string): void {
    if (row.session === session && (!intent || row.intent === intent)) return;
    this.sql.exec("UPDATE purchase_orders SET session = ?, intent = coalesce(intent, ?), revision = revision + 1 WHERE order_id = ?", session, intent ?? null, row.order_id);
    row.session = session; row.intent ??= intent ?? null; row.revision++;
  }
  session(input: PurchaseSession) {
    const unavailable = this.writable();
    if (unavailable) return unavailable;
    if (!fields(input, ["order", "session"], ["payment_intent"]) || !matches(input.order, ULID) || !matches(input.session, SESSION)
      || input.payment_intent !== undefined && !matches(input.payment_intent, INTENT)) return fail("invalid_purchase");
    const row = this.row(input.order);
    if (!row) return fail("unknown_order");
    const conflict = this.references(row, input.session, input.payment_intent);
    if (conflict) return conflict;
    this.bind(row, input.session, input.payment_intent);
    return { ok: true as const };
  }

  apply(input: Purchase, refundable: number): GrantReceipt | PurchaseFailure {
    const unavailable = this.writable();
    if (unavailable) return unavailable;
    if (!fields(input, PURCHASE_FIELDS) || !matches(input.order, ULID) || !matches(input.session, SESSION) || !matches(input.payment_intent, INTENT)
      || input.mode !== "test" || !integer(input.credit_units, 1) || !integer(input.amount_minor, 1)) return fail("invalid_purchase");
    const row = this.row(input.order);
    if (!row) return fail("unknown_order");
    const order = JSON.parse(row.facts) as PurchaseOrder;
    if (["mode", "catalog", "pack", "amount_minor", "currency", "credit_units"].some((k) => input[k as keyof Purchase] !== order[k as keyof PurchaseOrder])) return fail("operation_conflict");
    const conflict = this.references(row, input.session, input.payment_intent);
    if (conflict) return conflict;
    if (row.grant_receipt) return this.receipt<GrantReceipt>(row.grant_receipt);
    if (row.full_refund) return fail("order_refunded");
    if (this.held(input.order)) return fail("billing_hold");
    if (this.sql.exec("SELECT 1 FROM purchase_orders WHERE full_refund IS NOT NULL AND refund_receipt IS NULL AND refund_blocked = 0 LIMIT 1").toArray().length)
      return fail("billing_recovery_pending");
    const balance = this.balance();
    if (!integer(refundable) || !integer(balance) || refundable > Number.MAX_SAFE_INTEGER - balance
      || input.credit_units > Number.MAX_SAFE_INTEGER - balance - refundable) return fail("unsafe_balance");
    const operation = this.operation(row, "purchase", input.payment_intent);
    if (this.sql.exec("SELECT 1 FROM entries WHERE operation = ?", operation).toArray().length) return fail("operation_conflict");
    this.bind(row, input.session, input.payment_intent);
    this.journal.append(operation, input.credit_units, balance + input.credit_units, "purchase");
    const receipt: GrantReceipt = { ok: true, operation, credited_units: input.credit_units, duplicate: false };
    this.sql.exec("UPDATE purchase_orders SET credited = ?, grant_receipt = ?, revision = revision + 1 WHERE order_id = ?", input.credit_units, JSON.stringify(receipt), row.order_id);
    return receipt;
  }

  hold(input: PurchaseHold): HoldReceipt | PurchaseFailure {
    const unavailable = this.writable();
    if (unavailable) return unavailable;
    if (!fields(input, ["order", "hold", "reason"]) || !matches(input.order, ULID) || !matches(input.hold, ULID)
      || !["partial_refund", "dispute", "spent_refund"].includes(input.reason)) return fail("invalid_purchase");
    if (!this.row(input.order)) return fail("unknown_order");
    return this.keepHold(input.order, input.hold, input.reason);
  }
  private keepHold(order: string, hold: string, reason: string): HoldReceipt | PurchaseFailure {
    const prior = this.sql.exec<HoldRow>("SELECT * FROM purchase_holds WHERE hold_id = ?", hold).toArray()[0];
    if (prior) return prior.order_id === order && prior.reason === reason
      ? { ok: true, hold, active: !!prior.active, duplicate: true } : fail("operation_conflict");
    this.sql.exec("INSERT INTO purchase_holds VALUES (?, ?, ?, 1, ?)", hold, order, reason, Date.now());
    this.sql.exec("UPDATE purchase_orders SET revision = revision + 1 WHERE order_id = ?", order);
    return { ok: true, hold, active: true, duplicate: false };
  }

  beginRefund(input: PurchaseRefund): RefundReceipt | PurchaseFailure | { ok: true; pending: true } {
    const unavailable = this.writable();
    if (unavailable) return unavailable;
    const names = ["order", "session", "payment_intent", "refund", "mode"];
    if (!fields(input, names) || !matches(input.order, ULID) || !matches(input.session, SESSION)
      || !matches(input.payment_intent, INTENT) || !matches(input.refund, REFUND) || input.mode !== "test") return fail("invalid_purchase");
    const row = this.row(input.order);
    if (!row) return fail("unknown_order");
    const conflict = this.references(row, input.session, input.payment_intent);
    if (conflict) return conflict;
    const encoded = facts(input, names);
    if (row.full_refund && row.full_refund !== encoded) return fail("operation_conflict");
    if (row.refund_receipt) return this.receipt<RefundReceipt>(row.refund_receipt);
    const kept = this.keepHold(row.order_id, `full-refund:${row.order_id}`, "spent_refund");
    if (!kept.ok) return kept;
    this.bind(row, input.session, input.payment_intent);
    if (!row.full_refund) this.sql.exec("UPDATE purchase_orders SET full_refund = ?, revision = revision + 1 WHERE order_id = ?", encoded, row.order_id);
    return { ok: true, pending: true };
  }

  finishRefund(input: PurchaseRefund): RefundReceipt | PurchaseFailure {
    const unavailable = this.writable();
    if (unavailable) return unavailable;
    const row = this.row(input.order);
    if (!row?.full_refund || row.full_refund !== facts(input, ["order", "session", "payment_intent", "refund", "mode"])) return fail("operation_conflict");
    if (row.refund_receipt) return this.receipt<RefundReceipt>(row.refund_receipt);
    const units = row.credited - row.reversed, balance = this.balance();
    // A retry must not quietly pay an earlier shortfall from credits bought later.
    if (row.refund_blocked) return fail("billing_hold");
    if (units > balance) {
      this.sql.exec("UPDATE purchase_orders SET refund_blocked = 1, revision = revision + 1 WHERE order_id = ?", row.order_id);
      return fail("billing_hold");
    }
    const operation = this.operation(row, "purchase-refund");
    this.journal.append(operation, -units, balance - units, "purchase_refund");
    const receipt: RefundReceipt = { ok: true, operation, reversed_units: units, duplicate: false };
    this.sql.exec("UPDATE purchase_orders SET reversed = credited, refund_receipt = ?, revision = revision + 1 WHERE order_id = ?", JSON.stringify(receipt), row.order_id);
    this.sql.exec("UPDATE purchase_holds SET active = 0 WHERE hold_id = ?", `full-refund:${row.order_id}`);
    return receipt;
  }

  preview(hold: string, delta: number, refundable: number): { ok: true; plan: ResolutionPreview } | PurchaseFailure {
    const unavailable = this.writable();
    if (unavailable) return unavailable;
    if (typeof hold !== "string" || hold.length > 128 || !Number.isSafeInteger(delta)) return fail("invalid_purchase");
    const held = this.sql.exec<HoldRow>("SELECT * FROM purchase_holds WHERE hold_id = ? AND active = 1", hold).toArray()[0];
    if (!held) return fail("operation_conflict");
    const row = this.row(held.order_id)!, balance = this.balance();
    if (delta < -balance || delta < -(row.credited - row.reversed) || delta > row.reversed) return fail("invalid_purchase");
    if (!integer(refundable) || refundable > Number.MAX_SAFE_INTEGER - balance || delta > Number.MAX_SAFE_INTEGER - balance - refundable) return fail("unsafe_balance");
    return { ok: true, plan: { hold, delta_units: delta, expected_balance_units: balance, expected_revision: row.revision,
      acknowledged_unreversed_units: row.full_refund ? row.credited - row.reversed + delta : 0 } };
  }

  resolve(input: PurchaseResolution, refundable: number): ResolutionReceipt | PurchaseFailure {
    const unavailable = this.writable();
    if (unavailable) return unavailable;
    const names = [...RESOLUTION_FIELDS, "resolution", "operator"];
    if (!fields(input, names) || !matches(input.resolution, ULID) || !matches(input.operator, TAG)) return fail("invalid_purchase");
    const encoded = facts(input, names);
    const prior = this.sql.exec<{ facts: string; receipt: string }>("SELECT facts, receipt FROM purchase_resolutions WHERE resolution = ?", input.resolution).toArray()[0];
    if (prior) return prior.facts === encoded ? this.receipt<ResolutionReceipt>(prior.receipt) : fail("operation_conflict");
    const preview = this.preview(input.hold, input.delta_units, refundable);
    if (!preview.ok) return preview;
    if (facts(preview.plan, RESOLUTION_FIELDS) !== facts(input, RESOLUTION_FIELDS)) return fail("stale_resolution");
    const held = this.sql.exec<HoldRow>("SELECT * FROM purchase_holds WHERE hold_id = ?", input.hold).one();
    const row = this.row(held.order_id)!;
    const operation = this.operation(row, "purchase-resolve", input.resolution);
    this.journal.append(operation, input.delta_units, input.expected_balance_units + input.delta_units, "purchase_resolution");
    const receipt: ResolutionReceipt = { ok: true, operation, adjusted_units: input.delta_units, balance_units: input.expected_balance_units + input.delta_units, duplicate: false };
    this.sql.exec("INSERT INTO purchase_resolutions VALUES (?, ?, ?, ?, ?)", input.resolution, row.order_id, encoded, JSON.stringify(receipt), Date.now());
    this.sql.exec("UPDATE purchase_holds SET active = 0 WHERE hold_id = ?", input.hold);
    this.sql.exec("UPDATE purchase_orders SET reversed = reversed - ?, revision = revision + 1 WHERE order_id = ?", input.delta_units, row.order_id);
    if (input.hold === `full-refund:${row.order_id}`) {
      const refund: RefundReceipt = { ok: true, operation, reversed_units: Math.max(0, -input.delta_units), duplicate: false };
      this.sql.exec("UPDATE purchase_orders SET refund_receipt = ? WHERE order_id = ?", JSON.stringify(refund), row.order_id);
    }
    return receipt;
  }

  resolution(id: string) {
    if (!matches(id, ULID)) return null;
    const row = this.sql.exec<{ order_id: string; facts: string; receipt: string }>("SELECT order_id, facts, receipt FROM purchase_resolutions WHERE resolution = ?", id).toArray()[0];
    return row ? { order: row.order_id, facts: JSON.parse(row.facts) as PurchaseResolution, receipt: JSON.parse(row.receipt) as ResolutionReceipt } : null;
  }
}
