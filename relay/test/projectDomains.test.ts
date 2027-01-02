import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addresses, banned, call, clerk, gone, mockClerk, person, project, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); gone.clear(); banned.clear(); });

const list = async (who: Someone) => (await call(who, "GET", "/api/projects")).body;
/** Other tests' projects open to the same domain list too; only `room`'s line counts here. */
const offers = async (who: Someone, room: string) => (await list(who)).invites.filter((i: { project: string }) => i.project === room);
/** Gives `who` one more address, verified by `strategy` (null: not verified). */
const at = (who: Someone, email_address: string, strategy: string | null) =>
  addresses.set(who.user, [{ id: "more", email_address, verification: strategy === null ? { status: "unverified", strategy: "email_code" } : { status: "verified", strategy } }]);

async function openTo(domain = "ibm.com", role = "collaborator") {
  const p = await project();
  await p.api(p.host, "PATCH", "/name", { name: "Garden" });
  const added = await p.api(p.host, "POST", "/domains", { domain, role });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  return p;
}

it("lets someone with a code-verified address at the domain list and join it at its role, with no Admit", async () => {
  const p = await openTo("ibm.com", "viewer");
  const ada = await person("ada");
  at(ada, "ada@ibm.com", "email_code");
  expect(await offers(ada, p.room)).toEqual([{ project: p.room, name: "Garden", role: "viewer", host: p.host.user.slice(5), domain: "ibm.com" }]);
  expect((await p.api(ada, "GET", "/tasks")).status).toBe(403);
  expect((await p.api(ada, "POST", "/join", { domain: "ibm.com" })).body).toMatchObject({ member: ada.user, role: "viewer", admitted: true });
  expect((await p.api(ada, "GET", "/tasks")).status).toBe(200);
  expect((await list(ada)).projects).toEqual([{ project: p.room, name: "Garden", role: "viewer", admitted: true, membership: expect.stringMatching(/^[0-9a-f]{32}$/), host: p.host.user.slice(5) }]);
  expect(await offers(ada, p.room)).toEqual([]);
  expect((await p.api(p.host, "GET", "/domains")).body).toEqual({ domains: [{ domain: "ibm.com", role: "viewer", created: expect.any(Number), joined: 1 }] });
  // A link or Google's sign-in proves the mailbox too.
  for (const strategy of ["email_link", "from_oauth_google"]) {
    const bo = await person("bo");
    at(bo, "bo@ibm.com", strategy);
    expect((await p.api(bo, "POST", "/join", { domain: "ibm.com" })).status, strategy).toBe(201);
  }
});

it("refuses everyone without a mailbox proven at exactly that domain", async () => {
  const p = await openTo();
  const cases: [string, string, string | null][] = [
    ["unverified", "eve@ibm.com", null],
    ["subdomain", "eve@eng.ibm.com", "email_code"],
    ["suffix", "eve@ibm.com.evil.test", "email_code"],
    ["shorter", "eve@ibm.co", "email_code"],
    ["another domain", "eve@example.org", "email_code"],
    ["Microsoft's word alone", "eve@ibm.com", "oauth_microsoft"],
  ];
  for (const [why, address, strategy] of cases) {
    const eve = await person("eve");
    at(eve, address, strategy);
    expect((await p.api(eve, "POST", "/join", { domain: "ibm.com" })).body, why).toEqual({ error: "not_at_domain" });
    expect(await offers(eve, p.room), why).toEqual([]);
  }
  const ban = await person("ban");
  at(ban, "ban@ibm.com", "email_code");
  banned.add(ban.user);
  expect((await p.api(ban, "POST", "/join", { domain: "ibm.com" })).body).toEqual({ error: "not_at_domain" });
  // A domain the project isn't open to lets no one in, whoever they are.
  const ada = await person("ada");
  at(ada, "ada@acme.example", "email_code");
  expect((await p.api(ada, "POST", "/join", { domain: "acme.example" })).body).toEqual({ error: "not_invited" });
});

