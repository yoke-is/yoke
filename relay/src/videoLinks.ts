import type { Directory } from "./mail";

/** A video travels and is stored in chunks: 1 MiB of it each, sealed on the host's Mac with the
 *  link's key, which adds a nonce and a tag. The last one holds what is left. */
export const VIDEO_CHUNK = 1024 * 1024;
export const SEAL_BYTES = 28;
/** The largest video a link may hold, and what one person's links may hold in all. */
export const VIDEO_MAX = 250 * 1024 * 1024;
export const VIDEO_QUOTA = 5 * 1024 * 1024 * 1024;
export const VIDEOS_MAX = 500;
/** What one person's links may ask of the bucket in a UTC day, over all their rooms. `write`: a link
 *  made or a chunk sent. `member`: a chunk read by the host or an admitted member. `anyone`: one read
 *  by someone else, counted apart so whoever holds a public link can't use up the members' share.
 *  Deletes are never refused: each link is deleted once, so the writes that made them bound those too. */
export const VIDEO_OPS = { write: 10_000, member: 25_000, anyone: 25_000 };
export type VideoOp = keyof typeof VIDEO_OPS;
/** A link ends this long after it was last opened; an upload, this long after its last chunk. */
export const VIDEO_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
export const UPLOAD_KEEP_MS = 24 * 60 * 60 * 1000;
/** How soon a delete the bucket refused is tried again. */
export const SWEEP_RETRY_MS = 60 * 1000;
/** An open is written down at most this often. */
const OPENED_EVERY_MS = 24 * 60 * 60 * 1000;

/** `claiming`: waiting for room in the person's quota. `uploading`: taking chunks. `live`: every
 *  chunk is here and it can be read. `going`: no longer readable, its chunks being deleted.
 *  `gone`: nothing is left but its id, which can't be used again. `have` marks each chunk held
 *  ("1") or missing ("0"). `touched`: the last open or chunk, or when to try a delete again. */
type State = "claiming" | "uploading" | "live" | "going" | "gone";
export type Video = { state: State; visibility: "anyone" | "members" | null; sealed: string | null; bytes: number; have: string };

export const VIDEO_LINKS_TABLE =
  `CREATE TABLE IF NOT EXISTS video_links (id TEXT PRIMARY KEY, state TEXT NOT NULL, touched INTEGER NOT NULL, visibility TEXT, sealed TEXT, bytes INTEGER NOT NULL DEFAULT 0, have TEXT NOT NULL DEFAULT '');
   CREATE INDEX IF NOT EXISTS video_links_by_state ON video_links (state, touched)`;

export const chunkCount = (bytes: number) => Math.ceil(bytes / VIDEO_CHUNK);
/** The size chunk `n` of a `bytes` long video has once sealed. */
export const chunkSize = (bytes: number, n: number) => Math.min(VIDEO_CHUNK, bytes - n * VIDEO_CHUNK) + SEAL_BYTES;

/** A room's video links: which there are in its own storage, their sealed chunks in the bucket.
 *  Who may ask is the room's to check. */
export class VideoLinks {
  /** Chunks on their way to the bucket, by link: a delete waits for them, so none lands after it. */
  private landing = new Map<string, Set<Promise<unknown>>>();

  /** `open`: whether the room still keeps links. False once it was deleted, and its tables with it.
   *  `room`: its object's id, which names its chunks in the bucket every room shares. */
  constructor(
    private sql: SqlStorage,
    private bucket: R2Bucket | undefined,
    private directory: () => DurableObjectStub<Directory>,
    private open: () => boolean,
    private room: string,
  ) {}

  private key(id: string, n: number) {
    return `videos/${this.room}/${id}/${n}`;
  }

  get(id: string): Video | undefined {
    if (!this.open()) return undefined;
    // One that ran out reads as ended before `sweep` gets to it: the alarm can be late.
    return this.sql.exec<Video>(
      "SELECT iif(state = 'live' AND touched <= ?, 'going', state) AS state, visibility, sealed, bytes, have FROM video_links WHERE id = ?",
      Date.now() - VIDEO_KEEP_MS, id,
    ).toArray()[0];
  }

  /** Makes link `id`, ready for its chunks, unless the id was ever used or the person's quota is full.
   *  `still`, here and in `put`: whether whoever asked may still change these links, asked after each wait. */
  async create(id: string, visibility: "anyone" | "members", sealed: string, bytes: number, still: () => boolean): Promise<"created" | "used" | "full" | "day" | "ended"> {
    const made = this.sql.exec(
      "INSERT OR IGNORE INTO video_links (id, state, touched, visibility, sealed, bytes, have) VALUES (?, 'claiming', ?, ?, ?, ?, ?)",
      id, Date.now(), visibility, sealed, bytes, "0".repeat(chunkCount(bytes)),
    ).rowsWritten;
    if (!made) return "used";
    // Written down before the quota is asked, so a claim whose answer is lost is given back when this runs out.
    const directory = this.directory();
    const claimed = await directory.claimVideo(this.room, id, bytes);
    if (this.get(id)?.state !== "claiming") {
      // Revoked meanwhile, perhaps before the claim landed.
      if (claimed === "claimed") await directory.releaseVideo(this.room, id);
      return "ended";
    }
    if (claimed !== "claimed") {
      this.sql.exec("DELETE FROM video_links WHERE id = ?", id);
      return claimed;
    }
    if (!still()) {
      // Given back first: if that fails, the row still says what was claimed.
      await directory.releaseVideo(this.room, id);
      if (this.open()) this.sql.exec("DELETE FROM video_links WHERE id = ? AND state = 'claiming'", id);
      return "ended";
    }
    this.sql.exec("UPDATE video_links SET state = 'uploading', touched = ? WHERE id = ?", Date.now(), id);
    return "created";
  }

