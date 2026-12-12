// A local stand-in for Clerk, so the relay and the Yoke app can run end to end
// on one Mac without a Clerk instance:
//
//   node scripts/fake-clerk.mjs <dir> [port]
//
// It makes an RSA keypair, serves the one Backend API route the relay asks
// (GET /v1/organizations/<org>/memberships?user_id=), and writes:
//   <dir>/relay.env  the relay's Clerk settings, for `npx wrangler dev --env-file <dir>/relay.env`
//   <dir>/app.env    YOKE_TEST_ORG and an access token for a host and a guest in that org
// Then it keeps serving until stopped. Nothing it makes is a real secret.
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { SignJWT, importPKCS8 } from "jose";

const [dir, port = "8799"] = process.argv.slice(2);
if (!dir) {
  console.error("usage: node scripts/fake-clerk.mjs <dir> [port]");
  process.exit(2);
}

const ISSUER = "https://fake-clerk.test";
const AUDIENCE = "fake_client";
const ORG = "org_fake";
const SECRET = "sk_test_fake";
const PEOPLE = {
  user_host: { first_name: "Hana", last_name: "Host", identifier: "hana@example.com", role: "org:admin" },
  user_guest: { first_name: "Gus", last_name: "Guest", identifier: "gus@example.com", role: "org:member" },
};

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = publicKey.export({ type: "spki", format: "pem" });
const key = await importPKCS8(privateKey.export({ type: "pkcs8", format: "pem" }), "RS256");
const token = (user) =>
  new SignJWT({ org_id: ORG })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(user)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(key);

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const m = url.pathname.match(/^\/v1\/organizations\/([^/]+)\/memberships$/);
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${SECRET}`) return send(401, { errors: [{ code: "unauthorized" }] });
  if (!m) return send(404, { errors: [{ code: "resource_not_found" }] });
  if (m[1] !== ORG) return send(404, { errors: [{ code: "resource_not_found" }] });
  const user = url.searchParams.get("user_id");
  const p = PEOPLE[user];
  const data = p ? [{ role: p.role, public_user_data: { user_id: user, ...p } }] : [];
  console.log(`membership ${user}: ${p ? "member" : "not a member"}`);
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
    `CLERK_API_URL=http://127.0.0.1:${port}`,
  ];
  writeFileSync(join(dir, "relay.env"), relayEnv.join("\n") + "\n", { mode: 0o600 });
  const appEnv = [
    `export YOKE_TEST_ORG=${ORG}`,
    `export YOKE_TEST_HOST_TOKEN=${await token("user_host")}`,
    `export YOKE_TEST_GUEST_TOKEN=${await token("user_guest")}`,
  ];
  writeFileSync(join(dir, "app.env"), appEnv.join("\n") + "\n", { mode: 0o600 });
  console.log(`fake Clerk on http://127.0.0.1:${port}; wrote ${join(dir, "relay.env")} and ${join(dir, "app.env")}`);
});
