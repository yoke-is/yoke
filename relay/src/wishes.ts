/** What people wish a Private hosted app did, for the people who make it. Someone sends one from Yoke's own
 *  page at `/__yoke/wish` on the app's address; the preview's DeployMeter keeps the words until the owner's
 *  app has them, and who sent which until they take it back. */
export const MAX_WISH = 500;
export const MAX_WISHES_A_DAY = 10;
export const MAX_WAITING = 1000;
/** How long a wish's words wait for the owner's app. */
export const WISH_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
export const WISH_ID = /^[0-9a-f]{16,32}$/;

/** The words as they are kept, or null when they aren't a wish. */
export function wishWords(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const words = value.trim();
  return words && [...words].length <= MAX_WISH && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(words) ? words : null;
}

export type OwnWish = { id: string; at: number; state: "kept"; wish: string } | { id: string; at: number; state: "taken" | "expired" };
export type WishAsk = { op: "list" } | { op: "send"; id: string; wish: string } | { op: "take_back"; id: string };
export type WishAnswer =
  | { ok: true; fresh?: boolean; mine?: { open: boolean; blocked: boolean; wishes: OwnWish[] } }
  | { ok: false; error: "sign_in_required" | "private_only" | "paused" | "not_found" | "wishes_off" | "blocked" | "id_used" | "full" | "too_many" };
/** What the owner's app is given. Never an account id, a name or an email. */
export type Waiting = { open: boolean; blocked: string[]; wishes: { id: string; person: string; at: number; wish: string }[]; deleted: string[] };

type Row = { user: string; at: number; wish: string | null };

/** One preview's wishes, in its DeployMeter's own database. Nothing is made there until they are first on. */
export class Wishes {
  constructor(private storage: DurableObjectStorage) {}
  private get sql() { return this.storage.sql; }

  private made(): boolean {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'wishes'").toArray().length > 0;
  }
  private make(): void {
    // `wish` is null once the owner's app has the words, and then `taken` is 1, or nobody came for them in time.
    this.sql.exec("CREATE TABLE IF NOT EXISTS wishes (id TEXT PRIMARY KEY, user TEXT NOT NULL, at INTEGER NOT NULL, wish TEXT, taken INTEGER NOT NULL DEFAULT 0)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS wishes_user ON wishes (user, at)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS wishes_waiting ON wishes (at) WHERE wish IS NOT NULL");
    // Ids taken back, until the owner's app says it dropped them too.
    this.sql.exec("CREATE TABLE IF NOT EXISTS wishes_deleted (id TEXT PRIMARY KEY)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS wishes_blocked (person TEXT PRIMARY KEY)");
    // Counted apart, so that taking wishes back doesn't make room for more the same day.
    this.sql.exec("CREATE TABLE IF NOT EXISTS wishes_sent (person TEXT NOT NULL, at INTEGER NOT NULL)");
  }

  /** Null when it never had them on, or was taken down since. */
  async isOpen(): Promise<boolean | null> {
    return await this.storage.get<boolean>("wishes_open") ?? null;
  }
  async setOpen(open: boolean): Promise<void> {
    if (!open && await this.isOpen() === null) return;
    this.make();
    if (!await this.storage.get("wishes_secret")) await this.storage.put("wishes_secret", crypto.getRandomValues(new Uint8Array(32)));
    await this.storage.put("wishes_open", open);
  }

