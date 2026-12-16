// Run against the local relay and fake Clerk, never a deployed room.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const [relay, fixture] = process.argv.slice(2);
const base = new URL(relay);
assert.equal(base.protocol, "http:");
assert.equal(base.hostname, "127.0.0.1");
const read = (file) => readFile(join(fixture, file), "utf8");
const { token: host, org } = JSON.parse(await read("host.json"));
const { guest: browserGuest, visitor: browserVisitor } = JSON.parse(await read("browser.json"));
const guest = /^export YOKE_TEST_GUEST_TOKEN=(.+)$/m.exec(await read("app.env"))?.[1];
assert.ok(guest, "fake Clerk issued a desktop guest token");

async function request(path, status, { method = "GET", token, body } = {}) {
  const headers = new Headers();
  if (token) headers.set("authorization", "Bearer " + token);
  if (body) headers.set("content-type", "application/json");
  const response = await fetch(new URL(path, base), {
    method, headers, body: body && JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, status, `${method} ${path}`);
  return response;
}

async function makeShare(root, visibility, item) {
  const id = randomBytes(16).toString("hex");
  const key = randomBytes(32);
  const path = `${root}/shares/${id}`;
  const refresh = async (text) => {
    const nonce = randomBytes(12);
    const aes = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
    const bytes = new TextEncoder().encode(JSON.stringify(text));
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, bytes);
    return Buffer.concat([nonce, Buffer.from(cipher)]).toString("base64url");
  };
  await request(path, 201, { method: "POST", token: host, body: { visibility, sealed: await refresh(item) } });
  const room = root.split("/").at(-1);
  return { path, url: new URL(`/s/${room}/${id}#k=${key.toString("base64url")}`, base), refresh };
}

async function browserAs(browser, token) {
  const context = await browser.newContext({ viewport: { width: 390, height: 820 } });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === base.origin) return route.continue();
    if (!token || url.origin !== "https://fake-clerk.test" || !url.pathname.startsWith("/npm/")) return route.abort();
    // The real relay verifies the fake Clerk session. Only the third-party browser library is stood in.
    return route.fulfill({
      contentType: "application/javascript",
      headers: { "access-control-allow-origin": "*" },
      body: `window.Clerk = {
        load: async () => {},
        user: { firstName: "Fixture" },
        organization: { id: "org_fake" },
        session: { id: "sess_fixture", getToken: async () => ${JSON.stringify(token)} },
        redirectWithAuth: async (url) => { location.href = url; }
      };`,
    });
  });
  return context;
}

async function signIn(page) {
  const popup = page.context().waitForEvent("page");
  await page.getByText("Sign in to Yoke", { exact: true }).click();
  const auth = await popup;
  await auth.getByRole("button", { name: "Continue", exact: true }).click();
  try {
    await auth.waitForURL("**/token", { timeout: 8000 });
    assert.equal(new URL(auth.url()).origin, base.origin, "the sign-in handoff stays on the relay");
    await auth.getByText("Signed in. Return to the shared item tab.", { exact: true }).waitFor({ timeout: 8000 });
  } catch (error) {
    throw new Error(`The local sign-in tab did not hand back a session (${auth.url()}): ` + await auth.locator("body").innerText(), { cause: error });
  }
}

const { room } = await (await request("/api/rooms", 201, {
  method: "POST", token: host, body: { org, kind: "project", guest_scope: "project" },
})).json();
const root = `/api/rooms/${room}`;
let browser;
try {
  const { secret } = await (await request(root + "/invites", 201, { method: "POST", token: host, body: {} })).json();
  const { member } = await (await request(root + "/redeem", 201, {
    method: "POST", token: guest, body: { invite: secret },
  })).json();
  await request(`${root}/members/${member}/admit`, 204, { method: "POST", token: host });

  const publicItem = { kind: "task", title: "Public fixture task", text: "One selected item. <strong>Literal text.</strong>" };
  const privateItem = { kind: "message", title: "Members fixture message", text: "Only admitted readers see this." };
  const publicShare = await makeShare(root, "anyone", publicItem);
  const privateShare = await makeShare(root, "members", privateItem);

  browser = await chromium.launch();
  const anonymous = await (await browserAs(browser)).newPage();
  const shell = await anonymous.goto(publicShare.url.href);
  assert.match(shell.headers()["cache-control"], /no-store/);
  assert.equal(shell.headers()["referrer-policy"], "no-referrer");
  assert.ok(!(await shell.text()).includes(publicItem.text), "initial HTML has no decrypted item");
  await anonymous.getByText(publicItem.text, { exact: true }).waitFor();
  assert.equal(await anonymous.locator("strong").filter({ hasText: "Literal text." }).count(), 0);
  assert.equal(await anonymous.getByText(privateItem.text).count(), 0);
  assert.ok(await anonymous.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "fits the phone width");
  const directory = process.env.YOKE_SCREENSHOTS || join(tmpdir(), "yoke-shared-item-check");
  await mkdir(directory, { recursive: true });
  await anonymous.screenshot({ path: join(directory, "public.png") });

  const updated = { ...publicItem, text: "Updated fixture task snapshot." };
  await request(publicShare.path, 204, { method: "PUT", token: host, body: { sealed: await publicShare.refresh(updated) } });
  await anonymous.reload();
  await anonymous.getByText(updated.text).waitFor();

  const memberPage = await (await browserAs(browser, browserGuest)).newPage();
  await memberPage.goto(privateShare.url.href);
  await memberPage.getByText("Sign in to Yoke", { exact: true }).waitFor();
  assert.equal(await memberPage.getByText(privateItem.text).count(), 0);
  await signIn(memberPage);
  await memberPage.getByText(privateItem.text).waitFor();
  await memberPage.screenshot({ path: join(directory, "members.png") });

  const outsider = await (await browserAs(browser, browserVisitor)).newPage();
  await outsider.goto(privateShare.url.href);
  await signIn(outsider);
  await outsider.getByText("This shared item is unavailable.", { exact: false }).waitFor();
  assert.equal(await outsider.getByText(privateItem.text).count(), 0);

  await request(publicShare.path, 204, { method: "DELETE", token: host });
  await request(publicShare.path, 404);
  await anonymous.reload();
  await anonymous.getByText("This shared item is unavailable.", { exact: false }).waitFor();
  assert.equal(await anonymous.getByText(updated.text).count(), 0);
  await anonymous.screenshot({ path: join(directory, "revoked.png") });
  await request(privateShare.path, 204, { method: "DELETE", token: host });
  await request(privateShare.path, 404, { token: browserGuest });
  console.log("PASS local relay in Chromium: one public item, latest snapshot, member sign-in, outsider refused, both links revoked.");
  console.log("Screenshots in " + directory);
} finally {
  await browser?.close();
  await request(root, 204, { method: "DELETE", token: host });
}
