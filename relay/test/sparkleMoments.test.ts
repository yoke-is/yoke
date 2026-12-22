import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SparkleEnv } from "../src/sparkle";
import catalog from "../../src/memory/momentCatalog.json";

const operation = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const BASE = "/public/v1";
// The starters, as docs/moment-catalog.md lists them.
const STARTERS = ["memory", "coding_rule", "gotcha", "lesson_learned", "preference", "human_correction",
  "approval_needed", "risky_action_flagged", "unverified_claim", "blocker", "bug_report", "feature_request"];

type Moment = Record<string, unknown> & { id: string; name: string; status: string; version: number; live_version: number | null };
/** Sparkle's side: one organization's moments, kept by the rules its public API documents. */
let org: string, moments: Moment[], liveLimit: number, pageSize: number, down: boolean;
let calls: { method: string; path: string; key: string | null; idempotency: string | null; body: any }[];
let keys: Map<string, string[]>;
let logged: string[];
let before: (path: string) => Promise<void> | void;

const RUBRIC = ["when", "not_when", "examples", "timing", "min_confidence"];
const refuse = (status: number, code: string) => Response.json({ code, message: "private upstream detail" }, { status });
function add(name: string, more: Partial<Moment> = {}): Moment {
  const m = { id: `mdef_${moments.length + 1}${name.replace(/_/g, "")}`, name, label: name, color: "teal", when: "theirs", not_when: "",
    examples: { fire: [], skip: [] }, timing: "act", min_confidence: 0.5, version: 1, status: "live", live_version: 1, ...more } as Moment;
  moments.push(m);
  return m;
}
const live = () => moments.filter((m) => m.status === "live").length;

function sparkle(method: string, url: URL, body: any, key: string | null): Response {
  const path = url.pathname.slice(BASE.length);
  if (path.startsWith("/partner/members/user_test")) {
    if (method === "PUT") return Response.json({ total_seconds: body.total_seconds, used_seconds: 0, organization_id: org });
    if (method === "DELETE") return new Response(null, { status: 204 });
    const raw = `spk_test_fake_${keys.size}`;
    keys.set(raw, body.scopes);
    return Response.json({ raw_key: raw, api_key: { id: `key_${keys.size}` } });
  }
  if (down) return refuse(503, "unavailable");
  const needs = method === "GET" ? "view" : method === "POST" && path === "/moments" ? "create" : "edit";
  if (!keys.get(key ?? "")?.includes(`custom_moment:${needs}`)) return refuse(403, "auth.scope");
  if (method === "GET") {
    const from = Number(url.searchParams.get("cursor") ?? 0), next = from + pageSize;
    return Response.json({ items: moments.slice(from, next), page_info: { has_next_page: next < moments.length, end_cursor: String(next) } });
  }
  if (path === "/moments") {
    if (moments.some((m) => m.name === body.name)) return refuse(409, "conflict.duplicate");
    return Response.json(add(body.name, { ...body, status: "draft", live_version: null }), { status: 201 });
  }
  const [, id, version] = path.match(/^\/moments\/(mdef_\w+)(?:\/versions\/(\d+)\/promote)?$/) ?? [];
  const m = moments.find((x) => x.id === id);
  if (!m) return refuse(404, "not_found");
  if (version) {
    if (m.status !== "live" && live() >= liveLimit) return refuse(409, "conflict.custom_moment_live_limit");
    Object.assign(m, { status: "live", live_version: Number(version) });
  } else {
    const changed = RUBRIC.some((f) => f in body && JSON.stringify(body[f]) !== JSON.stringify(m[f]));
    Object.assign(m, body);
    if (changed && m.live_version !== null) m.version++;
  }
  return Response.json(m);
}

beforeEach(() => {
  org = "org_member"; moments = []; liveLimit = 25; pageSize = 100; down = false; calls = []; keys = new Map(); logged = []; before = () => {};
  vi.spyOn(console, "log").mockImplementation((...words: unknown[]) => { logged.push(words.join(" ")); });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(new Request(input, init).redirect).toBe("manual");
    const url = new URL(String(input)), method = init?.method ?? "GET", headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path: url.pathname.slice(BASE.length), key: headers.get("x-api-key"), idempotency: headers.get("idempotency-key"), body });
    await before(url.pathname.slice(BASE.length));
    return sparkle(method, url, body, headers.get("x-api-key"));
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const later = () => Date.now() + 15_000;
/** A person whose Memory is open, so their organization exists. */
async function person() {
  const account = env.CREDITS.get(env.CREDITS.newUniqueId());
  await account.open(true);
  expect(await account.authorizeMemory("user_test", operation, 20)).toHaveProperty("raw_key");
  calls = [];
  return account;
}
const writes = () => calls.filter((c) => c.path.startsWith("/moments") && c.method !== "GET");
const named = (name: string) => moments.find((m) => m.name === name)!;
const starter = (name: string) => {
  const m = catalog.moments.find((x) => x.name === name)!;
  return { label: m.label, when: m.fires_when, not_when: m.not_when, examples: { fire: m.examples, skip: m.negatives },
    timing: m.timing === "act" ? "answer" : "act", min_confidence: m.confidence };
};