  /** The code the owner's app knows a person by: the same for all their wishes here, another in every other app. */
  private async code(user: string): Promise<string> {
    const secret = await this.storage.get<Uint8Array>("wishes_secret");
    if (!secret) throw new Error("no secret for wishes");
    const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const made = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(user)));
    return "p_" + Array.from(made.subarray(0, 8), b => b.toString(16).padStart(2, "0")).join("");
  }
  private isBlocked(person: string): boolean {
    return this.sql.exec("SELECT 1 FROM wishes_blocked WHERE person = ?", person).toArray().length > 0;
  }
  private row(id: string): Row | undefined {
    return this.sql.exec<Row>("SELECT user, at, wish FROM wishes WHERE id = ?", id).toArray()[0];
  }

  /** Answers one person's request. `begin` runs before a wish is kept, and false refuses it. The caller holds
   *  the object's gate, and has checked that the app has, or had, wishes on.
   *  Taking back and listing answer whatever keeps new wishes out. */
  async answer(user: string, ask: WishAsk, begin: (until: number) => Promise<boolean>, now = Date.now()): Promise<WishAnswer> {
    const open = await this.isOpen() === true;
    await this.expire(now);
    const person = await this.code(user);
    if (ask.op === "list") {
      const rows = this.sql.exec<{ id: string; at: number; wish: string | null; taken: number }>("SELECT id, at, wish, taken FROM wishes WHERE user = ? ORDER BY at DESC, id", user).toArray();
      return { ok: true, mine: { open, blocked: this.isBlocked(person), wishes: rows.map(({ id, at, wish, taken }) => wish === null ? { id, at, state: taken ? "taken" : "expired" } : { id, at, state: "kept", wish }) } };
    }
    const had = this.row(ask.id);
    if (ask.op === "take_back") {
      if (had?.user !== user) return { ok: false, error: "not_found" };
      this.drop([ask.id]);
      return { ok: true };
    }
    // A page that didn't hear the answer sends the same wish again.
    if (had) return had.user === user ? { ok: true, fresh: false } : { ok: false, error: "id_used" };
    if (!open) return { ok: false, error: "wishes_off" };
    if (this.isBlocked(person)) return { ok: false, error: "blocked" };
    if (this.sql.exec("SELECT 1 FROM wishes_deleted WHERE id = ?", ask.id).toArray().length) return { ok: false, error: "id_used" };
    const count = (query: string, ...values: (string | number)[]) => this.sql.exec<{ n: number }>(query, ...values).one().n;
    if (count("SELECT count(*) AS n FROM wishes_sent WHERE person = ? AND at > ?", person, now - DAY) >= MAX_WISHES_A_DAY) return { ok: false, error: "too_many" };
    if (count("SELECT count(*) AS n FROM wishes WHERE wish IS NOT NULL") >= MAX_WAITING) return { ok: false, error: "full" };
    if (!await begin(now + WISH_KEEP_MS)) return { ok: false, error: "sign_in_required" };
    this.sql.exec("INSERT INTO wishes (id, user, at, wish) VALUES (?, ?, ?, ?)", ask.id, user, now, ask.wish);
    this.sql.exec("INSERT INTO wishes_sent VALUES (?, ?)", person, now);
    return { ok: true, fresh: true };
  }

  /** Forgets who sent these and what they said, and keeps the ids for the owner's app to drop. */
  private drop(ids: string[]): void {
    for (const id of ids) {
      this.sql.exec("DELETE FROM wishes WHERE id = ?", id);
      this.sql.exec("INSERT OR IGNORE INTO wishes_deleted VALUES (?)", id);
    }
  }

  async waiting(now = Date.now()): Promise<Waiting> {
    if (!this.made()) return { open: false, blocked: [], wishes: [], deleted: [] };
    await this.expire(now);
    const rows = this.sql.exec<{ id: string; user: string; at: number; wish: string }>("SELECT id, user, at, wish FROM wishes WHERE wish IS NOT NULL ORDER BY at, id LIMIT ?", MAX_WAITING).toArray();
    return {
      open: await this.isOpen() ?? false,
      blocked: this.sql.exec<{ person: string }>("SELECT person FROM wishes_blocked ORDER BY person").toArray().map(r => r.person),
      wishes: await Promise.all(rows.map(async ({ id, user, at, wish }) => ({ id, person: await this.code(user), at, wish }))),
      deleted: this.sql.exec<{ id: string }>("SELECT id FROM wishes_deleted ORDER BY rowid LIMIT ?", MAX_WAITING).toArray().map(r => r.id),
    };
  }
  /** The owner's app has saved `ids` and dropped `deleted`. One taken back since it read them is in
   *  `wishes_deleted` by now, so it is listed the next time. */
  taken(ids: string[], deleted: string[]): void {
    if (!this.made()) return;
    for (const id of ids) this.sql.exec("UPDATE wishes SET wish = NULL, taken = 1 WHERE id = ?", id);
    for (const id of deleted) this.sql.exec("DELETE FROM wishes_deleted WHERE id = ?", id);
  }
  block(person: string, blocked: boolean): void {
    if (!this.made()) return;
    if (blocked) this.sql.exec("INSERT OR IGNORE INTO wishes_blocked VALUES (?)", person);
    else this.sql.exec("DELETE FROM wishes_blocked WHERE person = ?", person);
  }

  /** Drops words nobody came for in time, and counts a day old. */
  async expire(now = Date.now()): Promise<void> {
    if (await this.isOpen() === null) return;
    this.sql.exec("UPDATE wishes SET wish = NULL WHERE wish IS NOT NULL AND at <= ?", now - WISH_KEEP_MS);
    this.sql.exec("DELETE FROM wishes_sent WHERE at <= ?", now - DAY);
  }
  /** When the oldest words still waiting are to be dropped. */
  async due(): Promise<number | null> {
    if (await this.isOpen() === null) return null;
    const at = this.sql.exec<{ at: number | null }>("SELECT min(at) AS at FROM wishes WHERE wish IS NOT NULL").one().at;
    return at === null ? null : at + WISH_KEEP_MS;
  }

  /** With someone's account: their wishes go here, and from the owner's Mac when its app next asks. */
  async erase(user: string): Promise<void> {
    if (await this.isOpen() === null) return;
    const person = await this.code(user);
    this.drop(this.sql.exec<{ id: string }>("SELECT id FROM wishes WHERE user = ?", user).toArray().map(r => r.id));
    this.sql.exec("DELETE FROM wishes_sent WHERE person = ?", person);
    this.block(person, false);
  }
  /** With the product: everything but the ids already taken back, which the owner's app has still to drop. */
  async clear(): Promise<void> {
    if (await this.isOpen() === null) return;
    for (const table of ["wishes", "wishes_sent", "wishes_blocked"]) this.sql.exec(`DELETE FROM ${table}`);
    await this.storage.delete(["wishes_open", "wishes_secret"]);
  }
}
