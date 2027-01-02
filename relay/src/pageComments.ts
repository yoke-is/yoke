const KEEP_MS = 30 * 24 * 3_600_000;
export const COMMENT_ID = /^[A-Za-z0-9_-]{16,32}$/;

export const PAGE_COMMENTS_TABLES = `
CREATE TABLE IF NOT EXISTS page_comment_ids (id TEXT PRIMARY KEY, share TEXT);
CREATE INDEX IF NOT EXISTS page_comment_ids_by_share ON page_comment_ids (share);
CREATE TABLE IF NOT EXISTS page_comments (
  id TEXT PRIMARY KEY, share TEXT NOT NULL, author TEXT, issuer TEXT, name TEXT,
  circle TEXT, at INTEGER, sealed TEXT, state TEXT NOT NULL, pending_deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS page_comments_by_author ON page_comments (share, author, issuer, at);
CREATE INDEX IF NOT EXISTS page_comments_by_account ON page_comments (author);
CREATE INDEX IF NOT EXISTS page_comments_by_state ON page_comments (state, at);
CREATE INDEX IF NOT EXISTS page_comments_by_page_state ON page_comments (share, state);
CREATE INDEX IF NOT EXISTS page_comments_by_deletion ON page_comments (pending_deleted, id);
CREATE TABLE IF NOT EXISTS page_comment_settings (share TEXT PRIMARY KEY, open INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS page_comment_blocks (share TEXT NOT NULL, author TEXT NOT NULL, PRIMARY KEY (share, author));
CREATE INDEX IF NOT EXISTS page_comment_blocks_by_author ON page_comment_blocks (author);
`;

/** Sealed page comments never enter the room's frames or project log. Callers serialize writes
 *  in a storage transaction after checking the current page and account permissions. */
export class PageComments {
  constructor(private sql: SqlStorage) {}

  isOpen(share: string): boolean {
    return !!this.sql.exec<{ open: number }>("SELECT open FROM page_comment_settings WHERE share = ?", share).toArray()[0]?.open;
  }

  setOpen(share: string, open: boolean): void {
    this.sql.exec("INSERT INTO page_comment_settings (share, open) VALUES (?, ?) ON CONFLICT (share) DO UPDATE SET open = excluded.open", share, Number(open));
  }

  blocked(share: string, author: string): boolean {
    return this.sql.exec("SELECT 1 FROM page_comment_blocks WHERE share = ? AND author = ?", share, author).toArray().length > 0;
  }

  blocks(share: string): string[] {
    return this.sql.exec<{ author: string }>("SELECT author FROM page_comment_blocks WHERE share = ? ORDER BY author", share).toArray().map((r) => r.author);
  }

  block(share: string, author: string, on: boolean): boolean {
    if (!on) this.sql.exec("DELETE FROM page_comment_blocks WHERE share = ? AND author = ?", share, author);
    else {
      if (!this.blocked(share, author) && this.blocks(share).length >= 1000) return false;
      this.sql.exec("INSERT OR IGNORE INTO page_comment_blocks (share, author) VALUES (?, ?)", share, author);
    }
    return true;
  }

  put(share: string, id: string, author: string, issuer: string, name: string, circle: "viewer" | "link", sealed: string, now: number): "new" | "again" | "id_used" | "too_many" {
    if (this.sql.exec("SELECT 1 FROM page_comment_ids WHERE id = ?", id).toArray().length) {
      return this.sql.exec("SELECT 1 FROM page_comments WHERE id = ? AND share = ? AND author = ? AND issuer = ?", id, share, author, issuer).toArray().length ? "again" : "id_used";
    }
    const { n } = this.sql.exec<{ n: number }>("SELECT count(*) n FROM page_comments WHERE share = ? AND state = 'kept'", share).one();
    if (n >= 1000) return "too_many";
    const counts = this.sql.exec<{ hour: number; day: number }>(
      "SELECT count(CASE WHEN at > ? THEN 1 END) hour, count(*) day FROM page_comments WHERE share = ? AND author = ? AND issuer = ? AND at > ?",
      now - 3_600_000, share, author, issuer, now - 24 * 3_600_000,
    ).one();
    if (counts.hour >= 10 || counts.day >= 30) return "too_many";
    this.sql.exec("INSERT INTO page_comment_ids (id, share) VALUES (?, ?)", id, share);
    this.sql.exec("INSERT INTO page_comments (id, share, author, issuer, name, circle, at, sealed, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'kept')", id, share, author, issuer, name, circle, now, sealed);
    return "new";
  }