  /** Counts one more of `op` against the day of the person whose links these are. False when they
   *  have no more today: the bucket isn't to be asked. */
  count(op: VideoOp): Promise<boolean> {
    return this.directory().countVideoOp(op);
  }

  /** Keeps chunk `n`; the last one missing makes the link live. False when the link isn't taking any. */
  async put(id: string, n: number, sealed: Uint8Array, still: () => boolean): Promise<boolean> {
    const landing = this.bucket!.put(this.key(id, n), sealed);
    const others = this.landing.get(id) ?? new Set();
    this.landing.set(id, others.add(landing));
    try {
      await landing;
    } finally {
      others.delete(landing);
      if (!others.size) this.landing.delete(id);
    }
    // Not written down, it still goes with the link: `sweep` deletes every chunk the link could have.
    if (!still()) return false;
    const { state } = this.get(id) ?? {};
    // Live already when the same chunk, sent twice, was the last one: it is here all the same.
    if (state !== "uploading") return state === "live";
    this.sql.exec(
      `UPDATE video_links SET have = substr(have, 1, ?2) || '1' || substr(have, ?2 + 2), touched = ?3 WHERE id = ?1`, id, n, Date.now(),
    );
    this.sql.exec("UPDATE video_links SET state = 'live' WHERE id = ? AND instr(have, '0') = 0", id);
    return true;
  }

  read(id: string, n: number): Promise<R2ObjectBody | null> {
    return this.bucket!.get(this.key(id, n));
  }

  /** Someone opened the link: its 90 days start again. */
  opened(id: string): void {
    const now = Date.now();
    this.sql.exec("UPDATE video_links SET touched = ? WHERE id = ? AND state = 'live' AND touched < ?", now, id, now - OPENED_EVERY_MS);
  }

  setVisibility(id: string, visibility: "anyone" | "members"): void {
    this.sql.exec("UPDATE video_links SET visibility = ? WHERE id = ?", visibility, id);
  }

  /** Ends link `id` at once, or every link: nothing reads it from here. `sweep` deletes its chunks. */
  end(id: string | null): void {
    const now = Date.now();
    // An id never seen is kept as ended too, so a create still on its way can't bring it back.
    if (id) this.sql.exec("INSERT OR IGNORE INTO video_links (id, state, touched) VALUES (?, 'gone', ?)", id, now);
    this.sql.exec(
      "UPDATE video_links SET state = 'going', touched = ?1, visibility = NULL, sealed = NULL, have = '' WHERE state IN ('claiming', 'uploading', 'live') AND (?2 IS NULL OR id = ?2)",
      now, id,
    );
  }

  /** Ends the links that ran out, then deletes the chunks of every ended one that is due and gives
   *  its place in the quota back. False when some are still to delete; the room's alarm tries again. */
  async sweep(all = false): Promise<boolean> {
    const now = Date.now();
    this.sql.exec(
      `UPDATE video_links SET state = 'going', touched = ?1, visibility = NULL, sealed = NULL, have = ''
       WHERE (state = 'live' AND touched <= ?2) OR (state IN ('claiming', 'uploading') AND touched <= ?3)`,
      now, now - VIDEO_KEEP_MS, now - UPLOAD_KEEP_MS,
    );
    const going = this.sql.exec<{ id: string; bytes: number }>(
      "SELECT id, bytes FROM video_links WHERE state = 'going' AND (?1 OR touched <= ?2) ORDER BY touched", all ? 1 : 0, now,
    ).toArray();
    const directory = going.length ? this.directory() : null;
    let done = true;
    for (const { id, bytes } of going) {
      try {
        if (!this.bucket) throw new Error("no video bucket is bound");
        await Promise.allSettled(this.landing.get(id) ?? []);
        // Every chunk it could have, held or not: one may have landed without being written down.
        await this.bucket.delete(Array.from({ length: chunkCount(bytes) }, (_, n) => this.key(id, n)));
        await directory!.releaseVideo(this.room, id);
        // The room was deleted while the bucket answered, by a call that swept these too.
        if (!this.open()) return done;
        this.sql.exec("UPDATE video_links SET state = 'gone', bytes = 0 WHERE id = ?", id);
      } catch (e) {
        console.error("video delete failed:", e);
        if (!this.open()) return false;
        this.sql.exec("UPDATE video_links SET touched = ? WHERE id = ? AND state = 'going'", Date.now() + SWEEP_RETRY_MS, id);
        done = false;
      }
    }
    return done;
  }

  /** When `sweep` next has something to do, or Infinity. */
  due(): number {
    const row = this.sql.exec<Record<"going" | "claiming" | "uploading" | "live", number | null>>(
      `SELECT (SELECT min(touched) FROM video_links WHERE state = 'going') going,
        (SELECT min(touched) FROM video_links WHERE state = 'claiming') claiming,
        (SELECT min(touched) FROM video_links WHERE state = 'uploading') uploading,
        (SELECT min(touched) FROM video_links WHERE state = 'live') live`,
    ).one();
    return Math.min(
      row.going ?? Infinity,
      (row.claiming ?? Infinity) + UPLOAD_KEEP_MS,
      (row.uploading ?? Infinity) + UPLOAD_KEEP_MS,
      (row.live ?? Infinity) + VIDEO_KEEP_MS,
    );
  }
}