it("creates the 12 starters, live, in Sparkle's own terms", async () => {
  await (await person()).setUpMoments("user_test", later());
  expect(moments.map((m) => m.name)).toEqual(expect.arrayContaining(STARTERS));
  expect(moments).toHaveLength(12);
  expect(moments.every((m) => m.status === "live" && m.live_version === 1)).toBe(true);
  // Yoke's "act" is Sparkle's "answer", and its "settle" Sparkle's "act".
  expect(named("approval_needed").timing).toBe("answer");
  expect(named("memory")).toMatchObject({ label: "Memory", timing: "act", min_confidence: 0.85 });
  expect(named("memory").examples).toMatchObject({ fire: expect.arrayContaining(["Remember that staging resets every Sunday night."]), skip: expect.arrayContaining(["Saved that memory."]) });
  expect(writes().every((c) => c.idempotency && !("enabled" in (c.body ?? {})) && !("color" in (c.body ?? {})))).toBe(true);
});

it("asks nothing more once they are in place, and starts over in a new organization", async () => {
  const account = await person();
  await account.setUpMoments("user_test", later());
  calls = [];
  await account.setUpMoments("user_test", later());
  expect(calls).toEqual([]);
  await account.settleMemory(operation);
  await account.purgeMemory("user_test");
  org = "org_second"; moments = [];
  await account.authorizeMemory("user_test", "01ARZ3NDEKTSV4RRFFQ69G5FAW", 20);
  await account.setUpMoments("user_test", later());
  expect(moments).toHaveLength(12);
});

it("updates a changed one, finishes a half-made one, and leaves everything else alone", async () => {
  const theirs = add("pricing_objection");
  const off = add("gotcha", { status: "disabled" });
  add("memory", { version: 3, live_version: 3, color: "pink" });
  add("blocker", { ...starter("blocker"), status: "draft", live_version: null });
  add("bug_report", { ...starter("bug_report"), label: "Bugs" });
  const kept = structuredClone([theirs, off]);
  await (await person()).setUpMoments("user_test", later());
  expect([named("pricing_objection"), named("gotcha")]).toEqual(kept);
  expect(named("memory")).toMatchObject({ ...starter("memory"), status: "live", version: 4, live_version: 4, color: "pink" });
  expect(named("blocker")).toMatchObject({ status: "live", version: 1, live_version: 1 });
  expect(named("bug_report")).toMatchObject({ label: "Bug report", version: 1, live_version: 1 });
  expect(moments).toHaveLength(13);
  expect(calls.some((c) => c.method === "DELETE" && c.path.startsWith("/moments"))).toBe(false);
});

it("sets up an organization that replaced the first without a deletion", async () => {
  const account = await person();
  await account.setUpMoments("user_test", later());
  org = "org_second"; moments = [];
  await runInDurableObject(account, async (_, state) => {
    const meter = await state.storage.get<{ organization: string }>("memory_meter");
    await state.storage.put("memory_meter", { ...meter, organization: org });
  });
  await account.setUpMoments("user_test", later());
  expect(live()).toBe(12);
});

it("deleting the organization forgets what was set up", async () => {
  const account = await person();
  await account.setUpMoments("user_test", later());
  const kept = () => runInDurableObject(account, (_, state) => state.storage.get("memory_moments"));
  expect(await kept()).toMatchObject({ organization: "org_member" });
  await account.settleMemory(operation);
  await account.purgeMemory("user_test");
  expect(await kept()).toBeUndefined();
});

it("repairs a moment Sparkle lists without examples", async () => {
  add("memory", { ...starter("memory"), examples: null });
  await (await person()).setUpMoments("user_test", later());
  expect(named("memory")).toMatchObject(starter("memory"));
  expect(live()).toBe(12);
});

it("logs nothing from an answer it can't read", async () => {
  const account = await person();
  vi.mocked(fetch).mockImplementation(async () => new Response("spk_test_leak and more"));
  await account.setUpMoments("user_test", later());
  expect(logged.join("\n")).toBe('memory moments {"stopped":"memory_unavailable"}');
});