  own(share: string, author: string, issuer: string): ({ id: string; at: number; state: "kept"; sealed: string } | { id: string; at: number; state: "taken" })[] {
    return this.sql.exec<{ id: string; at: number; state: "kept" | "taken"; sealed: string | null }>(
      "SELECT id, at, state, sealed FROM page_comments WHERE share = ? AND author = ? AND issuer = ? AND state IN ('kept', 'taken') ORDER BY at, id", share, author, issuer,
    ).toArray().map((r) => r.state === "kept" ? { id: r.id, at: r.at, state: r.state, sealed: r.sealed! } : { id: r.id, at: r.at, state: r.state });
  }

  pending() {
    return {
      comments: this.sql.exec<{ share: string; id: string; from: string; name: string; circle: string; at: number; sealed: string }>(
        "SELECT share, id, author AS 'from', name, circle, at, sealed FROM page_comments WHERE state = 'kept' ORDER BY at, id LIMIT 200",
      ).toArray(),
      deleted: this.sql.exec<{ share: string; id: string }>("SELECT share, id FROM page_comments WHERE pending_deleted = 1 ORDER BY id LIMIT 200").toArray(),
    };
  }

  take(ids: string[], deleted: string[]): void {
    // A read is not a lease: an author may erase the copy before the host confirms that read.
    for (const id of ids) this.sql.exec("UPDATE page_comments SET state = 'taken', sealed = NULL, name = NULL, circle = NULL WHERE id = ? AND state IN ('kept', 'expired')", id);
    for (const id of deleted) {
      this.sql.exec("UPDATE page_comments SET pending_deleted = 0 WHERE id = ? AND state = 'deleted'", id);
      this.sql.exec("DELETE FROM page_comments WHERE id = ? AND state = 'deleted' AND author IS NULL", id);
    }
  }

  remove(share: string, id: string, author: string, issuer: string): boolean {
    if (!this.sql.exec("SELECT 1 FROM page_comments WHERE id = ? AND share = ? AND author = ? AND issuer = ?", id, share, author, issuer).toArray().length) return false;
    this.sql.exec("UPDATE page_comments SET state = 'deleted', sealed = NULL, name = NULL, circle = NULL, pending_deleted = 1 WHERE id = ?", id);
    return true;
  }

  forget(author: string, issuer: string): void {
    this.sql.exec("UPDATE page_comments SET state = 'deleted', sealed = NULL, name = NULL, circle = NULL, author = NULL, issuer = NULL, at = NULL, pending_deleted = 1 WHERE author = ? AND issuer = ?", author, issuer);
    this.sql.exec("DELETE FROM page_comment_blocks WHERE author = ?", author);
  }

  holds(author: string): boolean {
    return this.sql.exec("SELECT 1 FROM page_comments WHERE author = ? LIMIT 1", author).toArray().length > 0 ||
      this.sql.exec("SELECT 1 FROM page_comment_blocks WHERE author = ? LIMIT 1", author).toArray().length > 0;
  }

  revoke(share: string): void {
    this.sql.exec("DELETE FROM page_comments WHERE share = ?", share);
    this.sql.exec("DELETE FROM page_comment_settings WHERE share = ?", share);
    this.sql.exec("DELETE FROM page_comment_blocks WHERE share = ?", share);
    // A revoked page cannot be recreated, and its ids cannot be used to replace another comment.
    this.sql.exec("UPDATE page_comment_ids SET share = NULL WHERE share = ?", share);
  }

  clear(): void {
    for (const table of ["page_comments", "page_comment_ids", "page_comment_settings", "page_comment_blocks"]) this.sql.exec(`DELETE FROM ${table}`);
  }

  expire(now: number): void {
    this.sql.exec("UPDATE page_comments SET state = 'expired', sealed = NULL, name = NULL, circle = NULL WHERE state = 'kept' AND at <= ?", now - KEEP_MS);
  }

  due(): number {
    const at = this.sql.exec<{ at: number | null }>("SELECT min(at) at FROM page_comments WHERE state = 'kept'").one().at;
    return at === null ? Infinity : at + KEEP_MS;
  }
}
