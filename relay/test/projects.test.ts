import { env, runInDurableObject } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";

const project = {
  name: "Atlas", environment: "staging", local_id: "atlas-3",
  base_repo: "atlas/base", additional_repos: ["atlas/ui"], beads_repo: null,
  sync: "github", linear_url: null, plow_server: "https://chat.example.org",
};
const settings = { ...env, PROJECTS_RL: undefined } as Env;
const tokens = new Map<string, string>();
let verified = true;
let primary = "guest@example.org";

beforeEach(async () => {
  await runInDurableObject(env.PROJECTS.get(env.PROJECTS.idFromName(env.CLERK_ISSUER)), (_, state) => {
    state.storage.sql.exec("DELETE FROM users; DELETE FROM deleted;");
  });
  verified = true;
  primary = "guest@example.org";
  const key = await importPKCS8(env.TEST_JWT_PRIVATE, "RS256");
  for (const user of ["owner", "guest", "other"]) {
    tokens.set(user, await new SignJWT({ client_id: env.CLERK_AUDIENCE })
      .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
      .setSubject("user_" + user).setIssuer(env.CLERK_ISSUER).setExpirationTime("1h").sign(key));
  }
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const { origin, pathname } = new URL(String(url));
    if (origin === "https://sparkle.test" && init?.method === "DELETE") return new Response(null, { status: 204 });
    expect(origin).toBe("https://api.clerk.test");
    const id = pathname.split("/").pop()!;
    const name = id.slice(5);
    return Response.json({ id, first_name: name, primary_email_address_id: "main", email_addresses: [
      { id: "other", email_address: "guest@example.org", verification: { status: "verified" } },
      { id: "main", email_address: name === "guest" ? primary : name + "@example.org",
        verification: { status: verified ? "verified" : "unverified" } },
    ] });
  });
});
afterEach(() => vi.restoreAllMocks());

function request(user: string, method = "GET", path = "", body?: unknown) {
  return worker.fetch(new Request("https://relay.test/api/projects" + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: "Bearer " + tokens.get(user), "content-type": "application/json" },
  }), settings);
}
async function call(user: string, method = "GET", path = "", body?: unknown, status = 200) {
  const response = await request(user, method, path, body);
  const result = await response.json<any>();
  expect(response.status, JSON.stringify(result)).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return result;
}

it("persists the sync plan and repo pointers, inherits a changed base, and detects stale edits", async () => {
  const created = await call("owner", "POST", "", project, 201);
  const path = "/" + created.id;
  expect(await call("owner", "GET", path)).toMatchObject({ ...project, revision: 1, effective_beads_repo: "atlas/base" });
  const changed = { ...project, revision: 1, base_repo: "atlas/new" };
  expect(await call("owner", "PUT", path, changed)).toMatchObject({ revision: 2, effective_beads_repo: "atlas/new" });
  await call("owner", "PUT", path, changed, 409);
  const linear = { ...changed, revision: 2, sync: "linear", linear_url: "https://linear.app/atlas/project/beta-123/overview", beads_repo: "atlas/tasks" };
  await call("owner", "PUT", path, linear);
  expect(await call("owner", "GET", path)).toMatchObject({ ...linear, revision: 3, effective_beads_repo: "atlas/tasks" });
  await call("owner", "POST", "", project, 409);
  await call("owner", "DELETE", path);
  await call("owner", "GET", path, undefined, 404);
});

it("binds acceptance to a verified email and then to the account, with no access before or after", async () => {
  const { id } = await call("owner", "POST", "", project, 201);
  const path = "/" + id;
  await call("owner", "POST", path + "/members", { email: "Guest@Example.org", console_access: "view" }, 201);
  const { projects: [invited] } = await call("guest");
  expect(invited).toMatchObject({ id, name: "Atlas", status: "invited", role: "member" });
  expect(invited).not.toHaveProperty("base_repo");
  expect(invited).not.toHaveProperty("plow_server");
  const accept = path + "/accept/" + invited.membership;
  await call("guest", "GET", path, undefined, 404);
  await call("other", "POST", accept, undefined, 404);
  verified = false;
  await call("guest", "POST", accept, undefined, 403);
  verified = true;
  // Chrome's empty POST can arrive as a zero-byte stream, unlike a request made without a body.
  await call("guest", "POST", accept, { subject: "other" }, 400);
  const empty = await worker.fetch(new Request("https://relay.test/api/projects" + accept, {
    method: "POST", body: "", headers: { authorization: "Bearer " + tokens.get("guest") },
  }), settings);
  expect(empty.status).toBe(200);
  primary = "new@example.org";
  expect((await call("guest")).projects[0].status).toBe("accepted");
  expect((await call("owner", "GET", path)).members).toContainEqual(expect.objectContaining({ email: "guest@example.org", status: "accepted" }));
  expect(await call("guest", "GET", path)).toMatchObject({ base_repo: "atlas/base", role: "member" });
  expect(await call("guest", "GET", path)).not.toHaveProperty("members");
  await call("guest", "PUT", path, { ...project, revision: 1 }, 403);
  await call("guest", "DELETE", path, undefined, 403);
  await call("guest", "POST", path + "/members", { email: "other@example.org" }, 403);
  await call("owner", "DELETE", path + "/members/" + invited.membership);
  expect((await call("guest")).projects).toEqual([]);
  await call("guest", "GET", path, undefined, 404);
  await call("guest", "POST", accept, undefined, 404);
});