it("reads every page before deciding what is missing", async () => {
  pageSize = 2;
  for (const name of STARTERS) add(name, starter(name));
  await (await person()).setUpMoments("user_test", later());
  expect(calls.filter((c) => c.method === "GET")).toHaveLength(6);
  expect(writes()).toEqual([]);
});

it("uses a short key of its own for moments only, and revokes it", async () => {
  const account = await person();
  await account.setUpMoments("user_test", later());
  const [mint] = calls;
  expect(mint).toMatchObject({ method: "POST", path: "/partner/members/user_test/keys", key: "spk_test_fake_partner" });
  expect(mint.body.scopes).toEqual(["custom_moment:view", "custom_moment:create", "custom_moment:edit"]);
  expect(Date.parse(mint.body.expires_at) - Date.now()).toBeLessThanOrEqual(60_000);
  expect(calls.filter((c) => c.path.startsWith("/moments")).every((c) => c.key === "spk_test_fake_1")).toBe(true);
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/partner/members/user_test/keys/key_2" });
});

it("stops at Sparkle's live limit, says which are missing, and tries again ten minutes later", async () => {
  for (let i = 0; i < 24; i++) add(`theirs_${i}`);
  const account = await person();
  await account.setUpMoments("user_test", later());
  expect(named("memory").status).toBe("live");
  expect(live()).toBe(25);
  expect(moments.filter((m) => m.name.startsWith("theirs_")).every((m) => m.status === "live")).toBe(true);
  const said = logged.join("\n");
  expect(said).toContain('"missing":["coding_rule","gotcha"');
  expect(said).toContain("409");
  expect(said).not.toMatch(/spk_|private upstream|user_test|org_member/);
  calls = [];
  await account.setUpMoments("user_test", later());
  expect(calls).toEqual([]);
  liveLimit = 128;
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 + 1 });
  await account.setUpMoments("user_test", later());
  expect(live()).toBe(36);
});

it("never throws when Sparkle is down, and makes no request past its deadline", async () => {
  down = true;
  await expect((await person()).setUpMoments("user_test", later())).resolves.toBeUndefined();
  expect(moments).toEqual([]);
  down = false;
  const account = await person();
  await account.setUpMoments("user_test", Date.now() - 1);
  expect(calls).toEqual([]);
});

it("a dry run says what it would set up and writes nothing", async () => {
  add("memory", { status: "disabled" });
  const account = await person();
  await runInDurableObject(account, (instance) => {
    const inside = instance as unknown as { budgetEnv: SparkleEnv };
    inside.budgetEnv = { ...inside.budgetEnv, SPARKLE_MOMENTS: "dry-run" };
  });
  await account.setUpMoments("user_test", later());
  expect(calls[0].body.scopes).toEqual(["custom_moment:view"]);
  expect(writes()).toEqual([]);
  expect(moments).toHaveLength(1);
  const said = logged.join("\n");
  expect(said).toContain('"dry_run":true');
  expect(said).toContain('"missing":["coding_rule"');
});

it("stops when its time runs out, and goes on from there", async () => {
  const account = await person();
  const start = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  before = () => { if (live() === 3) vi.setSystemTime(start + 15_000); };
  await account.setUpMoments("user_test", start + 15_000);
  expect(live()).toBeLessThan(12);
  expect(logged.join("\n")).toContain('"stopped":"out of time"');
  before = () => {};
  vi.setSystemTime(start + 11 * 60_000);
  await account.setUpMoments("user_test", later());
  expect(moments).toHaveLength(12);
  expect(live()).toBe(12);
});

it("sets up the next organization when the first is deleted midway", async () => {
  const account = await person();
  let reached = false, purged = false;
  before = async (path) => {
    if (path !== "/moments" || !moments.length) return;
    reached = true;
    while (!purged) await new Promise((done) => setTimeout(done, 5));
  };
  const first = account.setUpMoments("user_test", later());
  await vi.waitFor(() => expect(reached).toBe(true));
  await account.settleMemory(operation);
  expect(await account.purgeMemory("user_test")).toEqual({ ok: true });
  purged = true;
  await first;
  expect(await runInDurableObject(account, (_, state) => state.storage.get("memory_moments"))).toBeUndefined();
  org = "org_second"; moments = [];
  await account.authorizeMemory("user_test", "01ARZ3NDEKTSV4RRFFQ69G5FAW", 20);
  await account.setUpMoments("user_test", later());
  expect(live()).toBe(12);
});

it("runs once when two requests arrive together", async () => {
  const account = await person();
  before = () => new Promise((done) => setTimeout(done, 5));
  await Promise.all([account.setUpMoments("user_test", later()), account.setUpMoments("user_test", later())]);
  expect(calls.filter((c) => c.path.endsWith("/keys"))).toHaveLength(1);
  expect(moments).toHaveLength(12);
});
