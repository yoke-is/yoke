// A local stand-in for Clerk, so the relay and the Yoke app can run end to end
// on one Mac without a Clerk instance:
//
//   node scripts/fake-clerk.mjs <dir> [port] [browser-origin]
//
// It makes an RSA keypair, serves the Backend API routes the relay asks
// (GET /v1/organizations/<org>/memberships?user_id=, and GET and PATCH /v1/users/<id>, for a name), and writes:
//   <dir>/relay.env  the relay's Clerk settings, for `npx wrangler dev --env-file <dir>/relay.env`
//   <dir>/app.env    YOKE_TEST_ORG and an access token for a host and a guest in that org
//   <dir>/host.json, <dir>/visitor.json  {token, org, exp} for the host and for a person on
//                    another team (org_fake_other), for checks that need two teams
//   <dir>/browser.json  optional local browser-session tokens for the guest, the visitor and a person with no name,
//                      with azp set to browser-origin
// Then it keeps serving until stopped. Nothing it makes is a real secret.
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { SignJWT, decodeJwt, importPKCS8 } from "jose";

const [dir, port = "8799", browserOrigin] = process.argv.slice(2);
if (!dir) {
  console.error("usage: node scripts/fake-clerk.mjs <dir> [port] [browser-origin]");
  process.exit(2);
}

const ISSUER = "https://fake-clerk.test";
const AUDIENCE = "fake_client";
const ORG = "org_fake";
const OTHER_ORG = "org_fake_other";
const SECRET = "sk_test_fake";
const PEOPLE = {
  user_host: { first_name: "Hana", last_name: "Host", identifier: "hana@example.com", role: "org:admin" },
  user_guest: { first_name: "Gus", last_name: "Guest", identifier: "gus@example.com", role: "org:member" },
  user_visitor: { first_name: "Vera", last_name: "Visitor", identifier: "vera@example.com", role: "org:admin", org: OTHER_ORG },
  // No name until a check gives them one.
  user_nameless: { first_name: null, last_name: null, identifier: "nora@example.com", role: "org:admin", org: OTHER_ORG },
};
// Own keys only: an id such as "constructor" is nobody.
const person = (user) => (Object.hasOwn(PEOPLE, user) ? PEOPLE[user] : undefined);
const orgOf = (user) => person(user)?.org ?? ORG;

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = publicKey.export({ type: "spki", format: "pem" });
const key = await importPKCS8(privateKey.export({ type: "pkcs8", format: "pem" }), "RS256");
const token = (user) =>
  new SignJWT({ org_id: orgOf(user), client_id: AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(user)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(key);

const session = (user) =>
  new SignJWT({ azp: browserOrigin, sid: "sess_" + user })
    .setProtectedHeader({ alg: "RS256" })
    .setSubject(user)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key);

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const m = url.pathname.match(/^\/v1\/organizations\/([^/]+)\/memberships$/);
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${SECRET}`) return send(401, { errors: [{ code: "unauthorized" }] });
  const u = url.pathname.match(/^\/v1\/users\/([^/]+)$/);
  if (u) {
    const id = u[1];
    const p = person(id);
    console.log(`profile ${id}: ${p ? "found" : "not found"}`);
    if (!p) return send(404, { errors: [{ code: "resource_not_found" }] });
    if (req.method === "PATCH") {
      let sent = "";
      for await (const part of req) sent += part;
      const { first_name, last_name } = JSON.parse(sent);
      Object.assign(p, { first_name, last_name });
    }
    const email = { id: `idn_${id}`, email_address: p.identifier, verification: { status: "verified", strategy: "email_code" } };
    return send(200, { id, first_name: p.first_name, last_name: p.last_name, primary_email_address_id: email.id, email_addresses: [email] });
  }
  if (!m) return send(404, { errors: [{ code: "resource_not_found" }] });
  if (m[1] !== ORG && m[1] !== OTHER_ORG) return send(404, { errors: [{ code: "resource_not_found" }] });
  const user = url.searchParams.get("user_id");
  const { org, ...p } = person(user) ?? {};
  const member = !!person(user) && orgOf(user) === m[1];
  const data = member ? [{ role: p.role, public_user_data: { user_id: user, ...p } }] : [];
  console.log(`membership ${user} in ${m[1]}: ${member ? "member" : "not a member"}`);
  send(200, { data, total_count: data.length });
});
server.listen(Number(port), "127.0.0.1", async () => {
  mkdirSync(dir, { recursive: true });
  // .env values: the PEM's line breaks as \n inside double quotes.
  const relayEnv = [
    `CLERK_ISSUER=${ISSUER}`,
    `CLERK_AUDIENCE=${AUDIENCE}`,
    `CLERK_JWT_KEY="${pem.trim().replace(/\n/g, "\\n")}"`,
    `CLERK_SECRET_KEY=${SECRET}`,
    // A local relay starts new accounts' credits only with it.
    "SIGNUP_MAILBOX_KEY=fake-signup-mailbox-key",
    `CLERK_API_URL=http://127.0.0.1:${port}`,
    `CLERK_DOMAIN_ISSUERS=${ISSUER}`,
  ];
  if (browserOrigin) {
    relayEnv.push(`DEPLOY_LOGIN_ORIGIN=${browserOrigin}`);
    relayEnv.push(`CLERK_PUBLISHABLE_KEY=pk_test_${Buffer.from(new URL(ISSUER).hostname + "$").toString("base64url")}`);
    const browser = { guest: await session("user_guest"), visitor: await session("user_visitor"), nameless: await session("user_nameless") };
    writeFileSync(join(dir, "browser.json"), JSON.stringify(browser), { mode: 0o600 });
  }
  writeFileSync(join(dir, "relay.env"), relayEnv.join("\n") + "\n", { mode: 0o600 });
  const appEnv = [
    `export YOKE_TEST_ORG=${ORG}`,
    `export YOKE_TEST_HOST_TOKEN=${await token("user_host")}`,
    `export YOKE_TEST_GUEST_TOKEN=${await token("user_guest")}`,
  ];
  writeFileSync(join(dir, "app.env"), appEnv.join("\n") + "\n", { mode: 0o600 });
  for (const [file, user] of [["host.json", "user_host"], ["visitor.json", "user_visitor"]]) {
    const signed = await token(user);
    writeFileSync(join(dir, file), JSON.stringify({ token: signed, org: orgOf(user), exp: decodeJwt(signed).exp }) + "\n", { mode: 0o600 });
  }
  console.log(`fake Clerk on http://127.0.0.1:${port}; wrote relay.env, app.env, host.json and visitor.json in ${dir}`);
});
