// Which sign-ins and which addresses count for an email domain, in each place that asks: joining,
// the membership refresh and the project list.
import { env, runInDurableObject } from "cloudflare:test";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { verifiedDomains } from "../src/clerk";
import worker, { type Env } from "../src/index";
import { addresses, clerk, gone, mockClerk, person, project, type Msg, type Someone } from "./projectFixture";

const NEXT = "https://clerk.next.test";
const FIRST = env.CLERK_ISSUER;
let nextKey: CryptoKey;
let two: Env;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  nextKey = pair.privateKey;
  two = { ...env, CLERK_ALT_ISSUER: NEXT, CLERK_ALT_AUDIENCE: "yoke-next", CLERK_ALT_SECRET_KEY: "sk_test_next_fake", CLERK_ALT_JWT_KEY: await exportSPKI(pair.publicKey) } as Env;
});
beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); gone.clear(); });

/** `who`, signed in with the second instance instead. */
const next = async ({ user }: Someone): Promise<Someone> => ({
  user,
  token: await new SignJWT({ client_id: "yoke-next" }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(user).setIssuer(NEXT).setIssuedAt().setExpirationTime("1h").sign(nextKey),
});
const holds = (who: Someone, email_address: string) =>
  addresses.set(who.user, [{ id: "more", email_address, verification: { status: "verified", strategy: "email_code" } }]);

/** A project open to ibm.com on a relay whose CLERK_DOMAIN_ISSUERS is `issuers` until `set` changes it. */
async function open(issuers: string | undefined) {
  const p = await project();
  expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "viewer" })).status).toBe(201);
  let settings: Env;
  const set = async (value: string | undefined) => {
    settings = { ...two, CLERK_DOMAIN_ISSUERS: value } as Env;
    await runInDurableObject(p.stub, (room) => void ((room as unknown as { env: Env }).env = settings));
  };
  await set(issuers);
  const ask = async (who: Someone, method: string, path: string, body?: Msg) => {
    const res = await worker.fetch(new Request(`https://relay.test${path}`, {
      method, headers: { authorization: `Bearer ${who.token}`, "cf-connecting-ip": "198.51.100.7" }, ...(body && { body: JSON.stringify(body) }),
    }), settings);
    return { status: res.status, body: (await res.json()) as Msg };
  };
  const at = `/api/projects/${p.room}`;
  return {
    ...p, set,
    join: (who: Someone) => ask(who, "POST", `${at}/join`, { domain: "ibm.com" }),
    tasks: (who: Someone) => ask(who, "GET", `${at}/tasks`),
    offered: async (who: Someone) => (await ask(who, "GET", "/api/projects")).body.invites.some((i: Msg) => i.project === p.room),
    joined: async () => (await p.api(p.host, "GET", "/domains")).body.domains[0].joined,
    stale: (who: Someone) => runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", who.user)),
  };
}

describe("which instances' addresses count", () => {
  it.each([
    ["unset", undefined], ["empty", ""], ["misspelled", "https://clerk.yoke.tset"], ["only part of the issuer", "clerk.yoke.test"],
    ["a longer address", `${FIRST}.example`], ["everything", "*"], ["true", "true"],
  ])("none when the setting is %s, the first instance included", async (_, value) => {
    const p = await open(value);
    const ada = await person("ada");
    holds(ada, "ada@ibm.com");
    for (const who of [ada, await next(ada)]) {
      expect(await p.offered(who)).toBe(false);
      expect(await p.join(who)).toEqual({ status: 403, body: { error: "not_at_domain" } });
    }
  });

  it("only the one named: someone from the other neither lists nor joins the project", async () => {
    const p = await open(` ${FIRST}/ `);
    const eve = await person("eve"), ada = await person("ada");
    for (const who of [eve, ada]) holds(who, `${who.user}@ibm.com`);
    const other = await next(eve);
    expect(await p.offered(other)).toBe(false);
    expect((await p.join(other)).body).toEqual({ error: "not_at_domain" });
    expect(await p.offered(ada)).toBe(true);
    expect((await p.join(ada)).status).toBe(201);
  });

  it("both when both are named, and the second alone when only it is", async () => {
    const ada = await person("ada");
    holds(ada, "ada@ibm.com");
    expect((await (await open(`${FIRST}, ${NEXT}`)).join(await next(ada))).status).toBe(201);
    const p = await open(NEXT);
    expect((await p.join(ada)).status).toBe(403);
    expect((await p.join(await next(ada))).status).toBe(201);
  });
});

