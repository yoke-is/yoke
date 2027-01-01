// Run against the local relay and fake Clerk, never a deployed room: relay/scripts/shared-item-local.mjs
// starts both. The video is made here, in the browser, and sealed as the host's Mac seals one. With
// YOKE_HOST_TESTS naming the app's compiled Rust tests, the app itself seals, uploads and revokes the
// members' one.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const { guest: browserGuest, visitor: browserVisitor } = JSON.parse(await read("browser.json"));
const guest = /^export YOKE_TEST_GUEST_TOKEN=(.+)$/m.exec(await read("app.env"))?.[1];
const CHUNK = 1024 * 1024;

async function request(path, status, { method = "GET", token, body } = {}) {
  const response = await fetch(new URL(path, base), {
    method, redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: token ? { authorization: "Bearer " + token } : {},
    body: body && !(body instanceof Uint8Array) ? JSON.stringify(body) : body,
  });
  assert.equal(response.status, status, `${method} ${path}`);
  return response;
}

async function seal(key, plain, bound) {
  const nonce = randomBytes(12);
  const aes = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  return Buffer.concat([nonce, Buffer.from(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: Buffer.from(bound) }, aes, plain))]);
}

/** A link to `file`. `order` puts chunk n at the place order[n] names, as an altered relay could. */
async function share(root, visibility, file, title, order = null) {
  const id = randomBytes(16).toString("hex");
  const key = randomBytes(32);
  const path = `${root}/videos/${id}`;
  const about = Buffer.from(JSON.stringify({ title, project: "Fixture project", bytes: file.length }));
  await request(path, 201, { method: "POST", token: host, body: { visibility, bytes: file.length, sealed: (await seal(key, about, "yoke video v1 about")).toString("base64url") } });
  const count = Math.ceil(file.length / CHUNK);
  for (let n = 0; n < count; n++) {
    const from = order ? order[n] : n;
    const sealed = await seal(key, file.subarray(from * CHUNK, (from + 1) * CHUNK), `yoke video v1 ${from} of ${count}`);
    await request(`${path}/chunks/${n}`, 204, { method: "PUT", token: host, body: sealed });
  }
  return { path, url: new URL(`/s/v/${root.split("/").at(-1)}/${id}#k=${key.toString("base64url")}`, base) };
}

/** A members' link to `file` made by the app's own code; `revoke` has it end the link. */
async function shareFromApp(root, file) {
  const dir = await mkdtemp(join(fixture, "host-"));
  await mkdir(join(dir, "screen-videos"));
  const path = join(dir, "screen-videos", "Yoke-video-1.mp4");
  await writeFile(path, file);
  const app = spawn(process.env.YOKE_HOST_TESTS, ["--ignored", "--exact", "video_links::tests::against_a_local_relay", "--nocapture"], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, YOKE_RELAY: base.origin, VIDEO_ROOM: root.split("/").at(-1), VIDEO_DIR: dir, VIDEO_PATH: path, VIDEO_HOST_TOKEN: host },
  });
  let said = "";
  app.stdout.on("data", (c) => { said += c; });
  const ended = new Promise((resolve, reject) => { app.once("error", reject); app.once("exit", resolve); });
  const line = async (what) => {
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 50))) {
      const found = what.exec(said);
      if (found) return found;
      assert.equal(app.exitCode, null, "the app's test ended early");
    }
    throw new Error("the app's test said nothing in 60 seconds");
  };
  const [, link] = await line(/LINK (\S+)/);
  const url = new URL(link);
  return {
    url, title: "Recorded on this Mac", path: `${root}/videos/${url.pathname.split("/").at(-1)}`,
    async revoke() {
      app.stdin.write("\n");
      assert.equal(await ended, 0);
      assert.match(said, /REVOKED/);
      await rm(dir, { recursive: true });
    },
  };
}

async function browserAs(browser, tokens = []) {
  const context = await browser.newContext({ viewport: { width: 390, height: 820 } });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === base.origin) return route.continue();
    if (!tokens.length || url.origin !== "https://fake-clerk.test" || !url.pathname.startsWith("/npm/")) return route.abort();
    // The real relay verifies the fake Clerk session. Only the third-party browser library is stood in.
    return route.fulfill({
      contentType: "application/javascript",
      headers: { "access-control-allow-origin": "*" },
      body: `window.Clerk = {
        load: async () => {},
        user: { firstName: "Fixture" },
        organization: { id: "org_fake" },
        session: { id: "sess_fixture", getToken: async () => ${JSON.stringify(tokens[0])} },
        redirectWithAuth: async (url) => { location.href = url; }
      };`,
    });
  });
  return context;
}

