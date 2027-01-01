/** What a private hosted app keeps for one person. The app reads and writes it at `/__yoke/data` on its own
 *  address; the hosting dispatcher answers that path, and the preview's DeployMeter holds the data. */
export const MAX_APP_VALUE_BYTES = 64 * 1024;
export const MAX_APP_KEYS = 200;
export const MAX_APP_BYTES = 1024 * 1024;
/** How long a taken-down app's data waits for the app to be deployed again. */
export const APP_DATA_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Never `.` or `..`, which an address drops: that would turn deleting one key into deleting them all. */
export const APP_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERSION = /^[0-9a-f]{16}$/;

/** `match` is the version a change expects to find, or `none` for no value yet. */
export type AppDataAsk =
  | { op: "list" }
  | { op: "clear" }
  | { op: "get"; key: string }
  | { op: "put"; key: string; text: string; match?: string }
  | { op: "delete"; key: string; match?: string };
export type AppDataEntry = { key: string; bytes: number; version: string; updated: number };
export type AppDataAnswer =
  | { ok: true; entries?: AppDataEntry[]; text?: string; version?: string }
  | { ok: false; error: "sign_in_required" | "private_only" | "paused" | "not_found" | "no_value" | "changed" | "full"; version?: string };

type Index = Record<string, Omit<AppDataEntry, "key">>;
const indexKey = (user: string) => `app_index:${user}`;
const valueKey = (user: string, key: string) => `app_value:${user}:${key}`;

export const matchable = (match: string) => match === "none" || VERSION.test(match);
const own = (index: Index, key: string) => Object.hasOwn(index, key) ? index[key] : undefined;

/** Answers one person's request. `begin` runs before the first value is kept for them, and false refuses it.
 *  The caller holds the object's gate, so a version checked here is still current when the value is stored. */
export async function answerAppData(storage: DurableObjectStorage, user: string, ask: AppDataAsk, begin: () => Promise<boolean>, now = Date.now()): Promise<AppDataAnswer> {
  if (ask.op === "clear") { await eraseAppData(storage, user); return { ok: true }; }
  const kept = await storage.get<Index>(indexKey(user));
  const index = kept ?? {};
  if (ask.op === "list") return { ok: true, entries: Object.entries(index).map(([key, entry]) => ({ key, ...entry })) };
  const current = own(index, ask.key);
  if (ask.op === "get") {
    if (!current) return { ok: false, error: "no_value" };
    return { ok: true, text: await storage.get<string>(valueKey(user, ask.key)), version: current.version };
  }
  if (ask.match !== undefined && ask.match !== (current?.version ?? "none")) return { ok: false, error: "changed", version: current?.version };
  if (ask.op === "delete") {
    if (!current) return { ok: false, error: "no_value" };
    const { [ask.key]: _, ...rest } = index;
    await storage.transaction(async (tx) => {
      await tx.delete(valueKey(user, ask.key));
      await tx.put(indexKey(user), rest);
    });
    return { ok: true };
  }
  const bytes = new TextEncoder().encode(ask.text).length;
  const others = Object.entries(index).filter(([key]) => key !== ask.key);
  if (others.length >= MAX_APP_KEYS || others.reduce((sum, [, entry]) => sum + entry.bytes, bytes) > MAX_APP_BYTES) return { ok: false, error: "full" };
  if (!kept && !await begin()) return { ok: false, error: "sign_in_required" };
  const version = crypto.randomUUID().replaceAll("-", "").slice(-16);
  await storage.put({
    [valueKey(user, ask.key)]: ask.text,
    [indexKey(user)]: Object.fromEntries([...others, [ask.key, { bytes, version, updated: now }]]),
  });
  return { ok: true, version };
}

/** Deletes what the app keeps for `user`, or for everyone. The index goes last, so a person whose values
 *  are half deleted still counts as having some. */
export async function eraseAppData(storage: DurableObjectStorage, user?: string): Promise<void> {
  const erase = async (prefix: string) => {
    for (;;) {
      const keys = [...(await storage.list({ prefix, limit: 100 })).keys()];
      if (!keys.length) return;
      await storage.delete(keys);
    }
  };
  await erase(user ? valueKey(user, "") : "app_value:");
  // One person's index by its whole key: as a prefix it would also match a longer account id.
  if (user) await storage.delete(indexKey(user)); else await erase("app_index:");
}

export const hasAppData = async (storage: DurableObjectStorage) => (await storage.list({ prefix: "app_index:", limit: 1 })).size > 0;
