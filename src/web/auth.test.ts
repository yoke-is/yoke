import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { challenge, createWebAuth, SCOPES, type WebAuthEnv } from "./auth";
import { needsName } from "../joinNameLogic";

const cfg = { issuer: "https://clerk.test", clientId: "cid", relay: "https://relay.test", redirect: "https://app.test/oauth/callback" };

/** A JWT-shaped token with `claims`; the signature is never checked here. */
const jwt = (claims: object) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.s`;
const ACCESS = jwt({ sub: "user_1", org_id: "org_1" });

class MemStorage {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}

const json = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake Clerk: each token call hands out a fresh access and rotated refresh token. */
function clerk() {
  let n = 0;
  const calls: { url: string; body: URLSearchParams | null }[] = [];
  const refused = new Set<string>();
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? new URLSearchParams(String(init.body)) : null;
    calls.push({ url, body });
    if (url.endsWith("/oauth/token")) {
      const rt = body?.get("refresh_token");
      if (rt && refused.has(rt)) return json(400, { error: "invalid_grant" });
      n += 1;
      return json(200, { access_token: ACCESS, expires_in: 3600, refresh_token: `rt-${n}` });
    }
    if (url.endsWith("/oauth/token/revoke")) return json(200, {});
    if (url.endsWith("/oauth/userinfo")) return json(200, { sub: "user_1", given_name: "Ana", family_name: "Lima", email: "ana@x.test" });
    return json(404, {});
  });
  return { fetch, calls, refused, tokenCalls: () => calls.filter((c) => c.url.endsWith("/oauth/token")) };
}

function setup(over: Partial<WebAuthEnv> = {}) {
  const c = clerk();
  let t = 1_000_000;
  const env: WebAuthEnv = {
    fetch: c.fetch as unknown as typeof fetch,
    session: new MemStorage(),
    navigate: vi.fn(),
    now: () => t,
    channel: null,
    ...over,
  };
  return { c, env, auth: createWebAuth(cfg, env), tick: (ms: number) => (t += ms) };
}

/** Start a sign-in and come back to the callback with Clerk's answer. */
async function signIn(s: ReturnType<typeof setup>, code = "code-1") {
  await s.auth.beginSignIn();
  const to = new URL((s.env.navigate as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]);
  const state = new URL(to.searchParams.get("resume")!).searchParams.get("state")!;
  return s.auth.finishSignIn(new URL(`${cfg.redirect}?code=${code}&state=${state}`));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PKCE", () => {
  it("asks for the scopes the desktop app asks for", () => {
    expect(readFileSync("src-tauri/src/auth.rs", "utf8")).toContain(`const SCOPES: &str = "${SCOPES}";`);
  });

  it("makes the S256 challenge of the RFC 7636 appendix B example", async () => {
    expect(await challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("sends the browser to the relay's sign-in page, resuming this client's authorization with S256", async () => {
    const s = setup();
    await s.auth.beginSignIn();
    const to = new URL((s.env.navigate as ReturnType<typeof vi.fn>).mock.calls[0][0]);
    expect(to.origin + to.pathname).toBe("https://relay.test/sign-in");
    const a = new URL(to.searchParams.get("resume")!);
    expect(a.origin + a.pathname).toBe("https://clerk.test/oauth/authorize");
    expect(Object.fromEntries(a.searchParams)).toMatchObject({
      response_type: "code", client_id: "cid", redirect_uri: cfg.redirect, code_challenge_method: "S256",
      scope: "openid profile email offline_access user:org:read",
    });
  });
});

describe("which way the sign-in page opens", () => {
  it.each([[{ logIn: true }, "#log-in"], [{ logIn: false }, ""], [{}, ""]])("auth_sign_in with %j opens it at %j", async (args, hash) => {
    const s = setup();
    const to = await new Promise<string>((resolve) => {
      s.env.navigate = resolve;
      void s.auth.answer("auth_sign_in", args);
    });
    expect(new URL(to).hash).toBe(hash);
    expect(new URL(new URL(to).searchParams.get("resume")!).hash, "the mark is the page's, not Clerk's").toBe("");
  });
});

describe("callback", () => {
  it("signs in: the exchange sends the code and verifier, and auth_person names the person", async () => {
    const s = setup();
    const person = await signIn(s);
    expect(person).toEqual({ user_id: "user_1", name: "Ana Lima", email: "ana@x.test", org: "org_1", org_name: null });
    const ex = s.c.tokenCalls()[0].body!;
    expect(ex.get("grant_type")).toBe("authorization_code");
    expect(ex.get("code")).toBe("code-1");
    expect(ex.get("redirect_uri")).toBe(cfg.redirect);
    expect(await challenge(ex.get("code_verifier")!)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await s.auth.answer("auth_person")).toEqual(person);
  });

  it("refuses a state this tab didn't start, without calling Clerk", async () => {
    const s = setup();
    await s.auth.beginSignIn();
    await expect(s.auth.finishSignIn(new URL(`${cfg.redirect}?code=c&state=other`))).rejects.toMatchObject({ kind: "auth" });
    expect(s.c.tokenCalls()).toHaveLength(0);
  });

  it("refuses a corrupt saved sign-in as an auth error", async () => {
    const s = setup();
    s.env.session.setItem("yoke.pkce", "{not json");
    await expect(s.auth.finishSignIn(new URL(`${cfg.redirect}?code=c&state=s`))).rejects.toMatchObject({ kind: "auth" });
  });

  it("refuses a callback in a tab that started no sign-in", async () => {
    const s = setup();
    await expect(s.auth.finishSignIn(new URL(`${cfg.redirect}?code=c&state=s`))).rejects.toMatchObject({ kind: "auth" });
    expect(s.c.tokenCalls()).toHaveLength(0);
  });

  it("keeps the access token out of every storage and the refresh token only in this tab's sessionStorage", async () => {
    const local = new MemStorage();
    vi.stubGlobal("localStorage", local);
    const s = setup();
    await signIn(s);
    const stored = [...(s.env.session as MemStorage).m.values(), ...local.m.values()].join("\n");
    expect(stored).not.toContain(ACCESS);
    expect(Object.fromEntries((s.env.session as MemStorage).m)).toEqual({ "yoke.refresh": "rt-1", "yoke.sub": "user_1" });
    expect(local.m.size).toBe(0);
  });
});

describe("tokens", () => {
  it("reuses the access token until 5 minutes before expiry, then refreshes once for concurrent callers", async () => {
    const s = setup();
    await signIn(s);
    await s.auth.getAccessToken();
    expect(s.c.tokenCalls()).toHaveLength(1);
    s.tick((3600 - 299) * 1000);
    await Promise.all([s.auth.getAccessToken(), s.auth.getAccessToken()]);
    expect(s.c.tokenCalls()).toHaveLength(2);
    expect(s.c.tokenCalls()[1].body!.get("refresh_token")).toBe("rt-1");
    expect((s.env.session as MemStorage).m.get("yoke.refresh")).toBe("rt-2");
  });

  it("a reloaded tab stays signed in from its sessionStorage", async () => {
    const s = setup();
    await signIn(s);
    const reloaded = createWebAuth(cfg, { ...s.env });
    expect(await reloaded.answer("auth_person")).toMatchObject({ user_id: "user_1" });
  });

  it("signs out on invalid_grant at refresh", async () => {
    const s = setup();
    await signIn(s);
    s.c.refused.add("rt-1");
    s.tick(3600 * 1000);
    await expect(s.auth.getAccessToken()).rejects.toMatchObject({ kind: "auth" });
    expect((s.env.session as MemStorage).m.size).toBe(0);
    expect(await s.auth.answer("auth_person")).toBeNull();
  });
});

describe("refresh failures", () => {
  it("keeps the session when Clerk fails with no OAuth error", async () => {
    const s = setup();
    await signIn(s);
    s.tick(3600 * 1000);
    s.c.fetch.mockImplementationOnce(async () => new Response("bad gateway", { status: 502 }));
    await expect(s.auth.getAccessToken()).rejects.toMatchObject({ kind: "failed" });
    expect((s.env.session as MemStorage).m.get("yoke.refresh")).toBe("rt-1");
  });

  it("a sign-out during a refresh stays signed out, and the token that refresh got is revoked", async () => {
    const s = setup();
    await signIn(s);
    s.tick(3600 * 1000);
    let answer!: (r: Response) => void;
    s.c.fetch.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    const late = s.auth.getAccessToken();
    await vi.waitFor(() => expect(answer).toBeDefined());
    await s.auth.answer("auth_sign_out");
    answer(json(200, { access_token: ACCESS, expires_in: 3600, refresh_token: "rt-late" }));
    await expect(late).rejects.toMatchObject({ kind: "auth" });
    expect((s.env.session as MemStorage).m.size).toBe(0);
    expect(await s.auth.answer("auth_person")).toBeNull();
    await vi.waitFor(() => expect(s.c.calls.some((c) => c.url.endsWith("/revoke") && c.body!.get("token") === "rt-late")).toBe(true));
  });
});

describe("races with sign-out", () => {
  it("a profile read in flight at sign-out doesn't bring the person back", async () => {
    const s = setup();
    await signIn(s);
    const fresh = createWebAuth(cfg, s.env);
    let answer!: (r: Response) => void;
    const real = s.c.fetch.getMockImplementation()!;
    s.c.fetch.mockImplementationOnce(real).mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    const late = fresh.answer("auth_person");
    await vi.waitFor(() => expect(answer).toBeDefined());
    await fresh.answer("auth_sign_out");
    answer(json(200, { sub: "user_1", email: "ana@x.test" }));
    await late.catch(() => {});
    expect(await fresh.answer("auth_person")).toBeNull();
  });

  it("a late invalid_grant for a token signed out meanwhile leaves the new sign-in alone", async () => {
    const s = setup();
    await signIn(s);
    s.tick(3600 * 1000);
    let answer!: (r: Response) => void;
    s.c.fetch.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    const late = s.auth.getAccessToken();
    await vi.waitFor(() => expect(answer).toBeDefined());
    await s.auth.answer("auth_sign_out");
    await signIn(s, "code-2");
    answer(json(400, { error: "invalid_grant" }));
    await late.catch(() => {});
    expect(await s.auth.answer("auth_person")).toMatchObject({ user_id: "user_1" });
  });
});

describe("sign out", () => {
  it("purges, tells the other tabs, revokes, and leaves no token behind", async () => {
    const order: string[] = [];
    const post = vi.fn(() => order.push("broadcast"));
    const s = setup({ channel: { postMessage: post, onmessage: null } });
    s.auth.onSignedOut((sub, here) => order.push(`${here ? "purge" : "drop"} ${sub}`));
    await signIn(s);
    await s.auth.answer("auth_sign_out");
    expect((s.env.session as MemStorage).m.size).toBe(0);
    expect(post).toHaveBeenCalledWith({ type: "signed-out", sub: "user_1" });
    const revoke = s.c.calls.find((c) => c.url.endsWith("/oauth/token/revoke"))!;
    expect(revoke.body!.get("token")).toBe("rt-1");
    expect(order).toEqual(["purge user_1", "broadcast"]);
    expect(await s.auth.answer("auth_person")).toBeNull();
  });

  it("completes when the revoke fails", async () => {
    const s = setup();
    await signIn(s);
    s.c.fetch.mockImplementationOnce(async () => { throw new TypeError("offline"); });
    await expect(s.auth.answer("auth_sign_out")).resolves.toBeUndefined();
    expect((s.env.session as MemStorage).m.size).toBe(0);
  });

  it("a broadcast for this person signs this tab out at once; one for someone else changes nothing", async () => {
    const ch = { postMessage: vi.fn(), onmessage: null as ((e: { data: unknown }) => void) | null };
    const s = setup({ channel: ch });
    const told = vi.fn();
    s.auth.onSignedOut(told);
    await signIn(s);
    ch.onmessage!({ data: { type: "signed-out", sub: "user_2" } });
    expect(await s.auth.answer("auth_person")).toMatchObject({ user_id: "user_1" });
    ch.onmessage!({ data: { type: "signed-out", sub: "user_1" } });
    expect((s.env.session as MemStorage).m.size).toBe(0);
    expect(await s.auth.answer("auth_person")).toBeNull();
    expect(told).toHaveBeenCalledWith("user_1", false);
    expect(ch.postMessage).not.toHaveBeenCalled();
  });

  it("over a real BroadcastChannel: another tab's sign-in leaves this one alone, its sign-out signs this one out", async () => {
    const name = `t-${Math.random()}`;
    const a = setup({ channel: new BroadcastChannel(name) as never });
    const b = setup({ channel: new BroadcastChannel(name) as never });
    await signIn(a);
    await signIn(b);
    expect(await a.auth.answer("auth_person")).toMatchObject({ user_id: "user_1" });
    await b.auth.answer("auth_sign_out");
    await vi.waitFor(() => expect((a.env.session as MemStorage).m.size).toBe(0));
    for (const t of [a, b]) (t.env.channel as unknown as BroadcastChannel).close();
  });
});

describe("commands", () => {
  it("answers what a browser can't do with not_in_browser", async () => {
    const s = setup();
    await expect(s.auth.answer("auth_remove_mac", {})).rejects.toMatchObject({ kind: "not_in_browser" });
  });

  it("deletes the account through the relay with the access token, then forgets the session", async () => {
    const s = setup();
    await signIn(s);
    s.c.fetch.mockImplementationOnce(async () => new Response(null, { status: 204 }));
    const post = vi.fn();
    s.env.channel = { postMessage: post, onmessage: null };
    await s.auth.answer("auth_delete_account", { expectedUser: "user_1", erases: ["p1"] });
    expect(post).toHaveBeenCalledWith({ type: "signed-out", sub: "user_1" });
    const del = s.c.fetch.mock.calls.find(([u]) => u === "https://relay.test/api/account")!;
    expect(del[1]).toMatchObject({ method: "DELETE", headers: { authorization: `Bearer ${ACCESS}` }, body: JSON.stringify({ erases: ["p1"] }) });
    expect(await s.auth.answer("auth_person")).toBeNull();
  });

  it("reads what the account takes with it, and says so when that changed before deleting", async () => {
    const s = setup();
    await signIn(s);
    s.c.fetch.mockImplementationOnce(async () => Response.json({ projects: [{ project: "p1", name: "Garden", people: 2 }] }));
    expect(await s.auth.answer("auth_projects", { expectedUser: "user_1" })).toEqual([{ project: "p1", name: "Garden", people: 2 }]);
    expect(s.c.fetch.mock.calls.at(-1)![0]).toBe("https://relay.test/api/account/projects");
    s.c.fetch.mockImplementationOnce(async () => Response.json({ events: [] }));
    await s.auth.answer("auth_project_read", { expectedUser: "user_1", project: "a".repeat(32), part: "events", since: 5 });
    expect(s.c.fetch.mock.calls.at(-1)![0]).toBe(`https://relay.test/api/projects/${"a".repeat(32)}/events?since=5`);
    s.c.fetch.mockImplementationOnce(async () => Response.json({ memories: [] }));
    await s.auth.answer("auth_project_read", { expectedUser: "user_1", project: "a".repeat(32), part: "memories" });
    expect(s.c.fetch.mock.calls.at(-1)![0]).toBe(`https://relay.test/api/projects/${"a".repeat(32)}/memories`);
    // A relay without memories has none; any other part it can't find is an error.
    s.c.fetch.mockImplementationOnce(async () => Response.json({ error: "not_found" }, { status: 404 }));
    expect(await s.auth.answer("auth_project_read", { expectedUser: "user_1", project: "a".repeat(32), part: "memories" })).toEqual({ memories: [] });
    s.c.fetch.mockImplementationOnce(async () => Response.json({ error: "not_found" }, { status: 404 }));
    await expect(s.auth.answer("auth_project_read", { expectedUser: "user_1", project: "a".repeat(32), part: "tasks" })).rejects.toMatchObject({ kind: "account" });
    await expect(s.auth.answer("auth_project_read", { expectedUser: "user_1", project: "../account", part: "tasks" })).rejects.toMatchObject({ kind: "invalid" });
    s.c.fetch.mockImplementationOnce(async () => Response.json({ error: "projects_not_confirmed" }, { status: 409 }));
    await expect(s.auth.answer("auth_delete_account", { expectedUser: "user_1", erases: [] })).rejects.toMatchObject({ kind: "account", message: expect.stringContaining("nothing was deleted") });
    expect(await s.auth.answer("auth_person")).not.toBeNull();
  });

  it("says a deletion that stopped part-way may have taken some of the account", async () => {
    const s = setup();
    await signIn(s);
    const words = async (answer: Response) => {
      s.c.fetch.mockImplementationOnce(async () => answer);
      return s.auth.answer("auth_delete_account", { expectedUser: "user_1", erases: [] }).then(() => "deleted", (e: { message: string }) => e.message);
    };
    for (const step of ["previews_takedown_failed", "joined_projects_failed", "item_shares_revoke_failed", "nodes_revoke_failed", "account_deletion_failed"]) {
      expect(await words(Response.json({ error: step }, { status: 502 })), step).toMatch(/started deleting your account but couldn't finish/);
    }
    expect(await words(new Response("<html>", { status: 504 }))).toMatch(/some of it may already be gone/);
    for (const [status, error] of [[503, "account_deletion_unavailable"], [503, "projects_unavailable"], [502, "memory_purge_failed"], [429, "rate_limited"]] as const) {
      expect(await words(Response.json({ error }, { status })), error).toBe("Your account couldn't be deleted. Try again.");
    }
    expect(await s.auth.answer("auth_person")).not.toBeNull();
  });

  it("refuses to delete when someone else is signed in now", async () => {
    const s = setup();
    await signIn(s);
    await expect(s.auth.answer("auth_delete_account", { expectedUser: "user_2" })).rejects.toMatchObject({ kind: "account" });
    expect(s.c.fetch.mock.calls.some(([u]) => u === "https://relay.test/api/account")).toBe(false);
  });
});