async function signIn(page) {
  const popup = page.context().waitForEvent("page");
  await page.getByRole("link", { name: "Sign up or log in" }).click();
  const auth = await popup;
  await auth.getByRole("button", { name: "Continue", exact: true }).click();
  await auth.getByRole("heading", { name: "Signed in", exact: true }).waitFor({ timeout: 8000 });
  return auth;
}

const said = (page, text) => page.locator('[role="status"]').filter({ hasText: text }).waitFor({ timeout: 15_000 });
/** The video has loaded whole: it knows its length, it plays, and it is the file that was shared. */
async function plays(page, file) {
  const video = page.locator("video");
  await video.waitFor({ timeout: 20_000 });
  await page.waitForFunction(() => document.querySelector("video").readyState >= 2);
  assert.equal(await page.locator('[role="status"]').innerText(), "");
  assert.ok(await page.locator("progress").isHidden());
  await video.evaluate(async (v) => { v.muted = true; await v.play(); });
  await page.waitForFunction(() => document.querySelector("video").currentTime > 0.1);
  assert.equal(await video.evaluate((v) => v.videoWidth), 320);
  assert.ok(file.length > 2 * CHUNK);
}

const { room } = await (await request("/api/rooms", 201, {
  method: "POST", token: host, body: { org, kind: "project", guest_scope: "project" },
})).json();
const root = `/api/rooms/${room}`;
const directory = process.env.YOKE_SCREENSHOTS || join(tmpdir(), "yoke-shared-video-check");
await mkdir(directory, { recursive: true });
const browser = await chromium.launch();
try {
  const { secret } = await (await request(root + "/invites", 201, { method: "POST", token: host, body: {} })).json();
  const { member } = await (await request(root + "/redeem", 201, { method: "POST", token: guest, body: { invite: secret } })).json();
  await request(`${root}/members/${member}/admit`, 204, { method: "POST", token: host });

  // Two seconds of a moving square, then padding an MP4 reader skips (a `free` box), to fill three chunks.
  const maker = await browser.newPage();
  const recorded = Buffer.from(await maker.evaluate(async () => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 320, height: 180 });
    const draw = canvas.getContext("2d");
    const recorder = new MediaRecorder(canvas.captureStream(25), { mimeType: "video/mp4;codecs=vp9" });
    const parts = [];
    recorder.ondataavailable = (e) => parts.push(e.data);
    const ended = new Promise((r) => { recorder.onstop = r; });
    recorder.start();
    for (const until = performance.now() + 2000; performance.now() < until;) {
      draw.fillStyle = "#15140f"; draw.fillRect(0, 0, 320, 180);
      draw.fillStyle = "#ffb200"; draw.fillRect((performance.now() / 8) % 280, 70, 40, 40);
      await new Promise(requestAnimationFrame);
    }
    recorder.stop();
    await ended;
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
    let text = "";
    for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(text);
  }), "base64");
  await maker.close();
  const padding = randomBytes(2 * CHUNK + 5000);
  padding.writeUInt32BE(padding.length, 0);
  padding.write("free", 4, "latin1");
  const file = Buffer.concat([recorded, padding]);

  const open = await share(root, "anyone", file, "How the <b>board</b> works");
  const members = process.env.YOKE_HOST_TESTS ? await shareFromApp(root, file)
    : { ...await share(root, "members", file, "For the team"), title: "For the team" };
  const shuffled = await share(root, "anyone", file.subarray(0, 2 * CHUNK), "Shuffled", [1, 0]);

  const anonymous = await (await browserAs(browser)).newPage();
  const asked = [];
  anonymous.on("request", (r) => asked.push(r.url()));
  const errors = [];
  anonymous.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await anonymous.goto(open.url.href);
  await plays(anonymous, file);
  assert.equal(await anonymous.locator("h1").innerText(), "How the <b>board</b> works", "the title is text, never markup");
  assert.equal(await anonymous.locator(".project").innerText(), "Fixture project");
  assert.ok(await anonymous.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "fits the phone width");
  assert.ok(!asked.some((url) => url.includes(open.url.hash.slice(3))), "the key never leaves the page");
  assert.deepEqual(errors, []);
  await anonymous.screenshot({ path: join(directory, "video-anyone.png") });
  await anonymous.setViewportSize({ width: 1100, height: 760 });
  await anonymous.screenshot({ path: join(directory, "video-anyone-desktop.png") });

  // A chunk that fails part way keeps what loaded, and Try again goes on from there.
  const shaky = await (await browserAs(browser)).newPage();
  let refuse = true;
  await shaky.route("**/chunks/2", async (route) => {
    if (!refuse) return route.continue();
    // Once the other two have loaded, so only this one is missing.
    await shaky.waitForFunction(() => document.querySelector("progress").value === 2);
    return route.abort();
  });
  await shaky.goto(open.url.href);
  await said(shaky, "Couldn't load the video.");
  refuse = false;
  const again = [];
  shaky.on("request", (r) => again.push(new URL(r.url()).pathname.split("/").at(-1)));
  await shaky.getByRole("button", { name: "Try again" }).click();
  await plays(shaky, file);
  assert.deepEqual(again.filter((n) => /^\d$/.test(n)), ["2"], "only the chunk that failed is asked for again");

  // The host's videos have loaded as often as a day allows.
  const spent = await (await browserAs(browser)).newPage();
  await spent.route("**/chunks/*", (route) => route.fulfill({ status: 429, json: { error: "video_day_limit" } }));
  await spent.goto(open.url.href);
  await said(spent, "Videos from this person have loaded as often as they can today. Try again tomorrow, or log in if you're a project member.");
  await spent.screenshot({ path: join(directory, "video-day-limit.png") });

  // Signed out, then signed in as a member; then as someone who isn't one.
  const signedOut = await (await browserAs(browser, [browserGuest])).newPage();
  await signedOut.goto(members.url.href);
  await said(signedOut, "Only project members can watch this video.");
  assert.equal(await signedOut.locator("h1").innerText(), "Shared video", "a refused reader sees no title");
  await signedOut.screenshot({ path: join(directory, "video-members-signed-out.png") });
  const auth = await signIn(signedOut);
  await auth.getByText("Return to the video tab.", { exact: false }).waitFor();
  await plays(signedOut, file);
  assert.equal(await signedOut.locator("h1").innerText(), members.title);
  const visitor = await (await browserAs(browser, [browserVisitor])).newPage();
  await visitor.goto(members.url.href);
  await said(visitor, "Only project members can watch this video.");
  await signIn(visitor);
  await said(visitor, "This account isn't a member of the project.");
  assert.ok(await visitor.locator("video").isHidden());
  assert.equal(await visitor.locator("h1").innerText(), "Shared video");
  await visitor.screenshot({ path: join(directory, "video-members-refused.png") });

  // Chunks out of order, a wrong key and a missing key open nothing.
  const wrongKey = new URL(open.url);
  wrongKey.hash = "#k=" + randomBytes(32).toString("base64url");
  const noKey = new URL(open.url);
  noKey.hash = "";
  for (const url of [shuffled.url, wrongKey, noKey]) {
    const page = await (await browserAs(browser)).newPage();
    await page.goto(url.href);
    await said(page, "This video is unavailable.");
    assert.ok(await page.locator("video").isHidden());
    await page.close();
  }

  await request(open.path, 204, { method: "DELETE", token: host });
  await request(open.path + "/chunks/0", 404);
  await anonymous.reload();
  await said(anonymous, "This video is unavailable.");
  await anonymous.screenshot({ path: join(directory, "video-revoked.png") });
  if (members.revoke) {
    await members.revoke();
    await request(members.path + "/chunks/0", 404, { token: host });
    await signedOut.reload();
    await said(signedOut, "This video is unavailable.");
    console.log("PASS a video link the app made and revoked.");
  }
  console.log("PASS a video link in Chromium: plays for anyone and for a signed-in member, refused signed out and to a non-member, resumes after a failed chunk, and opens nothing with shuffled chunks, a wrong or missing key, or once revoked.");
  console.log("Screenshots in " + directory);
} finally {
  await browser.close();
  await request(root, 204, { method: "DELETE", token: host });
}
