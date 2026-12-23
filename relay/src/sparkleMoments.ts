import catalog from "../../src/memory/momentCatalog.json";

/** What Yoke sets on a Sparkle custom moment. Its color stays the organization's own. */
const DEFINITIONS = catalog.moments.filter((m) => m.enabled).map((m) => ({
  name: m.name, label: m.label, when: m.fires_when, not_when: m.not_when,
  examples: { fire: m.examples, skip: m.negatives },
  // Sparkle's "act" waits for the exchange to settle; its "answer" doesn't (docs/moment-catalog.md).
  timing: m.timing === "act" ? "answer" : "act",
  min_confidence: m.confidence,
}));
type Definition = (typeof DEFINITIONS)[number];
type Moment = Definition & { id: string; status: string; version: number; live_version: number | null };

/** Names this catalog: it changes when any starter does. */
export async function catalogId(): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(DEFINITIONS)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const same = (m: Moment, d: Definition) => m.label === d.label && m.when === d.when && m.not_when === d.not_when
  && m.timing === d.timing && m.min_confidence === d.min_confidence
  && JSON.stringify([m.examples?.fire, m.examples?.skip]) === JSON.stringify([d.examples.fire, d.examples.skip]);
const running = (m: Moment) => m.status === "live" && m.live_version === m.version;

/** The starters an organization with `found` still needs. One it disabled stays disabled. */
const needed = (found: Moment[]) => DEFINITIONS.flatMap((definition) => {
  const moment = found.find((m) => m.name === definition.name);
  if (moment && (moment.status === "disabled" || (same(moment, definition) && running(moment)))) return [];
  return [{ definition, moment }];
});

export type Setup = { set_up: string[]; missing: string[]; stopped?: string };

/** Creates the starters an organization lacks and updates the ones that changed, each made live.
 * Never deletes one, and never touches one Yoke doesn't define. It stops at the first refusal:
 * what is left is `missing`, and running it again goes on from there. `dryRun` only reads. */
export async function setUpMoments(base: string, key: string, deadline: number, dryRun: boolean): Promise<Setup> {
  const send = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("out of time");
    const response = await fetch(`${base}/moments${path}`, {
      method, redirect: "manual", signal: AbortSignal.timeout(Math.min(left, 4_000)),
      headers: { "X-API-Key": key, "content-type": "application/json", ...(method === "GET" ? {} : { "Idempotency-Key": crypto.randomUUID() }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(() => { throw new Error("no answer"); });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    return response.json<T>().catch(() => { throw new Error("unreadable answer"); });
  };
  const list = async () => {
    const found: Moment[] = [];
    for (let page = 0, cursor = ""; page < 20; page++) {
      const { items, page_info } = await send<{ items: Moment[]; page_info: { has_next_page: boolean; end_cursor: string } }>(
        "GET", `?limit=100${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      found.push(...items);
      if (!page_info.has_next_page) return found;
      cursor = page_info.end_cursor;
    }
    throw new Error("the list didn't end");
  };
  const todo = needed(await list());
  const names = todo.map((t) => t.definition.name);
  if (dryRun) return { set_up: [], missing: names };
  let done = 0;
  try {
    for (const { definition, moment } of todo) {
      const { name: _, ...fields } = definition;
      const saved = !moment ? await send<Moment>("POST", "", definition)
        : same(moment, definition) ? moment : await send<Moment>("PUT", `/${encodeURIComponent(moment.id)}`, fields);
      // A new moment starts as a draft, and new wording as a draft version.
      if (!running(saved)) await send("POST", `/${encodeURIComponent(saved.id)}/versions/${saved.version}/promote`);
      done++;
    }
  } catch (e) {
    return { set_up: names.slice(0, done), missing: names.slice(done), stopped: (e as Error).message };
  }
  return { set_up: names, missing: [] };
}
