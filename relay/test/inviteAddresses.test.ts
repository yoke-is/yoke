// Which of a person's addresses can use an invite sent to them, in each place that asks: the project
// list, joining, and what a room keeps of a member's addresses.
import { env, runInDurableObject } from "cloudflare:test";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { addressInviteMail } from "../src/inviteEmail";
import { addresses, gone, mockClerk, person, project, type Msg, type Someone } from "./projectFixture";

const NEXT = "https://clerk.next.test";
const FIRST = env.CLERK_ISSUER;
/** Ada's own address, another one in each test: every test's projects stay on the one relay. */
let HOME = "";
let n = 0;
let nextKey: CryptoKey;
let two: Env;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  nextKey = pair.privateKey;
  two = { ...env, CLERK_ALT_ISSUER: NEXT, CLERK_ALT_AUDIENCE: "yoke-next", CLERK_ALT_SECRET_KEY: "sk_test_next_fake", CLERK_ALT_JWT_KEY: await exportSPKI(pair.publicKey) } as Env;
});
beforeEach(() => { mockClerk(); HOME = `ada${++n}@home.example`; });
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); gone.clear(); });

/** `who`, signed in with the second instance instead. */
const next = async ({ user }: Someone): Promise<Someone> => ({
  user,
  token: await new SignJWT({ client_id: "yoke-next" }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(user).setIssuer(NEXT).setIssuedAt().setExpirationTime("1h").sign(nextKey),
});
const holds = (who: Someone, email_address: string, strategy = "email_code", status = "verified") => {
  const verification = { status, strategy };
  addresses.set(who.user, [{ id: "more", email_address, verification }]);
};
/** What the fixture's Clerk gives everyone: a code-verified primary address. */
const primary = (who: Someone) => `${who.user}@example.com`;

/** A project on a relay whose CLERK_DOMAIN_ISSUERS is `issuers` until `set` changes it. */
async function open(issuers: string | undefined = FIRST) {
  const p = await project();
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
    return { status: res.status, body: (res.status === 204 ? null : await res.json()) as Msg };
  };
  const sql = <T>(query: string, ...args: string[]) => runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec(query, ...args).toArray() as T[]);
  return {
    ...p, set,
    /** In by a secret link, which asks nothing of their address. */
    byLink: (who: Someone) => p.join(who, "collaborator"),
    mine: async (who: Someone) => (await ask(who, "GET", "/api/projects")).body,
    join: (who: Someone) => ask(who, "POST", `/api/projects/${p.room}/join`, {}),
    leave: (who: Someone) => ask(who, "POST", `/api/projects/${p.room}/leave`, {}),
    tasks: (who: Someone) => ask(who, "GET", `/api/projects/${p.room}/tasks`),
    waiting: async () => (await p.api(p.host, "GET", "/invites")).body.invites.map((i: Msg) => i.email),
    stale: (who: Someone) => sql("UPDATE people SET checked = 0 WHERE id = ?", who.user),
    kept: async (who: Someone) => JSON.parse((await sql<{ addresses: string }>("SELECT addresses FROM people WHERE id = ?", who.user))[0].addresses),
  };
}

const cases: [string, { issuers?: string; second?: true; tag?: string; strategy?: string }][] = [
  ["a sign-in with the instance the setting doesn't name", { second: true }],
  ["the setting unset", { issuers: "" }],
  ["the setting misspelled", { issuers: "https://clerk.yoke.tset" }],
  ["the setting only part of the issuer", { issuers: "clerk.yoke.test" }],
  ["the setting a longer address", { issuers: `${FIRST}.example` }],
  ["the setting the start of the issuer", { issuers: FIRST.slice(0, -5) }],
  ["the setting true", { issuers: "true" }],
  ["the setting a wildcard", { issuers: "*" }],
  ["a provider's word", { strategy: "from_oauth_microsoft" }],
  ["another provider's word", { strategy: "from_oauth_github" }],
  ["an administrator's word", { strategy: "admin" }],
  ["an address that reaches no mailbox", { tag: "+clerk_test" }],
  ["the same in capitals", { tag: "+CLERK_TEST" }],
  ["a numbered test address", { tag: "+clerk_test2" }],
  ["a test tag after another", { tag: "+a+clerk_test2" }],
];