describe("the membership refresh", () => {
  const member = async () => {
    const p = await open(FIRST);
    const ada = await person("ada");
    holds(ada, "ada@ibm.com");
    expect((await p.join(ada)).status).toBe(201);
    return { p, ada };
  };

  it("neither lets in nor takes out someone on the word of an instance that doesn't count", async () => {
    const { p, ada } = await member();
    const other = await next(ada);
    await p.stale(ada);
    expect(await p.tasks(other)).toEqual({ status: 503, body: { error: "identity_unavailable" } });
    addresses.delete(ada.user);
    expect((await p.tasks(other)).status).toBe(503);
    gone.add(ada.user);
    expect((await p.tasks(other)).status).toBe(503);
    expect(await p.joined()).toBe(1);
    gone.clear();
    holds(ada, "ada@ibm.com");
    expect((await p.tasks(ada)).status).toBe(200);
  });

  it("takes no one out over an instance other than the one that let them in, even one that counts", async () => {
    const { p, ada } = await member();
    await p.set(`${FIRST} ${NEXT}`);
    gone.add(ada.user);
    expect((await p.tasks(await next(ada))).status).toBe(503);
    expect(await p.joined()).toBe(1);
  });

  it("takes no one out while the setting is missing, and they are back in once it returns", async () => {
    const { p, ada } = await member();
    await p.set(undefined);
    await p.stale(ada);
    expect((await p.tasks(ada)).status).toBe(503);
    expect(await p.joined()).toBe(1);
    await p.set(FIRST);
    expect((await p.tasks(ada)).status).toBe(200);
  });

  it("takes no one out over a failed lookup, and does once their own instance says the address is gone", async () => {
    const { p, ada } = await member();
    await p.stale(ada);
    clerk.answers = 0;
    expect((await p.tasks(ada)).status).toBe(503);
    expect(await p.joined()).toBe(1);
    clerk.answers = Infinity;
    addresses.delete(ada.user);
    expect((await p.tasks(ada)).body).toEqual({ error: "not_member" });
    expect(await p.joined()).toBe(0);
  });

  it("no longer counts an address that reaches no mailbox", async () => {
    const { p, ada } = await member();
    holds(ada, "ada+clerk_test@ibm.com");
    await p.stale(ada);
    expect((await p.tasks(ada)).body).toEqual({ error: "not_member" });
  });
});

it.each(["eve+clerk_test@ibm.com", "eve+CLERK_Test@IBM.com", "eve+a+clerk_test2@ibm.com", "\"+clerk_test@x\"@ibm.com", "eve+clerk_te\u017ft@ibm.com"])(
  "never counts %s, from an instance that counts", async (address) => {
    const p = await open(`${FIRST} ${NEXT}`);
    const eve = await person("eve");
    holds(eve, address);
    for (const who of [eve, await next(eve)]) {
      expect(await p.offered(who)).toBe(false);
      expect((await p.join(who)).body).toEqual({ error: "not_at_domain" });
    }
  });

it("still counts ordinary addresses, tagged ones too", () => {
  const address = (email_address: string) => ({ id: "a", email_address, verification: { status: "verified", strategy: "email_code" } });
  expect(verifiedDomains(["ada+work@ibm.com", "clerk_test@acme.example", "ada@clerk-test.example"].map(address))).toEqual(["ibm.com", "acme.example", "clerk-test.example"]);
});