it("leaves a member who comes through the domain at their own role, and a removed one waiting for Admit", async () => {
  const p = await openTo("ibm.com", "viewer");
  const own = await p.member("own", "owner");
  at(own, "own@ibm.com", "email_code");
  expect((await p.api(own, "POST", "/join", { domain: "ibm.com" })).body).toMatchObject({ role: "owner", admitted: true, already: true });
  expect((await p.api(p.host, "GET", "/domains")).body.domains[0].joined).toBe(0);
  const ada = await person("ada");
  at(ada, "ada@ibm.com", "email_code");
  await p.api(ada, "POST", "/join", { domain: "ibm.com" });
  expect((await p.api(p.host, "DELETE", `/members/${ada.user}`)).status).toBe(204);
  expect((await p.api(ada, "POST", "/join", { domain: "ibm.com" })).body).toMatchObject({ role: "viewer", admitted: false });
  expect((await p.api(ada, "GET", "/tasks")).status).toBe(403);
});

it("keeps the device chain of a member whose address at the domain lapsed, and ends it when the domain goes", async () => {
  const p = await openTo();
  const ada = await person("ada");
  at(ada, "ada@ibm.com", "email_code");
  await p.api(ada, "POST", "/join", { domain: "ibm.com" });
  const row = { member: ada.user, device: `dev${"0".repeat(19)}`, statement: "T".repeat(300), signature: "G".repeat(86), signer: "S".repeat(22), revoked: null };
  expect((await p.rooms("PUT", "/chain", { rows: [row] })).status).toBe(204);
  const chain = () => runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec("SELECT count(*) AS c FROM device_chain").one().c);
  at(ada, "ada@ibm.com", null);
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", ada.user));
  expect((await p.api(ada, "GET", "/tasks")).body).toEqual({ error: "not_member" });
  expect(await chain()).toBe(1);
  // Verified again, she is back with it; the domain's removal ends it.
  at(ada, "ada@ibm.com", "email_code");
  await p.api(ada, "POST", "/join", { domain: "ibm.com" });
  expect(await chain()).toBe(1);
  await p.api(p.host, "DELETE", "/domains/ibm.com");
  expect(await chain()).toBe(0);
});

it("removing a domain ends the chains kept for those it let in who are gone, not for one who came back another way", async () => {
  const p = await openTo();
  const [ada, bo, cy, dee, eli] = [await person("ada"), await person("bo"), await person("cy"), await person("dee"), await person("eli")];
  await p.join(dee, "collaborator");
  for (const who of [ada, bo, cy, eli]) {
    at(who, `${who.user}@ibm.com`, "email_code");
    await p.api(who, "POST", "/join", { domain: "ibm.com" });
  }
  for (const who of [ada, bo, cy, dee, eli]) {
    const row = { member: who.user, device: `dev${"0".repeat(19)}`, statement: "T".repeat(300), signature: "G".repeat(86), signer: "S".repeat(22), revoked: null };
    expect((await p.rooms("PUT", "/chain", { rows: [row] })).status).toBe(204);
    expect((await call(who, "PUT", `/api/rooms/${p.room}/chain`, { rows: [{ ...row, revoked: "R".repeat(200) }] })).status).toBe(204);
  }
  const held = (table: string) => runInDurableObject(p.stub, (_, ctx) =>
    ctx.storage.sql.exec<{ member: string }>(`SELECT member FROM ${table} ORDER BY member`).toArray().map((r) => r.member));
  // Ada's address lapses, Bo and Cy leave, and so does Dee, whom the domain never let in.
  at(ada, `${ada.user}@ibm.com`, null);
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", ada.user));
  expect((await p.api(ada, "GET", "/tasks")).body).toEqual({ error: "not_member" });
  for (const who of [bo, cy, dee, eli]) expect((await p.api(who, "POST", "/leave")).status).toBe(204);
  for (const who of [cy, eli]) await p.join(who, "collaborator");
  // Eli leaves again, this time as someone an invite let in.
  expect((await p.api(eli, "POST", "/leave")).status).toBe(204);
  expect(await held("device_chain")).toEqual([ada, bo, cy, dee, eli].map((w) => w.user).sort());
  expect((await p.api(p.host, "DELETE", "/domains/ibm.com")).body, "only members are taken out").toEqual({ domain: "ibm.com", removed: [] });
  for (const table of ["device_chain", "chain_revocations"]) expect(await held(table), table).toEqual([cy, dee, eli].map((w) => w.user).sort());
});

