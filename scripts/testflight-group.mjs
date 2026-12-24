#!/usr/bin/env node
// Make sure Yoke for iPhone's internal TestFlight group exists, sees every build, and has the
// tester in it, through the App Store Connect API. Run by .github/workflows/testflight.yml.
//   ASC_KEY_ID=… ASC_ISSUER_ID=… ASC_KEY_PATH=AuthKey.p8 ASC_APP_ID=… TESTFLIGHT_TESTER_EMAIL=… \
//     node scripts/testflight-group.mjs ["GROUP NAME"]
// The tester must already be a user of the App Store Connect team: an internal group takes only
// those. Prints ids and what changed, never the email or a token.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const API = "https://api.appstoreconnect.apple.com";
export const GROUP = "Yoke team";

const b64url = (buf) => Buffer.from(buf).toString("base64url");

/** An App Store Connect API token: ES256, signed with the team key, good for 20 minutes (Apple's cap). */
export function ascToken({ keyId, issuerId, privateKey }, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: issuerId, iat: nowSeconds, exp: nowSeconds + 20 * 60, aud: "appstoreconnect-v1" }));
  const body = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(body), { key: createPrivateKey(privateKey), dsaEncoding: "ieee-p1363" });
  return `${body}.${b64url(signature)}`;
}

/** A JSON client for the API. A non-2xx answer throws with Apple's error titles, never the request body. */
export function client(token, fetchImpl = fetch) {
  return async (method, path, body) => {
    const res = await fetchImpl(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      if (res.ok) throw new Error(`${method} ${path.split("?")[0]} answered ${res.status} with a body that isn't JSON`);
    }
    if (!res.ok) {
      const why = (json?.errors ?? []).map((e) => `${e.code ?? ""} ${e.title ?? ""}: ${e.detail ?? ""}`.trim()).join("; ");
      throw new Error(`${method} ${path.split("?")[0]} answered ${res.status}${why ? `: ${why}` : ""}`);
    }
    return json;
  };
}

const q = (params) => new URLSearchParams(params).toString();

/** The app's internal group by that name, made if missing, and set to see every build. */
export async function ensureGroup(api, appId, name = GROUP) {
  const found = await api("GET", `/v1/betaGroups?${q({ "filter[app]": appId, "filter[name]": name, "fields[betaGroups]": "name,isInternalGroup,hasAccessToAllBuilds" })}`);
  const group = (found?.data ?? []).find((g) => g.attributes?.name === name);
  if (!group) {
    const made = await api("POST", "/v1/betaGroups", {
      data: {
        type: "betaGroups",
        attributes: { name, isInternalGroup: true, hasAccessToAllBuilds: true },
        relationships: { app: { data: { type: "apps", id: appId } } },
      },
    });
    return { id: made.data.id, change: "created" };
  }
  if (!group.attributes.isInternalGroup) throw new Error(`the group '${name}' (${group.id}) is an external group; rename it or pick another name`);
  if (!group.attributes.hasAccessToAllBuilds) {
    await api("PATCH", `/v1/betaGroups/${group.id}`, { data: { type: "betaGroups", id: group.id, attributes: { hasAccessToAllBuilds: true } } });
    return { id: group.id, change: "now sees every build" };
  }
  return { id: group.id, change: "unchanged" };
}

/** Put the tester in the group: added to it when already a tester of the app, else invited into it. */
export async function ensureTester(api, appId, groupId, email) {
  const inGroup = await api("GET", `/v1/betaTesters?${q({ "filter[email]": email, "filter[betaGroups]": groupId, "fields[betaTesters]": "email" })}`);
  if (inGroup?.data?.length) return { id: inGroup.data[0].id, change: "already in the group" };
  const ofApp = await api("GET", `/v1/betaTesters?${q({ "filter[email]": email, "filter[apps]": appId, "fields[betaTesters]": "email" })}`);
  if (ofApp?.data?.length) {
    const id = ofApp.data[0].id;
    await api("POST", `/v1/betaGroups/${groupId}/relationships/betaTesters`, { data: [{ type: "betaTesters", id }] });
    return { id, change: "added to the group" };
  }
  const made = await api("POST", "/v1/betaTesters", {
    data: {
      type: "betaTesters",
      attributes: { email },
      relationships: { betaGroups: { data: [{ type: "betaGroups", id: groupId }] } },
    },
  });
  return { id: made.data.id, change: "invited into the group" };
}

async function main() {
  const need = ["ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_KEY_PATH", "ASC_APP_ID", "TESTFLIGHT_TESTER_EMAIL"];
  const missing = need.filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`missing ${missing.join(", ")}`);
  const env = process.env;
  const token = ascToken({ keyId: env.ASC_KEY_ID, issuerId: env.ASC_ISSUER_ID, privateKey: readFileSync(env.ASC_KEY_PATH, "utf8") });
  const api = client(token);
  const name = process.argv[2] ?? GROUP;
  const group = await ensureGroup(api, env.ASC_APP_ID, name);
  console.log(`TestFlight group '${name}' (${group.id}): ${group.change}`);
  const tester = await ensureTester(api, env.ASC_APP_ID, group.id, env.TESTFLIGHT_TESTER_EMAIL);
  console.log(`Tester ${tester.id}: ${tester.change}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(`testflight-group: ${e.message}`);
    process.exit(1);
  });
}
