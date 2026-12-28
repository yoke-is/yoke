import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ascToken, client, ensureGroup, ensureTester } from "./testflight-group.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" });

/** A stand-in API: each call is recorded, and answered from `routes` by "METHOD path-without-query". */
function fakeApi(routes) {
  const calls = [];
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    const key = `${method} ${path.split("?")[0]}`;
    if (!(key in routes)) throw new Error(`unexpected ${key}`);
    const r = routes[key];
    return typeof r === "function" ? r(path, body) : r;
  };
  return { api, calls };
}
const query = (path) => Object.fromEntries(new URLSearchParams(path.split("?")[1]));

describe("ascToken", () => {
  it("signs an ES256 token for App Store Connect that the key's public half verifies", () => {
    const token = ascToken({ keyId: "KEY123", issuerId: "issuer-1", privateKey: pem }, 1_000_000);
    const [h, c, s] = token.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url"))).toEqual({ alg: "ES256", kid: "KEY123", typ: "JWT" });
    expect(JSON.parse(Buffer.from(c, "base64url"))).toEqual({ iss: "issuer-1", iat: 1_000_000, exp: 1_001_200, aud: "appstoreconnect-v1" });
    const ok = verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"));
    expect(ok).toBe(true);
  });
});

describe("client", () => {
  it("throws Apple's error titles with the path but not its query or the request body", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ errors: [{ code: "FORBIDDEN_ERROR", title: "Not allowed", detail: "role" }] }), { status: 403 });
    const api = client("tok", fetchImpl);
    await expect(api("POST", "/v1/betaTesters?filter[email]=a@example.com", { data: { attributes: { email: "a@example.com" } } }))
      .rejects.toThrow("POST /v1/betaTesters answered 403: FORBIDDEN_ERROR Not allowed: role");
    await expect(api("GET", "/v1/betaTesters?filter[email]=a@example.com")).rejects.not.toThrow(/example\.com/);
  });

  it("names the status when an error answer isn't JSON (a gateway's HTML page)", async () => {
    const api = client("tok", async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }));
    const err = await api("GET", "/v1/betaGroups?filter[app]=1").catch((e) => e);
    expect(err.message).toBe("GET /v1/betaGroups answered 502");
  });

  it("refuses an OK answer that isn't JSON rather than reading it as empty", async () => {
    const api = client("tok", async () => new Response("<html>maintenance</html>", { status: 200 }));
    const err = await api("GET", "/v1/betaGroups?filter[app]=1").catch((e) => e);
    expect(err.message).toBe("GET /v1/betaGroups answered 200 with a body that isn't JSON");
  });

  it("sends the bearer token and JSON body to the API host", async () => {
    let seen;
    const fetchImpl = async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };
    expect(await client("tok", fetchImpl)("POST", "/v1/betaGroups", { a: 1 })).toEqual({ data: [] });
    expect(seen.url).toBe("https://api.appstoreconnect.apple.com/v1/betaGroups");
    expect(seen.init.headers.authorization).toBe("Bearer tok");
    expect(seen.init.body).toBe('{"a":1}');
  });
});

describe("ensureGroup", () => {
  it("creates an internal group that sees every build when the app has none by that name", async () => {
    const { api, calls } = fakeApi({
      "GET /v1/betaGroups": { data: [{ id: "g-other", attributes: { name: "Yoke teammates", isInternalGroup: true, hasAccessToAllBuilds: true } }] },
      "POST /v1/betaGroups": { data: { id: "g-new" } },
    });
    expect(await ensureGroup(api, "6849907577")).toEqual({ id: "g-new", change: "created" });
    expect(query(calls[0].path)).toMatchObject({ "filter[app]": "6849907577", "filter[name]": "Yoke team" });
    expect(calls[1].body).toEqual({
      data: {
        type: "betaGroups",
        attributes: { name: "Yoke team", isInternalGroup: true, hasAccessToAllBuilds: true },
        relationships: { app: { data: { type: "apps", id: "6849907577" } } },
      },
    });
  });

  it("leaves a group that already sees every build alone", async () => {
    const { api, calls } = fakeApi({
      "GET /v1/betaGroups": { data: [{ id: "g1", attributes: { name: "Yoke team", isInternalGroup: true, hasAccessToAllBuilds: true } }] },
    });
    expect(await ensureGroup(api, "6849907577")).toEqual({ id: "g1", change: "unchanged" });
    expect(calls).toHaveLength(1);
  });

  it("turns on every build for a group made without it", async () => {
    const { api, calls } = fakeApi({
      "GET /v1/betaGroups": { data: [{ id: "g1", attributes: { name: "Yoke team", isInternalGroup: true, hasAccessToAllBuilds: false } }] },
      "PATCH /v1/betaGroups/g1": { data: { id: "g1" } },
    });
    expect(await ensureGroup(api, "6849907577")).toEqual({ id: "g1", change: "now sees every build" });
    expect(calls[1].body).toEqual({ data: { type: "betaGroups", id: "g1", attributes: { hasAccessToAllBuilds: true } } });
  });

  it("refuses an external group of that name rather than adding the tester to it", async () => {
    const { api } = fakeApi({
      "GET /v1/betaGroups": { data: [{ id: "g1", attributes: { name: "Yoke team", isInternalGroup: false, hasAccessToAllBuilds: false } }] },
    });
    await expect(ensureGroup(api, "6849907577")).rejects.toThrow("the group 'Yoke team' (g1) is an external group");
  });
});

describe("ensureTester", () => {
  it("does nothing when the tester is already in the group", async () => {
    const { api, calls } = fakeApi({ "GET /v1/betaTesters": { data: [{ id: "t1" }] } });
    expect(await ensureTester(api, "app", "g1", "d@example.com")).toEqual({ id: "t1", change: "already in the group" });
    expect(query(calls[0].path)).toMatchObject({ "filter[email]": "d@example.com", "filter[betaGroups]": "g1" });
    expect(calls).toHaveLength(1);
  });

  it("adds a tester the app already has to the group", async () => {
    const { api, calls } = fakeApi({
      "GET /v1/betaTesters": (path) => ({ data: query(path)["filter[apps]"] === "app" ? [{ id: "t2" }] : [] }),
      "POST /v1/betaGroups/g1/relationships/betaTesters": null,
    });
    expect(await ensureTester(api, "app", "g1", "d@example.com")).toEqual({ id: "t2", change: "added to the group" });
    expect(calls[2].body).toEqual({ data: [{ type: "betaTesters", id: "t2" }] });
  });

  it("invites a new tester straight into the group", async () => {
    const { api, calls } = fakeApi({
      "GET /v1/betaTesters": { data: [] },
      "POST /v1/betaTesters": { data: { id: "t3" } },
    });
    expect(await ensureTester(api, "app", "g1", "d@example.com")).toEqual({ id: "t3", change: "invited into the group" });
    expect(calls[2].body).toEqual({
      data: {
        type: "betaTesters",
        attributes: { email: "d@example.com" },
        relationships: { betaGroups: { data: [{ type: "betaGroups", id: "g1" }] } },
      },
    });
  });
});