it("exposes only authorized temporary stream addresses, never a transcript or input", async () => {
  const { id } = await call("owner", "POST", "", project, 201);
  const path = "/" + id;
  const endpoint = path + "/consoles/ada";
  const lease = { origin: "wss://worker.example.org" };
  await call("owner", "PUT", endpoint, { ...lease, input: "private" }, 400);
  await call("owner", "PUT", endpoint, { origin: lease.origin + "?token=private" }, 400);
  await call("owner", "PUT", endpoint, lease);
  await call("owner", "POST", path + "/members", { email: primary, console_access: "view" }, 201);
  const { projects: [invite] } = await call("guest");
  await call("guest", "POST", path + "/accept/" + invite.membership);
  await call("guest", "PUT", endpoint, lease, 403);
  await call("guest", "DELETE", endpoint, undefined, 403);
  const [owner] = (await call("owner", "GET", path)).consoles;
  expect(owner.type).toBe(lease.origin + path + "/consoles/ada/type");
  const [guest] = (await call("guest", "GET", path)).consoles;
  expect(guest.view).toBe(lease.origin + path + "/consoles/ada/view");
  expect(guest).not.toHaveProperty("type");
  await call("owner", "DELETE", endpoint);
  expect((await call("guest", "GET", path)).consoles).toEqual([]);
  await call("owner", "PUT", endpoint, lease);
  await runInDurableObject(env.PROJECTS.get(env.PROJECTS.idFromName(env.CLERK_ISSUER)), (_, state) => {
    state.storage.sql.exec("UPDATE consoles SET expires=0");
  });
  expect((await call("owner", "GET", path)).consoles).toEqual([]);
});

it("rejects credentials, local paths, unknown data, invalid sync targets and duplicate GitHub repos", async () => {
  await call("missing", "GET", "", undefined, 401);
  for (const bad of [
    { base_repo: "/Users/me" }, { additional_repos: ["ATLAS/base"] }, { beads_repo: "git@github.com:x/y" },
    { base_repo: "a/.." }, { environment: "other" }, { sync: "linear" }, { sync: "postgres" },
    { sync: "linear", linear_url: "https://linear.app.evil/a/team/X" },
    { sync: "linear", linear_url: "https://linear.app/a/team/X?token=bad" },
    { linear_url: "https://linear.app/a/team/X" }, { plow_server: "https://token@chat.example.org" },
    { plow_server: "https://chat.example.org/secret" }, { plow_server: "http://chat.example.org" },
    { local_id: "../bad" }, { owner: "user_other" }, { tasks: [] }, { chat: "private" }, { api_key: "private" },
  ]) await call("owner", "POST", "", { ...project, ...bad }, 400);
  expect((await call("owner")).projects).toEqual([]);
});

it("supports decline, fresh invites, leave and cascading account deletion", async () => {
  const { id } = await call("owner", "POST", "", { name: "Atlas", base_repo: "atlas/base" }, 201);
  const path = "/" + id;
  const invite = () => call("owner", "POST", path + "/members", { email: primary }, 201);
  const first = await invite();
  await call("other", "DELETE", path + "/members/" + first.membership, undefined, 404);
  await call("guest", "DELETE", path + "/members/" + first.membership);
  const second = await invite();
  await call("guest", "POST", path + "/accept/" + first.membership, undefined, 404);
  await call("guest", "POST", path + "/accept/" + second.membership);
  await call("owner", "PUT", path + "/consoles/tom", { origin: "wss://worker.example.org" });
  expect((await call("guest", "GET", path)).consoles).toEqual([]);
  await call("guest", "DELETE", path + "/members/" + second.membership);
  await invite();
  const server = env.PROJECTS.get(env.PROJECTS.idFromName(env.CLERK_ISSUER));
  await server.purge("user_owner", env.CLERK_ISSUER);
  expect((await call("guest")).projects).toEqual([]);
  await call("owner", "GET", "", undefined, 403);
  await runInDurableObject(server, (_, state) => {
    for (const table of ["projects", "members", "consoles"]) {
      expect(state.storage.sql.exec("SELECT * FROM " + table).toArray()).toEqual([]);
    }
  });
});

it("keeps browser access on the exact directory routes and Yoke origins", async () => {
  const path = "https://relay.test/api/projects/" + "a".repeat(32);
  const preflight = (origin: string, suffix: string) => worker.fetch(new Request(path + suffix, {
    method: "OPTIONS", headers: { origin, "access-control-request-method": "PUT" },
  }), settings);
  const app = "https://app.yoke.is";
  expect((await preflight(app, "")).headers.get("access-control-allow-methods")).toBe("GET, PUT, DELETE");
  expect((await preflight(app, "/members")).headers.get("access-control-allow-methods")).toBe("POST");
  expect((await preflight(app, "/consoles/ada/type")).headers.get("access-control-allow-origin")).toBeNull();
  expect((await preflight(app + ".evil.example", "")).headers.get("access-control-allow-origin")).toBeNull();
});

it.each([false, true])("account deletion clears invitations at the verified current address, previous visit = %s", async visited => {
  if (visited) await call("guest");
  primary = "updated@example.org";
  const { id } = await call("owner", "POST", "", project, 201);
  const path = "/" + id;
  await call("owner", "POST", path + "/members", { email: primary }, 201);
  await call("owner", "POST", path + "/members", { email: "other@example.org" }, 201);
  const removed = await worker.fetch(new Request("https://relay.test/api/account", {
    method: "DELETE", headers: { authorization: "Bearer " + tokens.get("guest") },
  }), { ...settings, ROOMS_RL: undefined });
  expect(removed.status, await removed.text()).toBe(204);
  expect((await call("owner", "GET", path)).members).toEqual([expect.objectContaining({ email: "other@example.org" })]);
});