describe("the person's color", () => {
  it("is kept on the account through the relay, and the tab's person carries it", async () => {
    const s = setup();
    await signIn(s);
    s.c.fetch.mockImplementationOnce(async () => Response.json({ name: "Ana Lima", photo: null, ring: "#7c3aed" }));
    expect(await s.auth.answer("auth_set_ring", { expectedUser: "user_1", ring: "#7c3aed" })).toMatchObject({ user_id: "user_1", ring: "#7c3aed" });
    const patch = s.c.fetch.mock.calls.find(([u, init]) => u === "https://relay.test/api/account" && init?.method === "PATCH")!;
    expect(patch[1]).toMatchObject({ body: JSON.stringify({ ring: "#7c3aed" }) });
    s.c.fetch.mockImplementationOnce(async () => Response.json({ error: "bad_ring" }, { status: 400 }));
    await expect(s.auth.answer("auth_set_ring", { expectedUser: "user_1", ring: "#2a8f52" })).rejects.toMatchObject({ kind: "account", message: "Your color couldn't be changed. Try another." });
    expect(await s.auth.answer("auth_person")).toMatchObject({ ring: "#7c3aed" });
  });

  it("is read with their profile, though the browser has no photo to show", async () => {
    const s = setup();
    await signIn(s);
    s.c.fetch.mockImplementationOnce(async () => Response.json({ name: "Ana Lima", photo: "https://img.clerk.com/a", ring: "#0284c7" }));
    await expect(s.auth.answer("auth_photo", { expectedUser: "user_1" })).rejects.toMatchObject({ kind: "not_in_browser" });
    expect(await s.auth.answer("auth_person")).toMatchObject({ name: "Ana Lima", ring: "#0284c7" });
    const asked = s.c.fetch.mock.calls.length;
    await expect(s.auth.answer("auth_photo", { expectedUser: "user_1" })).rejects.toMatchObject({ kind: "not_in_browser" });
    expect(s.c.fetch.mock.calls.length, "read once").toBe(asked);
  });
});

