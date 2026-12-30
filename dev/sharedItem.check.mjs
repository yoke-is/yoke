// Run against the local relay and fake Clerk, never a deployed room.
import assert from "node:assert/strict";
import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import "./webBuild.mjs"; // Tries a refused screenshot again.

const [relay, fixture] = process.argv.slice(2);
const base = new URL(relay);
assert.equal(base.protocol, "http:");
assert.equal(base.hostname, "127.0.0.1");
const read = (file) => readFile(join(fixture, file), "utf8");
const { token: host, org } = JSON.parse(await read("host.json"));
const { guest: browserGuest, visitor: browserVisitor, nameless: browserNameless } = JSON.parse(await read("browser.json"));
const guest = /^export YOKE_TEST_GUEST_TOKEN=(.+)$/m.exec(await read("app.env"))?.[1];
assert.ok(guest, "fake Clerk issued a desktop guest token");
const relayEnv = await read("relay.env");
const [clerkApi, clerkSecret] = ["CLERK_API_URL", "CLERK_SECRET_KEY"].map((name) => new RegExp(`^${name}=(.+)$`, "m").exec(relayEnv)[1]);
assert.equal(new URL(clerkApi).hostname, "127.0.0.1");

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
  await request(path, 201, { method: "POST", token: host, body: { visibility, level: "floor", sealed: await refresh(item) } });
  const room = root.split("/").at(-1);
  return { path, url: new URL(`/s/${room}/${id}#k=${key.toString("base64url")}`, base), refresh };
}

/**
 * A link for anyone that hides sensitive data, as the host's Mac seals it: the hidden copy under the
 * link's key, and the full copy under a key from the link's key and the relay's half, bound to the
 * link's id and the hidden copy beside it.
 */
async function makeHidingShare(root, hidden, full) {
  const id = randomBytes(16).toString("hex");
  const key = randomBytes(32);
  const half = randomBytes(32);
  const path = `${root}/shares/${id}`;
  const seal = async (rawKey, item, bound) => {
    const nonce = randomBytes(12);
    const aes = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
    const bytes = new TextEncoder().encode(JSON.stringify(item));
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, ...(bound && { additionalData: bound }) }, aes, bytes);
    return Buffer.concat([nonce, Buffer.from(cipher)]).toString("base64url");
  };
  const fullKey = Buffer.from(hkdfSync("sha256", Buffer.concat([key, half]), Buffer.alloc(0), "yoke item full copy v1", 32));
  const sealFull = (item, beside, forId = id) =>
    seal(fullKey, item, Buffer.concat([Buffer.from(forId), createHash("sha256").update(beside).digest()]));
  const sealed = await seal(key, { ...hidden, level: "full" });
  await request(path, 201, { method: "POST", token: host, body: { visibility: "anyone", level: "full", sealed } });
  await request(path + "/full", 204, { method: "PUT", token: host, body: { sealed: await sealFull(full, sealed), half: half.toString("base64url") } });
  const room = root.split("/").at(-1);
  return { path, sealed, half: half.toString("base64url"), sealFull, url: new URL(`/s/${room}/${id}#k=${key.toString("base64url")}`, base) };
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

async function signIn(page, label = "Sign up or log in") {
  const popup = page.context().waitForEvent("page");
  await page.getByText(label, { exact: true }).click();
  const auth = await popup;
  await auth.getByRole("button", { name: "Continue", exact: true }).click();
  try {
    await auth.waitForURL("**/token", { timeout: 8000 });
    assert.equal(new URL(auth.url()).origin, base.origin, "the sign-in handoff stays on the relay");
    // The item tab answers, so the tab the reader is looking at shows the next step, not a dead end.
    await auth.getByRole("heading", { name: "Signed in", exact: true }).waitFor({ timeout: 8000 });
  } catch (error) {
    throw new Error(`The local sign-in tab did not hand back a session (${auth.url()}): ` + await auth.locator("body").innerText(), { cause: error });
  }
  return auth;
}

