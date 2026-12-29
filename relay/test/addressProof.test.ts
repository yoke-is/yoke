// Someone whose address Clerk took on GitHub's word proves it by a code emailed there, and then the
// invites sent to it reach them. Clerk's part is a stand-in that does as its API says: a right code
// leaves an address that was already verified as it was.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CODE_MS, CODE_TRIES, CODES_PER_DAY } from "../src/addressProof";
import { profile } from "../src/clerk";
import { whoami } from "../src/identity";
import type { Env } from "../src/index";
import { addresses, banned, call, clerk, gone, mockClerk, person, project, type Someone } from "./projectFixture";

const CODE = "/api/account/addresses/code", PROVE = "/api/account/addresses/prove";
/** The codes Clerk sent: by verification id, where to, and how it stands. */
const sent = new Map<string, { id: string; code: string; status: string }>();
let n = 0;
let HOME = "";
/** What Clerk's code calls answer instead, while set. */
let down: number | null = null;

beforeEach(() => {
  mockClerk();
  HOME = `sam${++n}@home.example`;
  const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const step = url.pathname.match(/^\/v1\/email_addresses\/([^/]+)\/(prepare|attempt)_verification$/);
    if (!step) return answer(input, init);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${(env as unknown as Env).CLERK_SECRET_KEY}`);
    if (down) return Response.json({}, { status: down });
    if (step[2] === "prepare") {
      const id = `ver_${++n}`;
      sent.set(id, { id: step[1], code: String(100000 + n), status: "unverified" });
      return Response.json({ object: "verification", id, status: "unverified", strategy: "email_code" });
    }
    const { verification_id, code } = JSON.parse(String(init?.body)) as { verification_id: string; code: string };
    const v = sent.get(verification_id);
    if (!v || v.id !== step[1]) return Response.json({ errors: [{ code: "resource_not_found" }] }, { status: 404 });
    if (v.status === "verified") return Response.json({ errors: [{ code: "verification_already_verified" }] }, { status: 400 });
    if (v.code === code) v.status = "verified";
    return Response.json({ object: "verification", id: verification_id, status: v.status, strategy: "email_code" });
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); addresses.clear(); gone.clear(); banned.clear(); sent.clear(); down = null; });

const holds = (who: Someone, email_address: string, strategy = "from_oauth_github", id = `idn_${who.user}`, status = "verified") =>
  void addresses.set(who.user, [{ id, email_address, verification: { status, strategy } }]);
const mine = async (who: Someone) => (await call(who, "GET", "/api/projects")).body;
const join = (who: Someone, room: string, body = {}) => call(who, "POST", `/api/projects/${room}/join`, body);
const send = (who: Someone, address: string) => call(who, "POST", CODE, { address });
const prove = (who: Someone, address: string, code: string) => call(who, "POST", PROVE, { address, code });
/** The code in the newest email. */
const mailed = () => [...sent.values()].at(-1)!.code;
const wrong = () => (mailed() === "999999" ? "999998" : "999999");
const directory = (who: Someone) => env.DIRECTORY.get(env.DIRECTORY.idFromName(who.user));

/** Eve, in through GitHub alone, invited at that address. */
async function setUp(strategy?: string) {
  const p = await project();
  const eve = await person("eve");
  holds(eve, HOME, strategy);
  await p.invite(HOME, "viewer");
  return { p, eve };
}
const proved = async (who: Someone, address = HOME) => {
  expect(await send(who, address)).toEqual({ status: 200, body: { sent: true } });
  expect(await prove(who, address, mailed())).toEqual({ status: 200, body: { proved: true } });
};

it("lists and lets them take the invite once they type the code, and never on GitHub's word alone", async () => {
  const { p, eve } = await setUp();
  expect(await mine(eve)).toMatchObject({ invites: [], uncounted: [HOME], provable: [HOME] });
  expect((await join(eve, p.room)).status).toBe(403);
  expect(await send(eve, HOME)).toEqual({ status: 200, body: { sent: true } });
  // A code on its way proves nothing yet.
  expect((await mine(eve)).invites).toEqual([]);
  expect((await join(eve, p.room)).status).toBe(403);
  expect(await prove(eve, HOME, mailed())).toEqual({ status: 200, body: { proved: true } });
  const after = await mine(eve);
  expect(after.invites).toMatchObject([{ project: p.room, role: "viewer" }]);
  expect(after).not.toHaveProperty("uncounted");
  expect(after).not.toHaveProperty("provable");
  expect(await join(eve, p.room)).toMatchObject({ status: 201, body: { role: "viewer", admitted: true } });
});

it("offers the code the same whether or not an invite waits", async () => {
  const eve = await person("eve");
  holds(eve, HOME);
  const before = await mine(eve);
  expect(before.provable).toEqual([HOME]);
  await (await project()).invite(HOME);
  expect(await mine(eve)).toEqual(before);
});

it("takes the address however it is written, and answers as proved when it already is", async () => {
  const { eve } = await setUp();
  await proved(eve, ` ${HOME.toUpperCase()} `);
  const asked = sent.size;
  expect(await send(eve, HOME)).toEqual({ status: 200, body: { proved: true } });
  expect(await prove(eve, HOME, "000000")).toEqual({ status: 200, body: { proved: true } });
  expect(sent.size).toBe(asked);
});

it("refuses a wrong code, and one that isn't six digits without asking Clerk", async () => {
  const { eve } = await setUp();
  await send(eve, HOME);
  const right = mailed();
  expect(await prove(eve, HOME, wrong())).toEqual({ status: 400, body: { error: "wrong_code" } });
  const asked = clerk.asked;
  for (const code of ["", "12345", "1234567", "12345a", " 12345", null, 123456, [right]]) {
    expect(await call(eve, "POST", PROVE, { address: HOME, code }), JSON.stringify(code)).toEqual({ status: 400, body: { error: "wrong_code" } });
  }
  expect(clerk.asked).toBe(asked);
  expect((await mine(eve)).invites).toEqual([]);
  expect((await prove(eve, HOME, right)).status).toBe(200);
});

it(`ends a code after ${CODE_TRIES} tries, also tried at once, so the right one no longer works`, async () => {
  const { eve } = await setUp();
  await send(eve, HOME);
  const tries = await Promise.all(Array.from({ length: CODE_TRIES + 1 }, () => prove(eve, HOME, wrong())));
  expect(tries.map((t) => t.body.error).sort()).toEqual(["code_expired", ...Array(CODE_TRIES).fill("wrong_code")]);
  expect(await prove(eve, HOME, mailed())).toEqual({ status: 410, body: { error: "code_expired" } });
  expect((await mine(eve)).invites).toEqual([]);
});

it("ends a code after ten minutes, and when a newer one is sent", async () => {
  const { eve } = await setUp();
  await send(eve, HOME);
  const first = mailed();
  await send(eve, HOME);
  expect((await prove(eve, HOME, first)).status).toBe(400);
  await runInDurableObject(directory(eve), (_, ctx) => void ctx.storage.sql.exec("UPDATE address_codes SET sent = sent - ?", CODE_MS));
  expect(await prove(eve, HOME, mailed())).toEqual({ status: 410, body: { error: "code_expired" } });
});

it(`sends one person ${CODES_PER_DAY} codes a day, whichever addresses they are for`, async () => {
  const { eve } = await setUp();
  const more = Array.from({ length: CODES_PER_DAY }, (_, i) => `more${i}.${HOME}`);
  addresses.set(eve.user, [HOME, ...more].map((email_address, i) => ({ id: `idn_${i}`, email_address, verification: { status: "verified", strategy: "from_oauth_github" } })));
  for (const a of more) expect((await send(eve, a)).status).toBe(200);
  expect(await send(eve, HOME)).toEqual({ status: 429, body: { error: "too_many_codes" } });
  expect(sent.size).toBe(CODES_PER_DAY);
  await runInDurableObject(directory(eve), (_, ctx) => void ctx.storage.sql.exec("UPDATE address_code_sends SET at = at - 86400000"));
  expect((await send(eve, HOME)).status).toBe(200);
});

it("sends nothing to an address that isn't on the caller's own account, or that no code can help", async () => {
  const { p, eve } = await setUp();
  const mallory = await person("mallory");
  holds(mallory, `mallory.${HOME}`);
  for (const address of [HOME, "", "nobody", null, 7, [HOME], { a: 1 }, HOME.replace("s", "\u017f")]) {
    expect(await call(mallory, "POST", CODE, { address }), JSON.stringify(address)).toEqual({ status: 404, body: { error: "no_address" } });
  }
  // Clerk's own word is what makes it theirs: an address they only typed there isn't verified.
  for (const [strategy, status, address] of [["email_code", "unverified", HOME], ["from_oauth_github", "unverified", HOME], ["from_oauth_github", "verified", HOME.replace("@", "+clerk_test@")]]) {
    const typed = await person("typed");
    holds(typed, address, strategy, undefined, status);
    expect((await send(typed, address)).status, `${strategy} ${status} ${address}`).toBe(404);
  }
  expect(sent.size).toBe(0);
  // Nor does another person's code work for them.
  holds(mallory, HOME, "email_code", undefined, "unverified");
  await send(eve, HOME);
  expect((await prove(mallory, HOME, mailed())).status).toBe(404);
  expect((await join(mallory, p.room)).status).toBe(403);
});

it("asks for a sign-in, and lets a banned or deleted account send nothing", async () => {
  const { eve } = await setUp();
  for (const path of [CODE, PROVE]) {
    expect((await call(null, "POST", path, { address: HOME, code: "123456" })).status).toBe(401);
    expect((await call(eve, "GET", path)).status).toBe(405);
  }
  banned.add(eve.user);
  expect((await send(eve, HOME)).status).toBe(404);
  banned.clear();
  gone.add(eve.user);
  expect((await send(eve, HOME)).status).toBe(404);
  expect(sent.size).toBe(0);
});

it("counts for that address only as it is on the account now: not taken off, added again, unverified, or changed", async () => {
  const { p, eve } = await setUp();
  await proved(eve);
  const invited = async () => (await mine(eve)).invites.length;
  expect(await invited()).toBe(1);
  // The same address added again has another id, so it needs a code again.
  holds(eve, HOME, "from_oauth_github", "idn_again");
  expect(await mine(eve)).toMatchObject({ invites: [], provable: [HOME] });
  expect((await join(eve, p.room)).status).toBe(403);
  holds(eve, HOME, "from_oauth_github", undefined, "unverified");
  expect(await invited()).toBe(0);
  holds(eve, `other.${HOME}`);
  expect(await invited()).toBe(0);
  expect((await join(eve, p.room)).status).toBe(403);
  addresses.delete(eve.user);
  expect(await invited()).toBe(0);
  holds(eve, HOME);
  expect(await invited()).toBe(1);
});

it("belongs to the account that typed the code: another with the same address and id gets nothing", async () => {
  const { p, eve } = await setUp();
  await proved(eve);
  const other = await person("other");
  holds(other, HOME, "from_oauth_github", `idn_${eve.user}`);
  expect((await mine(other)).invites).toEqual([]);
  expect((await join(other, p.room)).status).toBe(403);
});

it("counts for invites alone: not for a domain, nor for who the account is said to be", async () => {
  const p = await project();
  const eve = await person("eve");
  const domain = `acme${n}.example`, address = `eve@${domain}`;
  holds(eve, address);
  expect((await p.api(p.host, "POST", "/domains", { domain, role: "viewer" })).status).toBe(201);
  await proved(eve, address);
  expect((await mine(eve)).invites).toEqual([]);
  expect((await join(eve, p.room, { domain })).status).toBe(403);
  expect((await profile(env, eve.user, env.CLERK_ISSUER))?.verified).not.toContain(address);
  const said = await whoami(env, eve.token, { profile: true });
  expect(said.ok && said.signed.emails).not.toContain(address);
});

it("proves nothing in an instance whose addresses don't count", async () => {
  const { eve } = await setUp();
  await proved(eve);
  const { inviteProfile, provableAddress } = await import("../src/clerk");
  const off = { ...env, CLERK_DOMAIN_ISSUERS: "" };
  expect((await inviteProfile(off, eve.user, env.CLERK_ISSUER))?.verified).toEqual([]);
  expect(await provableAddress(off, eve.user, env.CLERK_ISSUER!, HOME)).toBeNull();
});

it("says to try again when Clerk can't be asked, and keeps no code it didn't send", async () => {
  const { eve } = await setUp();
  // More often than a day's codes: one that wasn't sent isn't counted.
  for (const status of [500, 429, 403, 500, 502, 422]) {
    down = status;
    expect(await send(eve, HOME), String(status)).toEqual({ status: 503, body: { error: "identity_unavailable" } });
  }
  expect((await prove(eve, HOME, "123456")).status).toBe(410);
  down = null;
  await send(eve, HOME);
  down = 500;
  expect((await prove(eve, HOME, mailed())).status).toBe(503);
  down = null;
  expect((await prove(eve, HOME, mailed())).status).toBe(200);
});

it("refuses rather than guess when the proofs can't be read", async () => {
  const { p, eve } = await setUp();
  await proved(eve);
  await runInDurableObject(directory(eve), (_, ctx) => void ctx.storage.sql.exec("ALTER TABLE address_proofs RENAME TO away"));
  expect((await mine(eve))).toEqual({ error: "identity_unavailable" });
  expect((await join(eve, p.room)).status).toBe(503);
  await runInDurableObject(directory(eve), (_, ctx) => void ctx.storage.sql.exec("ALTER TABLE away RENAME TO address_proofs"));
});

it("goes with the account when it is deleted, and nothing is kept after", async () => {
  const { eve } = await setUp();
  await proved(eve);
  await send(eve, HOME);
  expect(await directory(eve).tryMarkDeleted()).toBe(true);
  expect(await directory(eve).addressProofs(env.CLERK_ISSUER!)).toEqual([]);
  expect((await send(eve, HOME)).body).toEqual({ error: "too_many_codes" });
  await directory(eve).keepAddressCode({ issuer: env.CLERK_ISSUER!, id: "x", address: HOME }, "ver_x");
  expect(await directory(eve).tryAddressCode({ issuer: env.CLERK_ISSUER!, id: "x", address: HOME })).toBeNull();
});

it.each(["leave", "account"])("ends a newer invite to the address once whoever joined by a code goes (%s)", async (how) => {
  const { p, eve } = await setUp();
  await proved(eve);
  expect((await join(eve, p.room)).status).toBe(201);
  expect((await p.invite(HOME)).status).toBe(201);
  const waiting = () => runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec("SELECT address FROM address_invites").toArray());
  expect(await waiting()).toEqual([{ address: HOME }]);
  if (how === "leave") expect((await p.api(eve, "POST", "/leave")).status).toBe(204);
  else await p.stub.forgetJoined(eve.user);
  expect(await waiting()).toEqual([]);
});