it("normalizes a domain on entry, refuses free mail and caps the list", async () => {
  const p = await project();
  expect((await p.api(p.host, "POST", "/domains", { domain: "IBM.com ", role: "viewer" })).body).toMatchObject({ domain: "ibm.com", role: "viewer" });
  expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "viewer" })).status).toBe(200);
  expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "owner" })).body).toEqual({ error: "domain_exists" });
  for (const [domain, why] of [["gmail.com", "free_domain"], ["localhost", "bad_domain"], ["a@b.com", "bad_domain"], ["10.0.0.1", "bad_domain"]]) {
    expect((await p.api(p.host, "POST", "/domains", { domain })).body, domain).toEqual({ error: why });
  }
  expect((await p.api(p.host, "POST", "/domains", { domain: "acme.example", role: "boss" })).body).toEqual({ error: "bad_role" });
  for (let i = 1; i < 10; i++) expect((await p.api(p.host, "POST", "/domains", { domain: `d${i}.example` })).status).toBe(201);
  expect((await p.api(p.host, "POST", "/domains", { domain: "one-more.example" })).body).toEqual({ error: "too_many_domains" });
  const ada = await p.member("ada", "owner");
  expect((await p.api(ada, "POST", "/domains", { domain: "acme.example" })).body).toEqual({ error: "host_only" });
  const local = await project({ moved: false });
  expect((await local.api(local.host, "POST", "/domains", { domain: "ibm.com" })).body).toEqual({ error: "tasks_not_here" });
});

it("removing the domain stops joins, drops it from lists and takes out only those it let in", async () => {
  const p = await openTo();
  const [ada, bo, cy] = [await person("ada"), await person("bo"), await person("cy")];
  at(ada, "ada@ibm.com", "email_code");
  at(cy, "cy@ibm.com", "email_code");
  await p.api(ada, "POST", "/join", { domain: "ibm.com" });
  await p.join(bo, "collaborator");
  at(bo, "bo@ibm.com", "email_code");
  expect((await p.api(p.host, "DELETE", "/domains/ibm.com")).body).toEqual({ domain: "ibm.com", removed: [ada.user] });
  expect((await p.api(ada, "GET", "/tasks")).status).toBe(403);
  expect((await p.api(bo, "GET", "/tasks")).status).toBe(200);
  expect(await offers(cy, p.room)).toEqual([]);
  expect((await p.api(cy, "POST", "/join", { domain: "ibm.com" })).body).toEqual({ error: "not_invited" });
  expect((await p.api(p.host, "DELETE", "/domains/ibm.com")).body).toEqual({ error: "no_domain" });
  const kinds = (await p.api(p.host, "GET", "/events")).body.events.filter((e: { kind: string }) => e.kind === "domain").map((e: { data: unknown }) => e.data);
  expect(kinds).toEqual([{ role: "collaborator" }, { role: null, removed: 1 }]);
  // Added back, it lets them in only to wait for the creator's Admit.
  await p.api(p.host, "POST", "/domains", { domain: "ibm.com" });
  expect((await p.api(ada, "POST", "/join", { domain: "ibm.com" })).body).toMatchObject({ admitted: false });
});