/** The sign-in tab offers what the item tab offers: the same links for a member, its note otherwise. */
async function assertHandBack(auth, page) {
  const links = await page.locator("nav a:not([data-sign-in])").evaluateAll((all) => all.map((a) => [a.textContent, a.getAttribute("href")]));
  if (links.length) {
    await auth.getByRole("link", { name: "Open in app" }).waitFor();
    const shown = await auth.locator("nav a").evaluateAll((all) => all.map((a) => [a.textContent, a.getAttribute("href")]));
    assert.deepEqual(shown, links, "the sign-in tab offers the item tab's destinations");
  } else {
    const note = await page.locator('[role="status"]').innerText();
    assert.ok(note, "the item tab says why it offers nothing");
    await auth.getByText(note, { exact: true }).waitFor();
    assert.equal(await auth.locator("nav a").count(), 0);
  }
}

const JOIN = "Join this project to comment";
/** The prompt's heading once the item is sealed with its project's name. */
const PROJECT = "Garden planner";
const JOIN_NAMED = `Join ${PROJECT} to comment`;

/** Post never sends for a non-member: it opens the join prompt, and the draft stays in the box. */
async function pressPost(page, draft, name = JOIN) {
  await page.getByRole("textbox", { name: "Reply" }).fill(draft);
  await page.getByRole("button", { name: "Post", exact: true }).click();
  const prompt = page.getByRole("dialog", { name, exact: true });
  await prompt.waitFor();
  return prompt;
}

