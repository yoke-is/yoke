import { DurableObject } from "cloudflare:workers";
import { verifyToken, type ClerkEnv } from "./clerk";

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
  | { ok: false; error: "invalid_charge" | "operation_conflict" | "insufficient_credits"; balance_units?: number };

/** One object per verified Clerk subject, shared across that person's devices and organizations.
 * Only trusted Worker code calls debit over RPC; there is no client-facing write endpoint. */
export class CreditAccount extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS entries (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      operation TEXT NOT NULL UNIQUE,
      delta_units INTEGER NOT NULL,
      balance_units INTEGER NOT NULL CHECK(balance_units >= 0),
      feature TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`);
  }

  private latest(): Entry | undefined {
    return this.ctx.storage.sql.exec<Entry>("SELECT * FROM entries ORDER BY sequence DESC LIMIT 1").toArray()[0];
  }

  private append(operation: string, delta: number, balance: number, feature: string): Entry {
    return this.ctx.storage.sql.exec<Entry>(
      "INSERT INTO entries (operation, delta_units, balance_units, feature, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *",
      operation, delta, balance, feature, new Date().toISOString(),
    ).one();
  }

  private initialize(): Entry {
    return this.latest() ?? this.append("signup", SIGNUP_UNITS, SIGNUP_UNITS, "signup");
  }

  /** First authenticated access provisions the signup grant; retries never grant again. */
  async account(before?: number): Promise<{ balance_units: number; units_per_credit: number; entries: Entry[]; next_before: number | null }> {
    return this.ctx.storage.transactionSync(() => {
      const balance = this.initialize().balance_units;
      const entries = this.ctx.storage.sql.exec<Entry>(
        "SELECT * FROM entries WHERE sequence < ? ORDER BY sequence DESC LIMIT 100",
        before ?? Number.MAX_SAFE_INTEGER,
      ).toArray();
      return { balance_units: balance, units_per_credit: UNITS_PER_CREDIT, entries,
        next_before: entries.length === 100 ? entries[entries.length - 1].sequence : null };
    });
  }

  /** Atomically debit an immutable, server-assigned usage ID. Retry with the same facts returns
   * the original receipt, even after other charges; conflicting reuse is refused. */
  async debit(charge: Charge): Promise<DebitResult> {
    if (!charge || typeof charge.operation !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(charge.operation)
      || charge.operation === "signup" || !Number.isSafeInteger(charge.amount_units) || charge.amount_units <= 0
      || typeof charge.feature !== "string" || !/^[a-z][a-z0-9_]{0,39}$/.test(charge.feature)) {
      return { ok: false, error: "invalid_charge" };
    }
    return this.ctx.storage.transactionSync(() => {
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
  const account = env.CREDITS.get(env.CREDITS.idFromName(token.user));
  return respond(await account.account(before === null ? undefined : Number(before)));
}