describe("auth_set_name", () => {
  it("keeps the name on the account through the relay, and the tab's person carries it", async () => {
    const s = setup();
    await signIn(s);
    s.c.fetch.mockImplementationOnce(async () => Response.json({ name: "Ana Maria", photo: null }));
    expect(await s.auth.answer("auth_set_name", { expectedUser: "user_1", name: "Ana Maria" })).toMatchObject({ user_id: "user_1", name: "Ana Maria" });
    const patch = s.c.fetch.mock.calls.find(([u, init]) => u === "https://relay.test/api/account" && init?.method === "PATCH")!;
    expect(patch[1]).toMatchObject({ headers: { authorization: `Bearer ${ACCESS}` }, body: JSON.stringify({ name: "Ana Maria" }) });
    expect(await s.auth.answer("auth_person")).toMatchObject({ name: "Ana Maria" });
  });

  it("says so in words when the relay refuses, and leaves the name as it was", async () => {
    const s = setup();
    await signIn(s);
    s.c.fetch.mockImplementationOnce(async () => Response.json({ error: "name_refused" }, { status: 400 }));
    await expect(s.auth.answer("auth_set_name", { expectedUser: "user_1", name: "x" })).rejects.toMatchObject({ kind: "account", message: "Your name couldn't be changed. Try another." });
    expect(await s.auth.answer("auth_person")).toMatchObject({ name: "Ana Lima" });
  });

  it("changes no one's name when someone else is signed in now", async () => {
    const s = setup();
    await signIn(s);
    await expect(s.auth.answer("auth_set_name", { expectedUser: "user_2", name: "Ana" })).rejects.toMatchObject({ kind: "account" });
    expect(s.c.fetch.mock.calls.some(([u]) => u === "https://relay.test/api/account")).toBe(false);
  });
});