describe.each(cases)("an address with only %s", (_, { issuers = FIRST, second, tag = "", strategy }) => {
  const setUp = async () => {
    const address = HOME.replace("@", `${tag}@`);
    const p = await open(issuers);
    const first = await person("eve");
    holds(first, address, strategy);
    return { p, first, eve: second ? await next(first) : first, address: address.toLowerCase() };
  };

  it("neither lists nor takes the invite waiting for it", async () => {
    const { p, eve, address } = await setUp();
    await p.invite(address, "owner");
    expect((await p.mine(eve)).invites).toEqual([]);
    expect(await p.join(eve)).toEqual({ status: 403, body: { error: "not_invited" } });
    expect(await p.waiting()).toEqual([address]);
  });

  it("is named to its holder as one invites can't use, the same whether or not an invite waits", async () => {
    const { p, eve, address } = await setUp();
    const before = await p.mine(eve);
    expect(before.uncounted).toContain(address);
    await p.invite(address, "owner");
    expect(await p.mine(eve)).toEqual(before);
  });

  it("still ends the invite waiting for it when they are removed, so no other account of theirs gets in", async () => {
    const { p, first, eve, address } = await setUp();
    await p.byLink(first);
    await p.stale(first);
    expect((await p.tasks(eve)).status).toBe(200);
    await p.invite(address, "viewer");
    expect((await p.api(p.host, "DELETE", `/members/${first.user}`)).status).toBe(204);
    expect(await p.waiting()).toEqual([]);
    // Their other account, which does prove the address, finds no invite to take.
    const other = await person("eveother");
    holds(other, address.replace(/\+.*@/, "@"));
    expect(await p.join(other)).toEqual({ status: 403, body: { error: "not_invited" } });
  });

  it("still ends the invite waiting for it when they leave or delete their account", async () => {
    for (const end of ["leave", "delete"] as const) {
      const { p, first, eve, address } = await setUp();
      await p.byLink(first);
      await p.stale(first);
      expect((await p.tasks(eve)).status).toBe(200);
      await p.invite(address, "viewer");
      if (end === "leave") expect((await p.leave(first)).status).toBe(204);
      else await p.stub.forgetJoined(first.user);
      expect(await p.waiting(), end).toEqual([]);
    }
  });
});

it.each(["email_code", "email_link", "from_oauth_google"])("an address proven by %s lists and takes its invite, and nothing is said of it", async (strategy) => {
  const p = await open();
  const ada = await person("ada");
  holds(ada, HOME, strategy);
  await p.invite(HOME, "viewer");
  expect(await p.mine(ada)).toEqual({ projects: [], invites: [expect.objectContaining({ project: p.room, role: "viewer" })] });
  expect(await p.join(ada)).toMatchObject({ status: 201, body: { role: "viewer", admitted: true } });
  expect(await p.kept(ada)).toEqual([primary(ada), HOME]);
});

it("ends the invite to another address of theirs that doesn't count when they join, as it ends every invite to them", async () => {
  const p = await open();
  const ada = await person("ada");
  const other = HOME.replace("@", "+other@");
  addresses.set(ada.user, [
    { id: "home", email_address: HOME, verification: { status: "verified", strategy: "email_code" } as { status: string } },
    { id: "other", email_address: other, verification: { status: "verified", strategy: "from_oauth_microsoft" } as { status: string } },
  ]);
  await p.invite(other, "owner");
  await p.invite(HOME, "viewer");
  expect(await p.join(ada)).toMatchObject({ status: 201, body: { role: "viewer" } });
  expect(await p.waiting()).toEqual([]);
});

it("says nothing of an address Clerk hasn't verified at all", async () => {
  const p = await open();
  const ada = await person("ada");
  holds(ada, HOME, "email_code", "unverified");
  expect(await p.mine(ada)).toEqual({ projects: [], invites: [] });
});

it("keeps everyone already in, whatever becomes of how their address counts", async () => {
  const p = await open();
  const ada = await person("ada");
  holds(ada, HOME);
  await p.invite(HOME);
  expect((await p.join(ada)).status).toBe(201);
  const still = async (who: Someone) => {
    await p.stale(ada);
    expect((await p.tasks(who)).status).toBe(200);
    expect((await p.mine(who)).projects).toMatchObject([{ project: p.room, admitted: true }]);
  };
  await still(await next(ada));
  holds(ada, HOME, "from_oauth_microsoft");
  await still(ada);
  addresses.delete(ada.user);
  await still(ada);
  await p.set(undefined);
  await still(ada);
});

it("the invite email says what to do when the invite doesn't show", () => {
  const { text } = addressInviteMail({ inviter: "Sam Ortiz", project: "Site", role: "viewer", to: "ada@home.example", app: "https://app.yoke.test" });
  expect(text).toBe(
    "Sam Ortiz invited you to Site on Yoke as Viewer.\n\n" +
      "Sign up or log in with ada@home.example to join, in any browser:\nhttps://app.yoke.test\n\n" +
      "Only someone signed in with this address can use the invite.\n" +
      "If you can't see the invite there, ask whoever invited you for a secret link.\n" +
      "Not expecting this? You can ignore it.\n",
  );
});

it("lets someone whose address doesn't count in by a secret link", async () => {
  const p = await open("");
  const ada = await person("ada");
  await p.invite(primary(ada));
  expect((await p.join(ada)).status).toBe(403);
  await p.byLink(ada);
  expect((await p.tasks(ada)).status).toBe(200);
});