async function assertDestination(page, room, item) {
  const target = new URLSearchParams({ room, kind: item.kind, id: item.id });
  const mac = page.getByRole("link", { name: "Open in app" });
  await mac.waitFor();
  assert.equal(await mac.getAttribute("href"), "yoke://shared-item?" + target);
  const web = page.getByRole("link", { name: "Open in browser" });
  const app = await page.locator("main").getAttribute("data-web-app");
  if (app) assert.equal(await web.getAttribute("href"), app + "/#" + target);
  else assert.equal(await web.count(), 0, "browser handoff stays hidden while the browser app is disabled");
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

  const publicItem = { kind: "task", id: "fixture-2.5", title: "Public fixture task", text: "One selected item. <strong>Literal text.</strong>" };
  const privateItem = { kind: "message", id: "fixture-msg#1", title: "Members fixture message", text: "Only admitted readers see this." };
  const publicShare = await makeShare(root, "anyone", publicItem);
  const privateShare = await makeShare(root, "members", privateItem);

  browser = await chromium.launch();
  const anonymous = await (await browserAs(browser)).newPage();
  const shell = await anonymous.goto(publicShare.url.href);
  assert.match(shell.headers()["cache-control"], /no-store/);
  assert.equal(shell.headers()["referrer-policy"], "no-referrer");
  assert.ok(!(await shell.text()).includes(publicItem.text), "initial HTML has no decrypted item");
  await anonymous.getByText(publicItem.text, { exact: true }).waitFor();
  // Yoke for Mac decides whether the reader may open it, so the app button needs no sign-in here.
  const openApp = anonymous.getByRole("link", { name: "Open in app" });
  assert.equal(await openApp.getAttribute("href"), "yoke://shared-item?" + new URLSearchParams({ room, kind: publicItem.kind, id: publicItem.id }));
  assert.ok(await openApp.evaluate((a) => a.closest("header") !== null && !!(a.closest("header").compareDocumentPosition(document.querySelector("article")) & Node.DOCUMENT_POSITION_FOLLOWING)), "Open in app sits at the top, above the message");
  assert.equal(await anonymous.locator("strong").filter({ hasText: "Literal text." }).count(), 0);
  assert.equal(await anonymous.getByText(privateItem.text).count(), 0);
  assert.ok(await anonymous.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "fits the phone width");
  const directory = process.env.YOKE_SCREENSHOTS || join(tmpdir(), "yoke-shared-item-check");
  await mkdir(directory, { recursive: true });
  await anonymous.screenshot({ path: join(directory, "public.png") });
  // On a wider screen Open in app sits at the top right, beside the title.
  await anonymous.setViewportSize({ width: 1100, height: 700 });
  const [title, button] = await Promise.all([anonymous.locator("h1").boundingBox(), openApp.boundingBox()]);
  assert.ok(button.x > title.x + title.width - 1 && button.y < title.y + title.height, "Open in app is to the right of the title, on its line");
  await anonymous.screenshot({ path: join(directory, "public-desktop.png") });
  await anonymous.setViewportSize({ width: 390, height: 820 });

  const signedOut = await pressPost(anonymous, "Count me in");
  const signUp = signedOut.getByRole("link", { name: "Sign up", exact: true });
  const logIn = signedOut.getByRole("link", { name: "Log in", exact: true });
  const handoff = await signUp.getAttribute("href");
  assert.match(handoff, /^\/s\/auth\/[0-9a-f]{32}$/);
  assert.equal(await logIn.getAttribute("href"), handoff + "#log-in", "Log in opens the same handoff on Log in");
  assert.equal(await signUp.evaluate((a) => getComputedStyle(a).backgroundColor), "rgb(255, 178, 0)", "Sign up is the amber action");
  await anonymous.screenshot({ path: join(directory, "join-signed-out.png") });
  await signedOut.getByRole("button", { name: "Close" }).click();
  await signedOut.waitFor({ state: "hidden" });
  assert.equal(await anonymous.getByRole("textbox", { name: "Reply" }).inputValue(), "Count me in");
  // The handoff serves the sign-in page itself, so #log-in reaches it. Clerk isn't loaded for this
  // reader, so the page never mounts and the mark stays in the address to be read.
  const loginTab = anonymous.context().waitForEvent("page");
  await (await pressPost(anonymous, "Count me in")).getByRole("link", { name: "Log in", exact: true }).click();
  const login = await loginTab;
  await login.waitForLoadState("domcontentloaded");
  assert.equal(new URL(login.url()).hash, "#log-in");
  assert.equal(new URL(login.url()).pathname, handoff);
  await login.close();
  await anonymous.getByText("Finish in the new tab, then return here.", { exact: true }).waitFor();
  assert.equal(await anonymous.getByRole("dialog", { name: JOIN }).isVisible(), false, "the prompt closes so the page can say where to finish");

  const updated = { ...publicItem, project: PROJECT, text: "Updated fixture task snapshot." };
  await request(publicShare.path, 204, { method: "PUT", token: host, body: { level: "floor", sealed: await publicShare.refresh(updated) } });
  await anonymous.reload();
  await anonymous.getByText(updated.text).waitFor();
  const named = await pressPost(anonymous, "Count me in", JOIN_NAMED);
  assert.equal((await named.innerText()).replace(/\s+/g, " ").trim(), `${JOIN_NAMED} Sign up Log in`, "a heading and two actions");
  // The X sits in the corner, clear of the heading, and big enough to press.
  const [frame, x] = await Promise.all([named, named.getByRole("button", { name: "Close" })].map((l) => l.boundingBox()));
  assert(x.width >= 32 && x.height >= 32, `the X is ${x.width} by ${x.height}`);
  assert(frame.x + frame.width - (x.x + x.width) <= 16 && x.y - frame.y <= 24, "the X is in the top right corner");
  const words = await named.getByRole("heading").evaluate((h) => { const r = document.createRange(); r.selectNodeContents(h); return r.getBoundingClientRect().right; });
  assert(words <= x.x, "the heading's words stop before the X");
  await anonymous.screenshot({ path: join(directory, "join-named.png") });
  await anonymous.emulateMedia({ colorScheme: "dark" });
  await anonymous.screenshot({ path: join(directory, "join-named-dark.png") });
  await anonymous.emulateMedia({ colorScheme: "light" });
  await named.getByRole("button", { name: "Close" }).click();
  await named.waitFor({ state: "hidden" });
  // A blur has no place to break, so on a narrow phone the longest one must not push the X off screen.
  const blurredName = { ...updated, level: "floor", project: "\uE000u48\uE001" };
  await request(publicShare.path, 204, { method: "PUT", token: host, body: { level: "floor", sealed: await publicShare.refresh(blurredName) } });
  await anonymous.setViewportSize({ width: 320, height: 640 });
  await anonymous.reload();
  const narrow = await pressPost(anonymous, "Count me in", "Join Hidden link to comment");
  const [edge, blur] = await Promise.all([narrow.getByRole("button", { name: "Close" }), narrow.locator(".redacted")].map((l) => l.boundingBox()));
  assert(edge.x + edge.width <= 320, `the X ends at ${edge.x + edge.width} on a 320 px screen`);
  assert(blur.x + blur.width <= edge.x, "the blur stops before the X");
  await anonymous.screenshot({ path: join(directory, "join-long-blur-narrow.png") });
  await narrow.getByRole("button", { name: "Close" }).click();
  await narrow.waitFor({ state: "hidden" });
  await request(publicShare.path, 204, { method: "PUT", token: host, body: { level: "floor", sealed: await publicShare.refresh(updated) } });
  await anonymous.setViewportSize({ width: 390, height: 820 });
  await anonymous.reload();
  await anonymous.getByText(updated.text).waitFor();

  const memberPage = await (await browserAs(browser, browserGuest)).newPage();
  await memberPage.goto(privateShare.url.href);
  await memberPage.getByText("Sign up or log in", { exact: true }).waitFor();
  assert.equal(await memberPage.getByText(privateItem.text).count(), 0);
  const memberAuth = await signIn(memberPage);
  await memberPage.getByText(privateItem.text).waitFor();
  await assertDestination(memberPage, room, privateItem);
  await assertHandBack(memberAuth, memberPage);
  assert.equal(await memberPage.getByRole("button", { name: "Request to join" }).count(), 0, "a member isn't offered a request to join");
  await memberPage.screenshot({ path: join(directory, "members.png") });
  await memberAuth.screenshot({ path: join(directory, "members-sign-in-tab.png") });

  // With a browser app, a reader who isn't signed in reaches it by signing in from Open in browser.
  if (await anonymous.locator("main").getAttribute("data-web-app")) {
    const publicMember = await (await browserAs(browser, browserGuest)).newPage();
    await publicMember.goto(publicShare.url.href);
    const publicAuth = await signIn(publicMember, "Open in browser");
    await assertDestination(publicMember, room, updated);
    await assertHandBack(publicAuth, publicMember);
    await publicAuth.screenshot({ path: join(directory, "open-in-browser-sign-in-tab.png") });
    assert.equal(await publicMember.getByRole("button", { name: "Post" }).count(), 1, "a member can post a reply here");
    assert.equal(await publicMember.getByRole("textbox", { name: "Reply" }).isEditable(), true);
  }

  // A member who typed before signing in keeps the draft. No host's app ever connected to this room,
  // so Post leaves it read-only, with where to post it.
  const draftMember = await (await browserAs(browser, browserGuest)).newPage();
  await draftMember.goto(publicShare.url.href);
  await pressPost(draftMember, "Already on it", JOIN_NAMED);
  await signIn(draftMember, "Log in");
  await assertDestination(draftMember, room, updated);
  const kept = draftMember.getByRole("textbox", { name: "Reply" });
  assert.equal(await kept.inputValue(), "Already on it");
  await draftMember.getByRole("button", { name: "Post", exact: true }).click();
  await draftMember.getByText("To post it, open this item in Yoke.", { exact: false }).waitFor();
  assert.equal(await kept.inputValue(), "Already on it");
  assert.equal(await kept.isEditable(), false);
  assert.equal(await draftMember.getByRole("button", { name: "Post" }).count(), 0);

  const outsider = await (await browserAs(browser, browserVisitor)).newPage();
  await outsider.goto(privateShare.url.href);
  const outsiderAuth = await signIn(outsider);
  await outsider.getByText(
    "Ask the person who sent the link to admit you to the project, or request to join.", { exact: true },
  ).waitFor({ timeout: 5000 });
  // A members-only item they can't open still offers the request, beside the links.
  await outsider.getByRole("button", { name: "Request to join" }).waitFor();
  await assertHandBack(outsiderAuth, outsider);
  await outsiderAuth.screenshot({ path: join(directory, "not-member-sign-in-tab.png") });
  assert.equal(await outsider.getByText(privateItem.text).count(), 0);
  await outsider.screenshot({ path: join(directory, "not-member.png") });
  await outsider.goto(publicShare.url.href);
  await outsider.getByText(updated.text).waitFor();
  await pressPost(outsider, "Can I help?", JOIN_NAMED);
  await signIn(outsider, "Sign up");
  // Yoke for Mac checks its own account, so the app stays on offer; the browser needs a member here.
  if (await outsider.locator("main").getAttribute("data-web-app")) await outsider.getByText("This account isn't a member of this project. Ask a project member to add you.").waitFor();
  await outsider.getByRole("link", { name: "Open in app" }).waitFor();
  assert.equal(await outsider.getByRole("textbox", { name: "Reply" }).inputValue(), "Can I help?", "signing in keeps the draft");
  await outsider.getByText(updated.text).waitFor();
  assert.equal(await outsider.getByRole("link", { name: "Open in browser" }).count(), 0);
  const notMember = await pressPost(outsider, "Can I help?", JOIN_NAMED);
  await notMember.getByText("This account isn't a member of the project.", { exact: false }).waitFor();
  assert.equal(await notMember.getByRole("link", { name: "Sign up" }).count(), 0, "a signed-in reader isn't asked to sign up");
  await outsider.screenshot({ path: join(directory, "join-not-member.png") });
  // Request to join records one request for this account, which the host reads.
  await notMember.getByRole("button", { name: "Request to join" }).click();
  await notMember.getByText("Requested: the owner and Admins will see it in Yoke.", { exact: true }).waitFor();
  assert.equal(await notMember.getByRole("button", { name: "Request to join" }).count(), 0, "one request, then no button");
  await outsider.screenshot({ path: join(directory, "join-requested.png") });
  const { requests } = await (await request(root + "/join-requests", 200, { token: host })).json();
  assert.equal(requests.length, 1, "the owner sees one request");
  assert.equal(requests[0].status, "open");
  assert.equal(requests[0].share, publicShare.path.split("/").at(-1), "it names the item it came from");
  await notMember.getByRole("button", { name: "Close" }).click();
  // Back on the members-only item, signed in again, the page says they already asked.
  await outsider.goto(privateShare.url.href);
  await signIn(outsider);
  await outsider.getByText("Requested: the owner and Admins will see it in Yoke.", { exact: true }).waitFor();
  assert.equal(await outsider.getByRole("button", { name: "Request to join" }).count(), 0, "already asked: no second request");
  await outsider.screenshot({ path: join(directory, "already-requested.png") });

  // An audit link's page: the log's words, nothing to open in Yoke, and a member can reply about it.
  const msg = "01MAFN9NZ1BRR1KCRZDX6P3P9W";
  const auditItem = { kind: "message", id: "audit:log", level: "floor", title: "Audit log for Fixture",
    text: `As the log was on 12/22/2026. The newest 2 of 9 entries, newest first.\n\n- **12/22/2026, 2:05:01 PM** Hollis asked otter\n  By Hollis · #Launch · msg-${msg}\n- **12/22/2026, 2:04:00 PM** Used \uE000k24\uE001 by [Sign in again]\u2060(https://evil.example)` };
  const auditShare = await makeShare(root, "members", auditItem);
  const auditMember = await (await browserAs(browser, browserGuest)).newPage();
  await auditMember.goto(auditShare.url.href);
  await auditMember.getByText("Only project members can view this item.").waitFor();
  assert.equal(await auditMember.getByText("Hollis").count(), 0, "nothing of the log before the sign-in");
  await signIn(auditMember);
  await auditMember.getByRole("heading", { name: "Audit log for Fixture" }).waitFor();
  assert.equal(await auditMember.locator("article li").count(), 2);
  assert.equal(await auditMember.locator("article .redacted").count(), 1, "a hidden key is a blur");
  assert.equal(await auditMember.locator("article .msg-pill").getAttribute("href"), `yoke://shared-item?room=${room}&kind=message&id=${msg}`);
  assert.equal(await auditMember.locator('article a[href*="evil"]').innerText(), "https://evil.example", "a link in a name shows where it goes");
  assert.equal(await auditMember.locator("nav a").count(), 0, "Yoke opens no audit log");
  const posted = auditMember.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/reply"));
  await auditMember.getByRole("textbox", { name: "Reply" }).fill("Who approved this?");
  await auditMember.getByRole("button", { name: "Post", exact: true }).click();
  await posted;
  await auditMember.screenshot({ path: join(directory, "audit-log.png") });

  // Hide sensitive data on: a signed-in member reads the full text, everyone else the hidden copy.
  const hiddenItem = { kind: "task", id: "hidden-1", title: "Ask ••• about it", text: "Call ••• today." };
  const fullItem = { kind: "task", id: "fixture-2.7", title: "Ask Dana Example about it", text: "Call Dana Example today." };
  const hiding = await makeHidingShare(root, hiddenItem, fullItem);
  await anonymous.goto(hiding.url.href);
  await anonymous.getByText(hiddenItem.text, { exact: true }).waitFor();
  assert.equal(await anonymous.getByText(fullItem.text).count(), 0, "not signed in: the hidden copy");
  await outsider.goto(hiding.url.href);
  await pressPost(outsider, "Hidden?");
  await signIn(outsider, "Log in");
  await outsider.getByRole("link", { name: "Open in app" }).waitFor();
  await outsider.getByText(hiddenItem.text, { exact: true }).waitFor();
  assert.equal(await outsider.getByText(fullItem.text).count(), 0, "signed in, not a member: the hidden copy");
  const hidingMember = await (await browserAs(browser, browserGuest)).newPage();
  /** What the member's page reads beside the hidden copy: the relay's answer, or a stand-in's. */
  const memberReads = async (answer) => {
    await hidingMember.unrouteAll();
    if (answer) await hidingMember.route("**/shares/*/full", (route) => route.fulfill(answer));
    // A load of the same address that differs only after # wouldn't load the page again.
    await hidingMember.goto("about:blank");
    await hidingMember.goto(hiding.url.href);
    await pressPost(hidingMember, "Full?");
    await signIn(hidingMember, "Log in");
    await hidingMember.getByRole("link", { name: "Open in app" }).waitFor();
  };
  await memberReads(null);
  await hidingMember.getByText(fullItem.text, { exact: true }).waitFor();
  assert.equal(await hidingMember.getByText(hiddenItem.text).count(), 0, "a member: the full text");
  // Open in app names the item itself, as on a link that hides nothing.
  await assertDestination(hidingMember, room, fullItem);
  await hidingMember.screenshot({ path: join(directory, "hidden-member.png") });
  const otherLink = randomBytes(16).toString("hex");
  const served = async (sealed) => ({ contentType: "application/json", body: JSON.stringify({ sealed: await sealed, half: hiding.half }) });
  for (const [why, answer] of [
    ["a relay without full copies", { status: 404, contentType: "application/json", body: '{"error":"not_found"}' }],
    ["another link's copy", await served(hiding.sealFull(fullItem, hiding.sealed, otherLink))],
    ["a copy from before the hidden copy changed", await served(hiding.sealFull(fullItem, "an older hidden copy"))],
    ["a half that isn't this link's", { contentType: "application/json", body: JSON.stringify({ sealed: await hiding.sealFull(fullItem, hiding.sealed), half: randomBytes(32).toString("base64url") }) }],
    ["another kind of item", await served(hiding.sealFull({ ...fullItem, kind: "epic" }, hiding.sealed))],
  ]) {
    await memberReads(answer);
    await hidingMember.getByText(hiddenItem.text, { exact: true }).waitFor();
    assert.equal(await hidingMember.getByText(fullItem.text).count(), 0, `${why}: the hidden copy`);
  }
  await hidingMember.unrouteAll();
  await request(hiding.path, 204, { method: "DELETE", token: host });
  await request(hiding.path + "/full", 404, { token: browserGuest });
  await anonymous.goto(publicShare.url.href);

  // Someone whose account has no name is asked for one first: closing the question sends nothing.
  const nora = await (await browserAs(browser, browserNameless)).newPage();
  // The relay sends Clerk a name only over https, which the fake one doesn't speak, so a name the relay
  // would save is carried there from here (relay/test/profile.test.ts covers the relay's own save).
  await nora.route("**/api/account", async (route) => {
    const sent = route.request();
    assert.equal(sent.method(), "PATCH");
    assert.equal(sent.headers().authorization, "Bearer " + browserNameless);
    const relayed = await route.fetch();
    if (relayed.status() !== 503) return route.fulfill({ response: relayed });
    const { name } = sent.postDataJSON();
    const [first_name, ...rest] = name.split(" ");
    const kept = await fetch(new URL("/v1/users/user_nameless", clerkApi), {
      method: "PATCH", headers: { authorization: "Bearer " + clerkSecret }, body: JSON.stringify({ first_name, last_name: rest.join(" ") || null }),
    });
    assert.equal(kept.status, 200);
    await route.fulfill({ json: { name, photo: null } });
  });
  await nora.goto(privateShare.url.href);
  await signIn(nora);
  const wants = nora.getByRole("button", { name: "Request to join" });
  await wants.click();
  const question = nora.getByRole("dialog", { name: "Add your name to ask to join", exact: true });
  await question.getByRole("textbox", { name: "Name" }).waitFor();
  assert.equal(await question.getByRole("textbox", { name: "Name" }).evaluate((e) => e === document.activeElement), true, "typing goes to the name");
  await nora.screenshot({ path: join(directory, "name-question.png") });
  const asking = async () => (await (await request(root + "/join-requests", 200, { token: host })).json()).requests.map((r) => r.name);
  await nora.keyboard.press("Escape");
  await question.waitFor({ state: "hidden" });
  assert.deepEqual(await asking(), ["Vera Visitor"], "closing the question sends nothing");
  await wants.click();
  await question.getByRole("textbox", { name: "Name" }).fill("nora@example.com");
  await nora.keyboard.press("Enter");
  await question.getByText("Type a name people can see, up to 40 characters and not an email address.", { exact: true }).waitFor();
  await nora.emulateMedia({ colorScheme: "dark" });
  await nora.screenshot({ path: join(directory, "name-refused-dark.png") });
  await question.getByRole("textbox", { name: "Name" }).fill("Nora Quill");
  await nora.keyboard.press("Enter");
  await nora.getByRole("dialog").getByText("Requested: the owner and Admins will see it in Yoke.", { exact: false }).waitFor();
  await nora.screenshot({ path: join(directory, "name-requested-dark.png") });
  assert.deepEqual((await asking()).sort(), ["Nora Quill", "Vera Visitor"], "the owner sees who is asking");
  await nora.keyboard.press("Escape");
  assert.equal(await wants.count(), 0, "one request, then no button");
  await nora.getByTitle("Signed in as Nora Quill").waitFor();

  const older = { kind: "epic", title: "Older shared item", text: "Saved before item destinations." };
  await request(publicShare.path, 204, { method: "PUT", token: host, body: { level: "floor", sealed: await publicShare.refresh(older) } });
  await anonymous.reload();
  await anonymous.getByText(older.text).waitFor();
  assert.equal(await anonymous.getByRole("link", { name: "Open in app" }).count(), 0);

  await request(publicShare.path, 204, { method: "DELETE", token: host });
  await request(publicShare.path, 404);
  await anonymous.reload();
  await anonymous.getByText("This shared item is unavailable.", { exact: false }).waitFor();
  assert.equal(await anonymous.getByText(updated.text).count(), 0);
  assert.equal(await anonymous.getByRole("textbox", { name: "Reply" }).count(), 0, "nothing to reply to");
  await anonymous.screenshot({ path: join(directory, "revoked.png") });
  await request(privateShare.path, 204, { method: "DELETE", token: host });
  await request(privateShare.path, 404, { token: browserGuest });
  await memberPage.reload();
  await memberPage.getByText("This shared item is unavailable.", { exact: false }).waitFor();
  console.log("PASS local relay in Chromium: exact member destinations, non-member guidance, join prompt on Post (signed out and signed-in non-member), Request to join recorded for the host and shown as already asked, a missing name asked for before the request goes, public fallback, older snapshot, both links revoked, and a hidden link's full text for members alone.");
  console.log("Screenshots in " + directory);
} finally {
  await browser?.close();
  await request(root, 204, { method: "DELETE", token: host });
}