it("takes out a member whose verified address at the domain is gone, at the next check, and keeps them while Clerk can't say", async () => {
  const p = await openTo();
  const ada = await person("ada");
  at(ada, "ada@ibm.com", "email_code");
  await p.api(ada, "POST", "/join", { domain: "ibm.com" });
  const stale = () => runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", ada.user));
  addresses.delete(ada.user);
  await stale();
  clerk.answers = 0;
  expect((await p.api(ada, "GET", "/tasks")).status).toBe(503);
  clerk.answers = Infinity;
  at(ada, "ada@ibm.com", "email_code");
  await stale();
  expect((await p.api(ada, "GET", "/tasks")).status).toBe(200);
  at(ada, "ada@ibm.com", null);
  await stale();
  expect((await p.api(ada, "GET", "/tasks")).body).toEqual({ error: "not_member" });
  expect((await p.api(p.host, "GET", "/domains")).body.domains[0].joined).toBe(0);
  const left = await runInDurableObject(p.stub, (_, ctx) =>
    ctx.storage.sql.exec<{ frame: string }>("SELECT frame FROM frames ORDER BY seq").toArray().map((r) => JSON.parse(r.frame)).filter((f) => f.left),
  );
  expect(left).toEqual([expect.objectContaining({ from: "relay", type: "member", member: ada.user, left: true, left_domain: "ibm.com" })]);
});

it("tells the host's app each person a domain's removal took out, so People drops them", async () => {
  const p = await openTo();
  const [ada, bo] = [await person("ada"), await person("bo")];
  at(ada, "ada@ibm.com", "email_code");
  await p.api(ada, "POST", "/join", { domain: "ibm.com" });
  await p.join(bo, "collaborator");
  await p.api(p.host, "DELETE", "/domains/ibm.com");
  const left = await runInDurableObject(p.stub, (_, ctx) =>
    ctx.storage.sql.exec<{ frame: string }>("SELECT frame FROM frames ORDER BY seq").toArray().map((r) => JSON.parse(r.frame)).filter((f) => f.left),
  );
  expect(left).toEqual([expect.objectContaining({ from: "relay", type: "member", member: ada.user, left: true, taken_out: true })]);
  expect(left[0].left_domain).toBeUndefined();
});

it("keeps the record of how a domain's member went when they come back and leave", async () => {
  for (const how of ["closed", "lapsed"]) {
    for (const leaves of ["while waiting", "once let in", "removed by the host"]) {
      const p = await openTo();
      const ada = await person("ada");
      at(ada, "ada@ibm.com", "email_code");
      await p.api(ada, "POST", "/join", { domain: "ibm.com" });
      if (how === "closed") await p.api(p.host, "DELETE", "/domains/ibm.com");
      else {
        at(ada, "ada@ibm.com", null);
        await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", ada.user));
        expect((await p.api(ada, "GET", "/tasks")).status).toBe(403);
      }
      await p.join(ada, "viewer", leaves !== "while waiting");
      if (leaves === "while waiting") expect((await call(ada, "POST", `/api/rooms/${p.room}/leave`)).status).toBe(204);
      else if (leaves === "once let in") expect((await p.api(ada, "POST", "/leave", {})).status).toBe(204);
      else expect((await p.api(p.host, "DELETE", `/members/${ada.user}`)).status).toBe(204);
      const about = await runInDurableObject(p.stub, (_, ctx) =>
        ctx.storage.sql.exec<{ frame: string }>("SELECT frame FROM frames ORDER BY seq").toArray().map((r) => JSON.parse(r.frame)).filter((f) => f.member === ada.user),
      );
      expect(about[0], `${how}, ${leaves}`).toMatchObject({ left: true, ...(how === "closed" ? { taken_out: true } : { left_domain: "ibm.com" }) });
      // Nothing else about them stays, their coming back included.
      expect(about.every((f) => f.left), `${how}, ${leaves}`).toBe(true);
    }
  }
});