it('goes by the username, which others see, when the account has no name', async () => {
  const c = clerk();
  const info = { sub: 'user_1', preferred_username: 'sam_r', email: 'sam@x.test' };
  const s = setup({ fetch: (async (url, init) => String(url).endsWith('/oauth/userinfo') ? new Response(JSON.stringify(info)) : c.fetch(String(url), init)) as typeof fetch });
  const person = await signIn(s);
  expect(person).toMatchObject({ name: 'sam_r', email: 'sam@x.test' });
  expect(needsName(person as { name: string })).toBe(false);
});

it('goes by the username when the name is one others are never shown, such as an email address', async () => {
  const c = clerk();
  const named = async (info: object) => {
    const s = setup({ fetch: (async (url, init) => String(url).endsWith('/oauth/userinfo') ? new Response(JSON.stringify({ sub: 'user_1', email: 'sam@x.test', ...info })) : c.fetch(String(url), init)) as typeof fetch });
    return ((await signIn(s)) as { name: string }).name;
  };
  expect(await named({ name: 'sam@x.test', preferred_username: 'sam_r' })).toBe('sam_r');
  expect(await named({ name: 'Sam Rivera', preferred_username: 'sam_r' })).toBe('Sam Rivera');
  // No name either way: they are asked for one, as before.
  expect(await named({ name: 'sam@x.test', preferred_username: 'sam@x.test' })).toBe('sam@x.test');
});

it('keeps sign-in successful when userinfo cannot be read', async () => {
  const c = clerk();
  const s = setup({ fetch: (async (url, init) => String(url).endsWith('/oauth/userinfo') ? new Response('', { status: 503 }) : c.fetch(String(url), init)) as typeof fetch });
  expect(await signIn(s)).toMatchObject({ user_id: 'user_1', name: 'another person' });
});
