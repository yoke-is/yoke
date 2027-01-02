// @vitest-environment happy-dom
// The shared item page's own script, run on the page the relay serves: where its Open in app button
// sits, and where it goes for each kind of reader.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatMarkdownCases, chatMarkdownShape } from "./chatMarkdownShape";

// The relay inlines the script as text; here the page is built without it and the script run apart.
vi.mock("../relay/src/shared-item-client.js", () => ({ default: "" }));
vi.mock("../relay/src/shared-video-client.js", () => ({ default: "" }));
vi.mock("../relay/src/shared-link-session.js", async (original) => ({ ...await original<object>(), default: "" }));
// Sign-in is another page, with HTML the Worker bundles; this page only links to it.
vi.mock("../relay/src/sign-in", () => ({
  signInPage: () => new Response("", { headers: { "content-security-policy": "script-src 'nonce-fixture'" } }),
}));
// The page bundles each agent kind's mark; the Worker reads them as text, Vite here as addresses.
vi.mock("./assets/kinds/claudecode.svg", () => ({ default: '<svg style="flex:none" data-mark="claude"><title>Claude Code</title><path d="M0 0h1"/></svg>' }));
vi.mock("./assets/kinds/codex.svg", () => ({ default: '<svg data-mark="codex"></svg>' }));
vi.mock("./assets/kinds/gemini.svg", () => ({ default: '<svg data-mark="gemini"></svg>' }));
vi.mock("./assets/kinds/antigravity.svg", () => ({ default: '<svg data-mark="antigravity"></svg>' }));
vi.mock("./assets/kinds/grok.svg", () => ({ default: '<svg data-mark="grok"></svg>' }));

const ROOM = "0123456789abcdef0123456789abcdef";
const SHARE = "fedcba9876543210fedcba9876543210";
const WEB = "https://app.yoke.test";
const item = { kind: "task", id: "fixture-2.5", title: "Public fixture task", text: "One selected item." };
const target = new URLSearchParams({ room: ROOM, kind: item.kind, id: item.id });

let answers: ((token: string | null) => Response | Promise<Response>)[] = [];
const fetched: (string | null)[] = [];
/** Each call to the relay: where, how, and with whose session. */
const calls: { url: string; method: string; token: string | null }[] = [];
/** Every request the page made: where, how, and its body. */
const requests: { url: string; method: string; body: string | undefined }[] = [];
let linkKey: CryptoKey;
/** The page the relay served, its scripts included. */
let served = "";

/** The snapshot the link holds, when a test shares something other than `item`. */
let snapshot: Record<string, unknown> | null = null;

async function sealed(key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(snapshot ?? item))));
  return btoa(String.fromCharCode(...iv, ...cipher)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Serve the page, open it with the link's key, and run its script. */
async function open(webApp = WEB) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  linkKey = key;
  // Loaded at run time: the page module is Worker code, typed by the relay's own tsconfig.
  const { sharedItemPage } = await vi.importActual<{ sharedItemPage: (room: string, id: string, webApp: string) => Response }>("../relay/src/sharedItemPage");
  const page = await sharedItemPage(ROOM, SHARE, webApp).text();
  document.body.innerHTML = /<body>([\s\S]*?)<script/.exec(page)![1];
  location.hash = "#k=" + btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const seal = await sealed(key);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const token = (init.headers as Record<string, string>).authorization?.replace("Bearer ", "") ?? null;
    fetched.push(token);
    calls.push({ url, method: init.method ?? "GET", token });
    requests.push({ url, method: init.method ?? "GET", body: init.body as string | undefined });
    const answer = answers.shift();
    return answer ? answer(token) : new Response(JSON.stringify({ sealed: seal }), { status: 200 });
  }));
  (globalThis as { __seal?: string }).__seal = seal;
  // The relay puts the renderer ahead of the script; run apart, the script finds it as a global.
  served = page;
  (globalThis as { redactedParts?: unknown }).redactedParts = (await import("./redactedText")).redactedParts;
  await vi.importActual("../relay/src/shared-item-client.js");
}

const member = () => new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal, member: true }), { status: 200 });
const notMember = () => new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal, member: false }), { status: 200 });
const membersOnly = () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
const link = (name: string) => [...document.querySelectorAll<HTMLAnchorElement>("nav a")].find((a) => a.textContent === name);
const status = () => document.querySelector('[role="status"]')!.textContent;

/** Finish sign-in in the "other tab": its session token comes back over the page's channel. */
function signIn(through: HTMLAnchorElement, name?: string, token = "member-session") {
  const channel = /^\/s\/auth\/([0-9a-f]{32})$/.exec(through.getAttribute("href")!)![1];
  const tab = new BroadcastChannel("yoke-item-share:" + channel);
  tab.postMessage({ token, name });
  tab.close();
}

beforeEach(() => {
  vi.resetModules();
  snapshot = null;
  answers = [];
  fetched.length = 0;
  calls.length = 0;
  requests.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

it("puts Open in app at the top right, beside the title and above the message, opening the item in Yoke for Mac", async () => {
  await open();
  await vi.waitFor(() => expect(document.querySelector("article")!.textContent).toBe(item.text));
  const app = link("Open in app")!;
  expect(app.getAttribute("href")).toBe("yoke://shared-item?" + target);
  // The app opens in place, not in a new tab.
  expect(app.target).toBe("");
  const header = document.querySelector("header")!;
  expect(header.querySelector("h1")!.textContent).toBe(item.title);
  expect(app.closest("header")).toBe(header);
  expect(header.compareDocumentPosition(document.querySelector("article")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(link("Open in project")).toBeUndefined();
  // Not signed in here: the browser app is reached by signing in first.
  expect(link("Open in browser")!.getAttribute("href")).toMatch(/^\/s\/auth\/[0-9a-f]{32}$/);
  // The reply box sits under the message, not in the header.
  expect(document.querySelector(".reply")!.previousElementSibling).toBe(document.querySelector("article"));
  app.click();
  expect(status()).toBe("Opening in Yoke for Mac… If it doesn't open, get Yoke for Mac at yoke.is.");
  // Yoke for Mac taking focus clears the note.
  window.dispatchEvent(new Event("blur"));
  expect(status()).toBe("");
  // A note that has since been replaced stays, and clicking again still leaves one note to clear.
  app.click();
  app.click();
  document.querySelector('[role="status"]')!.textContent = "Sign up or log in in the new tab, then return here.";
  window.dispatchEvent(new Event("blur"));
  expect(status()).toBe("Sign up or log in in the new tab, then return here.");
  app.click();
  window.dispatchEvent(new Event("blur"));
  expect(status()).toBe("");
});

it("a signed-in member's click on Open in app opens the item in the app", async () => {
  answers = [membersOnly, member];
  await open();
  await vi.waitFor(() => expect(link("Sign up or log in")).toBeDefined());
  expect(link("Open in app")).toBeUndefined();
  signIn(link("Sign up or log in")!);
  await vi.waitFor(() => expect(link("Open in app")).toBeDefined());
  expect(fetched).toEqual([null, "member-session"]);
  const app = link("Open in app")!;
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  app.dispatchEvent(click);
  // Nothing stops the browser following it: the yoke:// address hands this item to Yoke for Mac.
  expect(click.defaultPrevented).toBe(false);
  expect(app.getAttribute("href")).toBe("yoke://shared-item?" + target);
  expect(status()).toBe("Opening in Yoke for Mac… If it doesn't open, get Yoke for Mac at yoke.is.");
  expect(link("Open in browser")!.getAttribute("href")).toBe(WEB + "/#" + target);
  expect([...document.querySelectorAll("nav a")].map((a) => a.textContent)).toEqual(["Open in app", "Open in browser"]);
});

it("a reader signed in here with an account that isn't a member still gets the app, which checks its own account", async () => {
  answers = [(t) => (t ? notMember() : new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal }), { status: 200 })), notMember];
  await open();
  await vi.waitFor(() => expect(link("Open in browser")).toBeDefined());
  signIn(link("Open in browser")!);
  await vi.waitFor(() => expect(status()).toBe("This account isn't a member of this project. Ask a project member to add you."));
  expect([...document.querySelectorAll("nav a")].map((a) => a.textContent)).toEqual(["Open in app"]);
  expect(link("Open in app")!.getAttribute("href")).toBe("yoke://shared-item?" + target);
});

it("without a browser app, a signed-in member gets only Open in app", async () => {
  answers = [membersOnly, member];
  await open("");
  await vi.waitFor(() => expect(link("Sign up or log in")).toBeDefined());
  signIn(link("Sign up or log in")!);
  await vi.waitFor(() => expect(link("Open in app")).toBeDefined());
  expect([...document.querySelectorAll("nav a")].map((a) => a.textContent)).toEqual(["Open in app"]);
});

it("without a browser app, a reader who isn't signed in gets only Open in app", async () => {
  await open("");
  await vi.waitFor(() => expect(link("Open in app")).toBeDefined());
  expect([...document.querySelectorAll("nav a")].map((a) => a.textContent)).toEqual(["Open in app"]);
});

const JOIN = `/api/rooms/${ROOM}/shares/${SHARE}/join`;
const json = (body: unknown, code = 200) => () => new Response(JSON.stringify(body), { status: code });
const notMemberOf = () => new Response(JSON.stringify({ error: "not_member" }), { status: 403 });
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name);
const dialog = () => document.querySelector("dialog")!;
/** The X in the join prompt's corner. */
const closeButton = () => dialog().querySelector<HTMLButtonElement>('button[aria-label="Close"]');

/** Sign in from the page's own link, as a reader who isn't a member, standing as `standing` says. */
async function signedInNonMember(standing: string, ...after: typeof answers) {
  answers = [() => new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal }), { status: 200 }), notMember, json({ status: standing }), ...after];
  await open();
  await vi.waitFor(() => expect(link("Open in browser")).toBeDefined());
  signIn(link("Open in browser")!);
  await vi.waitFor(() => expect(calls.some((c) => c.url === JOIN)).toBe(true));
}

/** Post opens the join prompt for a reader who isn't a member. */
function pressPost() {
  document.querySelector<HTMLTextAreaElement>(".reply textarea")!.value = "Can I help?";
  button("Post")!.click();
  return dialog();
}

it("sends a reader who isn't signed in to sign in before they can ask to join", async () => {
  await open();
  await vi.waitFor(() => expect(button("Post")).toBeDefined());
  const prompt = pressPost();
  // The whole prompt: a link sealed before snapshots named their project says "this project".
  expect(prompt.textContent).toBe("Join this project to commentSign upLog in");
  expect([...prompt.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["Sign up", "Log in"]);
  expect(button("Request to join")).toBeUndefined();
  // Nobody signed in: the page never asks the relay about joining.
  expect(calls.some((c) => c.url === JOIN)).toBe(false);
});

it("names the project in the join prompt, which closes with the X in its corner and keeps the draft", async () => {
  snapshot = { ...item, project: "Garden planner" };
  await open();
  await vi.waitFor(() => expect(button("Post")).toBeDefined());
  const prompt = pressPost();
  expect(prompt.open).toBe(true);
  expect(prompt.querySelector("h2")!.textContent).toBe("Join Garden planner to comment");
  expect(prompt.textContent).toBe("Join Garden planner to commentSign upLog in");
  // Set apart, so a name written right to left can't reorder the words around it.
  expect(prompt.querySelector("h2 bdi")!.textContent).toBe("Garden planner");
  expect(button("Not now")).toBeUndefined();
  closeButton()!.click();
  expect(prompt.open).toBe(false);
  expect(document.querySelector<HTMLTextAreaElement>(".reply textarea")!.value).toBe("Can I help?");
});

it("blurs what was hidden in the project's name in the join prompt too", async () => {
  snapshot = { ...item, level: "full", project: "\uE000n6\uE001 planner" };
  await open();
  await vi.waitFor(() => expect(button("Post")).toBeDefined());
  const heading = pressPost().querySelector("h2")!;
  expect(heading.querySelector(".redacted")!.getAttribute("aria-label")).toBe("Hidden name");
  expect(heading.textContent).not.toMatch(/[\uE000\uE001]/);
  expect(heading.textContent).toMatch(/^Join .* planner to comment$/);
});

it("lets a signed-in reader who isn't a member ask the owners, once, with their session", async () => {
  await signedInNonMember("none", json({ status: "requested" }, 201));
  expect(calls.find((c) => c.url === JOIN)).toEqual({ url: JOIN, method: "GET", token: "member-session" });
  const prompt = pressPost();
  expect(prompt.textContent).toContain("Request to join and the owner and Admins will see it in Yoke");
  button("Request to join")!.click();
  await vi.waitFor(() => expect(prompt.querySelector("p")!.textContent).toBe("Requested: the owner and Admins will see it in Yoke."));
  expect(calls.filter((c) => c.method === "POST")).toEqual([{ url: JOIN, method: "POST", token: "member-session" }]);
  expect(button("Request to join")).toBeUndefined();
  expect(status()).toBe("Requested: the owner and Admins will see it in Yoke.");
  // The draft stays where it was.
  expect(document.querySelector<HTMLTextAreaElement>(".reply textarea")!.value).toBe("Can I help?");
});

it("says so when the reader already asked, or is waiting to be let in, and offers no second request", async () => {
  await signedInNonMember("requested");
  await vi.waitFor(() => expect(status()).toBe("Requested: the owner and Admins will see it in Yoke."));
  expect(pressPost().textContent).toContain("Requested: the owner and Admins will see it in Yoke. Once you're in, open this item in Yoke to reply.");
  expect(button("Request to join")).toBeUndefined();
  expect(calls.filter((c) => c.method === "POST")).toEqual([]);

  vi.resetModules();
  calls.length = 0;
  await signedInNonMember("waiting");
  await vi.waitFor(() => expect(status()).toBe("Waiting for the owner to let you in."));
  expect(button("Request to join")).toBeUndefined();
});

it("never asks to join for a member, who opens the item instead", async () => {
  answers = [membersOnly, member];
  await open();
  await vi.waitFor(() => expect(link("Sign up or log in")).toBeDefined());
  signIn(link("Sign up or log in")!);
  await vi.waitFor(() => expect(link("Open in app")).toBeDefined());
  expect(calls.some((c) => c.url === JOIN)).toBe(false);
  expect(button("Request to join")).toBeUndefined();
  // A member's Post sends the reply to the project's chat (tests below), never the join prompt.
  expect(button("Post")).toBeDefined();
});

it("offers Request to join on a members-only item a signed-in reader can't open", async () => {
  answers = [membersOnly, notMemberOf, json({ status: "none" }), json({ status: "requested" }, 201)];
  await open();
  await vi.waitFor(() => expect(link("Sign up or log in")).toBeDefined());
  signIn(link("Sign up or log in")!);
  await vi.waitFor(() => expect(button("Request to join")).toBeDefined());
  expect(status()).toBe("Ask the person who sent the link to admit you to the project, or request to join.");
  button("Request to join")!.click();
  await vi.waitFor(() => expect(status()).toBe("Requested: the owner and Admins will see it in Yoke."));
  expect(button("Request to join")).toBeUndefined();
});

it("says plainly when the owners have too many requests or this network asked too often", async () => {
  await signedInNonMember("none", json({ error: "requests_full" }, 429), json({ error: "rate_limited" }, 429));
  const prompt = pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(prompt.querySelector("p")!.textContent).toBe("This project has too many requests waiting. Ask the person who sent you this link to add you."));
  expect(button("Request to join")!.disabled).toBe(false);
  button("Request to join")!.click();
  await vi.waitFor(() => expect(prompt.querySelector("p")!.textContent).toBe("Too many requests to join from this network. Try again later."));
});

const again = () => [...document.querySelectorAll<HTMLAnchorElement>("a")].filter((a) => a.textContent === "Log in again");

it("sends the request after a fresh sign-in when the page's session had expired", async () => {
  const expired = json({ error: "unauthorized" }, 401);
  await signedInNonMember("none", expired, expired, notMember, json({ status: "none" }), json({ status: "requested" }, 201));
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  expect(dialog().querySelector("p")!.textContent).toBe("Your sign-in here expired. Log in again in the new tab, and the request goes then.");
  // The open prompt makes the page behind it inert, so the link is in the prompt, and only once.
  expect(again()[0].closest("dialog")).toBe(dialog());
  button("Request to join")!.click();
  await vi.waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(2));
  await vi.waitFor(() => expect(button("Request to join")!.disabled).toBe(false));
  expect(again()).toHaveLength(1);
  signIn(again()[0]);
  await vi.waitFor(() => expect(status()).toBe("Requested: the owner and Admins will see it in Yoke."));
  const posts = calls.filter((c) => c.method === "POST");
  expect(posts.map((c) => c.token)).toEqual(["member-session", "member-session", "member-session"]);
  expect(again()).toHaveLength(0);
});

it("sends nothing after a later sign-in once the reader closed the prompt with its X", async () => {
  await signedInNonMember("none", json({ error: "unauthorized" }, 401), notMember, json({ status: "none" }));
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  const through = again()[0];
  closeButton()!.click();
  expect(again()).toHaveLength(0);
  signIn(through);
  await vi.waitFor(() => expect(calls.filter((c) => c.url === JOIN && c.method === "GET")).toHaveLength(2));
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
});

const nameless = json({ error: "name_needed" }, 409);
const accountCalls = () => requests.filter((r) => r.url === "/api/account");
const joinPosts = () => requests.filter((r) => r.url === JOIN && r.method === "POST");
const nameBox = () => dialog().querySelector<HTMLInputElement>('input[name="name"]');
const nameError = () => dialog().querySelector('[role="alert"]')!.textContent;
const NAME_FIRST = "Add your name on the shared item page to send the request.";
const REQUESTED = "Requested: the owner and Admins will see it in Yoke.";
const NOT_SENT = "The request wasn't sent: this account has no name yet. Request to join again to add one.";

/** A reader with no name has pressed Request to join, and the prompt now asks for one. */
async function askedForName(...after: typeof answers) {
  await signedInNonMember("none", nameless, ...after);
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(nameBox()).not.toBeNull());
}
function saveAs(name: string) {
  nameBox()!.value = name;
  button("Save and request")!.click();
}

it("asks a reader whose account has no name for one, saves it, then sends the same request", async () => {
  await askedForName(json({ name: "Nora Quill", photo: null }), json({ status: "requested" }, 201));
  expect(dialog().querySelector("h2")!.textContent).toBe("Add your name to ask to join");
  expect(dialog().querySelector("p")!.textContent).toBe(
    "The owner and Admins see it with your request, and so does everyone in the projects you are in, now or later. It is saved to your Yoke account.");
  expect(status()).toBe(NAME_FIRST);
  saveAs("  ");
  expect(nameError()).toBe("Enter a name.");
  expect(accountCalls()).toEqual([]);
  saveAs(" Nora Quill ");
  await vi.waitFor(() => expect(status()).toBe(REQUESTED));
  expect(accountCalls()).toEqual([{ url: "/api/account", method: "PATCH", body: '{"name":"Nora Quill"}' }]);
  expect(joinPosts().map((r) => r.body)).toEqual(['{"asks_name":true}', '{"asks_name":true}']);
  expect(calls.slice(-2).map((c) => c.token)).toEqual(["member-session", "member-session"]);
  expect(nameBox()).toBeNull();
  expect(button("Request to join")).toBeUndefined();
  expect(document.querySelector(".account")!.textContent).toContain("Nora Quill");
  expect(document.querySelector<HTMLTextAreaElement>(".reply textarea")!.value).toBe("Can I help?");
});

it("asks for a name from the members-only page's Request to join too, and takes the button away once sent", async () => {
  answers = [membersOnly, notMemberOf, json({ status: "none" }), nameless, json({ name: "Nora" }), json({ status: "requested" }, 201)];
  await open();
  await vi.waitFor(() => expect(link("Sign up or log in")).toBeDefined());
  signIn(link("Sign up or log in")!);
  await vi.waitFor(() => expect(button("Request to join")).toBeDefined());
  button("Request to join")!.click();
  await vi.waitFor(() => expect(dialog().open).toBe(true));
  saveAs("Nora");
  await vi.waitFor(() => expect(status()).toBe(REQUESTED));
  expect(button("Request to join")).toBeUndefined();
});

it.each([
  ["its X", () => closeButton()!.click()],
  ["Esc", () => { dialog().dispatchEvent(new Event("cancel")); dialog().close(); }],
])("sends nothing once the reader closes the question for a name with %s", async (_how, close) => {
  await askedForName();
  nameBox()!.value = "Nora";
  close();
  await new Promise((r) => setTimeout(r, 20));
  expect(dialog().open).toBe(false);
  expect(accountCalls()).toEqual([]);
  expect(joinPosts()).toHaveLength(1);
});

it("doesn't send the request, or ask again, when the reader closes the prompt while something is on its way", async () => {
  let answer!: (r: Response) => void;
  const held = () => new Promise<Response>((r) => { answer = r; });
  // While the name is being saved.
  await askedForName(held);
  saveAs("Nora");
  await vi.waitFor(() => expect(accountCalls()).toHaveLength(1));
  closeButton()!.click();
  answer(json({ name: "Nora" })());
  await vi.waitFor(() => expect(status()).toBe("Your name is saved, but the request wasn't sent."));
  expect(joinPosts()).toHaveLength(1);
  // While the relay is working out that there is no name.
  answers = [held];
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(joinPosts()).toHaveLength(2));
  closeButton()!.click();
  answer(nameless());
  await new Promise((r) => setTimeout(r, 20));
  expect(dialog().open).toBe(false);
});

it.each([
  ["says the old sign-in expired", json({ error: "unauthorized" }, 401)],
  ["says that account has no name", nameless],
  ["never arrives", () => { throw new TypeError("offline"); }],
] as const)("an earlier request's answer changes nothing once a new sign-in has sent its own: it %s", async (_what, late) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  await signedInNonMember("none", json({ error: "unauthorized" }, 401));
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  const link = again()[0];
  answers = [() => gate.then(late)];
  button("Request to join")!.click();
  await vi.waitFor(() => expect(joinPosts()).toHaveLength(2));
  answers = [notMember, json({ status: "none" }), json({ status: "requested" }, 201)];
  const tab = new BroadcastChannel("yoke-item-share:" + link.getAttribute("href")!.split("/").at(-1));
  tab.postMessage({ token: "newer-session" });
  await vi.waitFor(() => expect(status()).toBe(REQUESTED));
  tab.close();
  release();
  await new Promise((r) => setTimeout(r, 20));
  expect(status()).toBe(REQUESTED);
  expect(again()).toHaveLength(0);
  expect(dialog().open).toBe(false);
  expect(joinPosts()).toHaveLength(3);
});

/** The first request found the sign-in expired; a second is held until `release`, with a new sign-in open in `tab`. */
async function askedAgainWhileSigningIn(late: () => Response) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  await signedInNonMember("none", json({ error: "unauthorized" }, 401));
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  const tab = new BroadcastChannel("yoke-item-share:" + again()[0].getAttribute("href")!.split("/").at(-1));
  const done = new Promise((r) => tab.addEventListener("message", (event) => event.data?.done && r(null)));
  answers = [() => gate.then(late)];
  button("Request to join")!.click();
  await vi.waitFor(() => expect(joinPosts()).toHaveLength(2));
  return { tab, done, release };
}
const settled = () => new Promise((r) => setTimeout(r, 20));

it.each([
  ["has no name", nameless],
  ["has an expired sign-in", json({ error: "unauthorized" }, 401)],
])("a member's new sign-in isn't asked anything when the earlier account %s", async (_what, late) => {
  const { tab, done, release } = await askedAgainWhileSigningIn(late);
  answers = [member];
  tab.postMessage({ token: "member-now" });
  await done;
  release();
  await settled();
  expect(dialog().open).toBe(false);
  expect(again()).toHaveLength(0);
  expect(status()).toBe("");
  tab.close();
});

it("an earlier account's missing name asks nothing while the new sign-in's item is still being read", async () => {
  const { tab, done, release } = await askedAgainWhileSigningIn(nameless);
  let read!: (r: Response) => void;
  answers = [() => new Promise<Response>((r) => { read = r; }), json({ status: "none" }), json({ status: "requested" }, 201)];
  tab.postMessage({ token: "newer-session" });
  await vi.waitFor(() => expect(fetched.at(-1)).toBe("newer-session"));
  release();
  await settled();
  expect(dialog().open).toBe(false);
  read(notMember());
  await done;
  expect(status()).toBe(REQUESTED);
  expect(dialog().open).toBe(false);
  expect(joinPosts()).toHaveLength(3);
  tab.close();
});

it("an earlier account's place in the project isn't told to the account that signed in since", async () => {
  answers = [membersOnly, notMemberOf, json({ status: "none" }), json({ error: "unauthorized" }, 401)];
  await open();
  await vi.waitFor(() => expect(link("Sign up or log in")).toBeDefined());
  signIn(link("Sign up or log in")!);
  await vi.waitFor(() => expect(button("Request to join")).toBeDefined());
  button("Request to join")!.click();
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  const tab = new BroadcastChannel("yoke-item-share:" + again()[0].getAttribute("href")!.split("/").at(-1));
  const done = new Promise((r) => tab.addEventListener("message", (event) => event.data?.done && r(null)));
  let standing!: (r: Response) => void;
  answers = [json({ error: "already_member" }, 409), () => new Promise<Response>((r) => { standing = r; })];
  await vi.waitFor(() => expect(button("Request to join")!.disabled).toBe(false));
  button("Request to join")!.click();
  await vi.waitFor(() => expect(standing).toBeDefined());
  answers = [member];
  tab.postMessage({ token: "member-now" });
  await done;
  standing(json({ status: "none" })());
  await settled();
  expect(status()).toBe("");
  tab.close();
});

it("a member's sign-in ends a request waiting on one, so no later account sends it unasked", async () => {
  await signedInNonMember("none", json({ error: "unauthorized" }, 401));
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  const memberTab = new BroadcastChannel("yoke-item-share:" + again()[0].getAttribute("href")!.split("/").at(-1));
  const memberDone = new Promise((r) => memberTab.addEventListener("message", (event) => event.data?.done && r(null)));
  answers = [member];
  memberTab.postMessage({ token: sessionToken(60) });
  await memberDone;
  answers = [membersOnly];
  document.querySelector<HTMLTextAreaElement>(".reply textarea")!.value = "Mine";
  button("Post")!.click();
  await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeDefined());
  const before = joinPosts().length;
  answers = [notMember, json({ status: "none" }), json({ status: "requested" }, 201)];
  const tab = new BroadcastChannel("yoke-item-share:" + link("Sign up or log in to post")!.getAttribute("href")!.split("/").at(-1));
  const done = new Promise((r) => tab.addEventListener("message", (event) => event.data?.done && r(null)));
  tab.postMessage({ token: "someone-else" });
  await done;
  await settled();
  expect(joinPosts()).toHaveLength(before);
  memberTab.close();
  tab.close();
});

it("a name given up on while a fresh token was awaited says nothing over the sign-in made since", async () => {
  await askedForName(json({ error: "unauthorized" }, 401));
  saveAs("Nora");
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  const listen = (href: string) => new BroadcastChannel("yoke-item-share:" + href.split("/").at(-1));
  // A sign-in about to run out, whose tab is slow to give a fresh one.
  const first = listen(again()[0].getAttribute("href")!);
  let ask: string | undefined;
  const firstDone = new Promise((r) => first.addEventListener("message", (event) => {
    if (event.data?.done) r(null);
    if (event.data?.ask) ask = event.data.ask;
  }));
  answers = [notMember, json({ status: "none" }), json({ error: "unauthorized" }, 401)];
  first.postMessage({ token: sessionToken(5) });
  await firstDone;
  // Its waiting request found that expired too: ask again, now with no name, and leave a sign-in link open.
  pressPost();
  answers = [json({ error: "unauthorized" }, 401)];
  button("Request to join")!.click();
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  const second = listen(again()[0].getAttribute("href")!);
  const secondDone = new Promise((r) => second.addEventListener("message", (event) => event.data?.done && r(null)));
  await vi.waitFor(() => expect(button("Request to join")!.disabled).toBe(false));
  answers = [nameless];
  button("Request to join")!.click();
  await vi.waitFor(() => expect(nameBox()).not.toBeNull());
  // The new sign-in replaces the tab that was asked, so the wait for it ends only at its limit.
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    saveAs("Nora");
    await vi.waitFor(() => expect(ask).toBeDefined());
    closeButton()!.click();
    answers = [member];
    second.postMessage({ token: "member-now" });
    await secondDone;
    expect(button("Saving…")!.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(button("Save and request")).toBeDefined();
    expect(status()).toBe("");
    expect(accountCalls()).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    first.close();
    second.close();
  }
});

it("a save that never arrives says nothing over a sign-in made since the prompt was closed", async () => {
  await askedForName(json({ error: "unauthorized" }, 401));
  saveAs("Nora");
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  const tab = new BroadcastChannel("yoke-item-share:" + again()[0].getAttribute("href")!.split("/").at(-1));
  const done = new Promise((r) => tab.addEventListener("message", (event) => event.data?.done && r(null)));
  let fail!: (e: Error) => void;
  answers = [() => new Promise<Response>((_, reject) => { fail = reject; })];
  saveAs("Nora");
  await vi.waitFor(() => expect(accountCalls()).toHaveLength(2));
  closeButton()!.click();
  answers = [member];
  tab.postMessage({ token: "member-now" });
  await done;
  fail(new TypeError("offline"));
  await settled();
  expect(status()).toBe("");
  tab.close();
});

describe("while a name is being saved", () => {
  const saved = json({ name: "Nora" });
  const failed = json({ error: "identity_unavailable" }, 503);
  let answer!: (r: Response) => void;
  const held = () => new Promise<Response>((r) => { answer = r; });
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("closing the prompt sends no request when the save then fails, and says the name wasn't saved", async () => {
    await askedForName(held);
    saveAs("Nora");
    await vi.waitFor(() => expect(accountCalls()).toHaveLength(1));
    dialog().dispatchEvent(new Event("cancel"));
    dialog().close();
    answer(failed());
    await vi.waitFor(() => expect(status()).toBe("Couldn't save your name. Try again."));
    expect(joinPosts()).toHaveLength(1);
    expect(dialog().open).toBe(false);
  });

  it.each([
    ["the relay refuses the name", [held], json({ error: "bad_name" }, 400)],
    ["the request still finds no name", [saved, held], nameless],
  ])("the name can't be edited, and closing the prompt before %s says the request wasn't sent", async (_when, onTheWay, end) => {
    await askedForName(...onTheWay);
    saveAs("Nora");
    await vi.waitFor(() => expect(accountCalls().length + joinPosts().length).toBe(1 + onTheWay.length));
    expect(nameBox()!.readOnly).toBe(true);
    closeButton()!.click();
    answer(end());
    await vi.waitFor(() => expect(status()).toBe(NOT_SENT));
    expect(dialog().open).toBe(false);
  });

  it.each([["saves", saved, 2], ["fails", failed, 1]] as const)("a second Enter saves nothing more when it %s", async (_how, end, posts) => {
    await askedForName(held, json({ status: "requested" }, 201));
    saveAs("Nora");
    await vi.waitFor(() => expect(accountCalls()).toHaveLength(1));
    dialog().querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await settle();
    expect(accountCalls()).toHaveLength(1);
    answer(end());
    await settle();
    expect(accountCalls()).toHaveLength(1);
    expect(joinPosts()).toHaveLength(posts);
  });

  it.each([["saves", saved], ["fails", failed], ["finds the old sign-in expired", json({ error: "unauthorized" }, 401)]] as const)("a new sign-in sends the one request itself, whether the earlier save then %s", async (_how, end) => {
    await askedForName(json({ error: "unauthorized" }, 401));
    saveAs("Nora");
    await vi.waitFor(() => expect(again()).toHaveLength(1));
    const link = again()[0];
    answers = [held];
    saveAs("Nora");
    await vi.waitFor(() => expect(accountCalls()).toHaveLength(2));
    answers = [notMember, json({ status: "none" }), json({ status: "requested" }, 201)];
    const tab = new BroadcastChannel("yoke-item-share:" + link.getAttribute("href")!.split("/").at(-1));
    tab.postMessage({ token: "newer-session" });
    await vi.waitFor(() => expect(status()).toBe(REQUESTED));
    tab.close();
    expect(calls.at(-1)!.token).toBe("newer-session");
    answer(end());
    await settle();
    expect(joinPosts()).toHaveLength(2);
    expect(status()).toBe(REQUESTED);
    expect(dialog().open).toBe(false);
    expect(again()).toHaveLength(0);
  });
});

it("says why a name wasn't saved, keeps what was typed, and lets the reader try again", async () => {
  const bad = "Type a name people can see, up to 40 characters and not an email address.";
  await askedForName(
    json({ error: "bad_name" }, 400), json({ error: "name_refused" }, 422), json({ error: "rate_limited" }, 429),
    json({ error: "identity_unavailable" }, 503), () => { throw new TypeError("offline"); },
    json({ name: "" }), nameless, json({ name: "Nora" }), json({ error: "requests_full" }, 429),
  );
  for (const said of [
    bad, bad, "Too many tries just now. Wait a minute, then try again.", "Couldn't save your name. Try again.",
    "Couldn't save your name. Check your connection and try again.",
    // Saved, but still nothing others can see: the question stays, without starting over.
    bad,
    "This project has too many requests waiting. Ask the person who sent you this link to add you.",
  ]) {
    saveAs("nora@example.com");
    expect(nameError()).toBe("");
    await vi.waitFor(() => expect(nameError()).toBe(said));
    expect(nameBox()!.value).toBe("nora@example.com");
    expect(button("Save and request")!.disabled).toBe(false);
    expect(nameBox()!.readOnly).toBe(false);
  }
});

it.each([["the same account finds", "user_1", "Nora"], ["another account doesn't find", "user_2", ""]])("%s the name typed before a new sign-in", async (_who, next, offered) => {
  const expired = json({ error: "unauthorized" }, 401);
  await askedForName(expired);
  for (const sub of ["user_1", next]) {
    saveAs("Nora");
    await vi.waitFor(() => expect(again()).toHaveLength(1));
    answers = [notMember, json({ status: "none" }), nameless, nameless, expired];
    signIn(again()[0], undefined, sessionToken(60, sub));
    await vi.waitFor(() => expect(status()).toBe(NOT_SENT));
    pressPost();
    button("Request to join")!.click();
    await vi.waitFor(() => expect(nameBox()).not.toBeNull());
  }
  expect(nameBox()!.value).toBe(offered);
});

it("asks for a sign-in again when it ran out before the name was saved, then for the name at the next press, with what was typed", async () => {
  await askedForName(json({ error: "unauthorized" }, 401), notMember, json({ status: "none" }), nameless);
  saveAs("Nora");
  await vi.waitFor(() => expect(nameError()).toBe("Your sign-in here expired, so your name wasn't saved. Log in again in the new tab."));
  expect(again()).toHaveLength(1);
  expect(again()[0].closest("dialog")).toBe(dialog());
  signIn(again()[0]);
  // Sent by itself, so it opens nothing over what the reader may be typing by then.
  await vi.waitFor(() => expect(status()).toBe(NOT_SENT));
  expect(joinPosts()).toHaveLength(2);
  expect(dialog().open).toBe(false);
  answers = [nameless];
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(nameBox()?.value).toBe("Nora"));
  expect(accountCalls()).toHaveLength(1);
});

it("leaves no request waiting on a sign-in when the prompt was closed before the save found the old one expired", async () => {
  let answer!: (r: Response) => void;
  await askedForName(() => new Promise<Response>((r) => { answer = r; }));
  saveAs("Nora");
  await vi.waitFor(() => expect(accountCalls()).toHaveLength(1));
  closeButton()!.click();
  answer(json({ error: "unauthorized" }, 401)());
  await vi.waitFor(() => expect(status()).toBe("Couldn't save your name. Try again."));
  expect(again()).toHaveLength(0);
  expect(joinPosts()).toHaveLength(1);
});

it("keeps the keyboard in the name while it saves, says so, and ties what went wrong to it", async () => {
  let answer!: (r: Response) => void;
  await askedForName(() => new Promise<Response>((r) => { answer = r; }), json({ name: "Nora" }), json({ status: "requested" }, 201));
  nameBox()!.value = "nora@example.com";
  button("Save and request")!.focus();
  button("Save and request")!.click();
  expect(button("Saving…")!.disabled).toBe(true);
  expect(document.activeElement).toBe(nameBox());
  await vi.waitFor(() => expect(accountCalls()).toHaveLength(1));
  answer(json({ error: "bad_name" }, 400)());
  await vi.waitFor(() => expect(button("Save and request")).toBeDefined());
  expect(document.activeElement).toBe(nameBox());
  expect(nameBox()!.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(nameBox()!.getAttribute("aria-describedby")!)!.textContent).toBe(nameError());
  saveAs("Nora");
  expect(nameBox()!.hasAttribute("aria-invalid")).toBe(false);
  await vi.waitFor(() => expect(status()).toBe(REQUESTED));
  expect(document.activeElement).toBe(closeButton());
  expect(document.getElementById(closeButton()!.getAttribute("aria-describedby")!)!.textContent).toContain(REQUESTED);
});

it("tells a reader who is waiting to be let in so, when their request finds them already listed", async () => {
  await signedInNonMember("none", json({ error: "already_member" }, 409), json({ status: "waiting" }));
  const prompt = pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(prompt.querySelector("p")!.textContent).toBe("Waiting for the owner to let you in."));
  expect(button("Request to join")).toBeUndefined();
  expect(status()).toBe("Waiting for the owner to let you in.");
});

it("takes the request back when the reader closes the prompt with Esc", async () => {
  await signedInNonMember("none", json({ error: "unauthorized" }, 401), notMember, json({ status: "none" }));
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  const through = again()[0];
  // Esc fires the dialog's cancel, not the X's click.
  dialog().dispatchEvent(new Event("cancel"));
  expect(again()).toHaveLength(0);
  signIn(through);
  await vi.waitFor(() => expect(calls.filter((c) => c.url === JOIN && c.method === "GET")).toHaveLength(2));
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
});

it.each([
  // The prompt's last button is the one that closes it.
  ["its button", () => [...dialog().querySelectorAll("button")].at(-1)!.click()],
  // The browser fires cancel on Esc, then closes the prompt.
  ["Esc", () => { dialog().dispatchEvent(new Event("cancel")); dialog().close(); }],
])("sends nothing later when the reader closed the prompt with %s before the relay said their session had expired", async (_how, close) => {
  let answer!: (response: Response) => void;
  const held = new Promise<Response>((done) => { answer = done; });
  await signedInNonMember("none", () => held, notMember, json({ status: "none" }), json({ status: "requested" }, 201));
  const prompt = pressPost();
  button("Request to join")!.click();
  const posts = () => calls.filter((c) => c.method === "POST").length;
  await vi.waitFor(() => expect(posts()).toBe(1));
  close();
  expect(prompt.open).toBe(false);
  answer(json({ error: "unauthorized" }, 401)());
  await vi.waitFor(() => expect(prompt.querySelector("p")!.textContent).toMatch(/^Your sign-in here expired/));
  const offered = again();
  if (offered[0]) {
    signIn(offered[0]);
    await vi.waitFor(() => expect(status()).toBe("Requested: the owners will see it in Yoke."));
  }
  expect({ offered: offered.length, posts: posts() }).toEqual({ offered: 0, posts: 1 });
  expect(prompt.querySelector("p")!.textContent).toBe("Your sign-in here expired, so the request wasn't sent.");
});

it("tells an admitted member whose request finds them listed to open the item in Yoke", async () => {
  await signedInNonMember("none", json({ error: "already_member" }, 409), json({ status: "member" }));
  const prompt = pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(prompt.querySelector("p")!.textContent).toBe("This account is already in the project. Open this item in Yoke."));
  expect(button("Request to join")).toBeUndefined();
});

/** What a reply the page posted says, opened with the link's key as the host's Yoke opens it. */
async function opened(body: string): Promise<{ id: string; text: unknown }> {
  const { id, sealed } = JSON.parse(body) as { id: string; sealed: string };
  const bytes = Uint8Array.from(atob(sealed.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, linkKey, bytes.subarray(12));
  return { id, ...JSON.parse(new TextDecoder().decode(plain)) };
}

const replyBox = () => document.querySelector<HTMLTextAreaElement>(".reply textarea")!;
const postButton = () => document.querySelector<HTMLButtonElement>(".reply button")!;
const replyStatus = () => document.querySelector(".reply-status")?.textContent;
const sent = () => [...document.querySelectorAll(".sent li")].map((li) => li.textContent);
const accepted = () => new Response(JSON.stringify({ status: "sent" }), { status: 202 });

async function signedInMember() {
  answers = [membersOnly, member];
  await open();
  await vi.waitFor(() => expect(link("Sign up or log in")).toBeDefined());
  signIn(link("Sign up or log in")!);
  await vi.waitFor(() => expect(link("Open in app")).toBeDefined());
}

it("a signed-in member's reply goes to the project's chat, sealed with the link's key, and shows as sent", async () => {
  await signedInMember();
  replyBox().value = "  Ship it on Friday  ";
  answers = [accepted];
  postButton().click();
  await vi.waitFor(() => expect(sent()).toEqual(["Ship it on Friday"]));
  const posted = requests.at(-1)!;
  expect(posted.url).toBe(`/api/rooms/${ROOM}/shares/${SHARE}/reply`);
  expect(posted.method).toBe("POST");
  expect(fetched.at(-1)).toBe("member-session");
  // The relay sees no words: only an id and the sealed reply.
  expect(posted.body).not.toContain("Ship it");
  const reply = await opened(posted.body!);
  expect(reply.text).toBe("Ship it on Friday");
  expect(reply.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(replyBox().value).toBe("");
  expect(replyStatus()).toBe("Sent to the project. The owner's Yoke posts it in the chat when it's online.");
  expect(document.querySelector("dialog")!.open).toBe(false);
  // The app is still there to open it in.
  expect(link("Open in app")!.getAttribute("href")).toBe("yoke://shared-item?" + target);
});

it("when the page's sign-in has lapsed, signing in again posts the same reply once", async () => {
  await signedInMember();
  replyBox().value = "Later";
  answers = [membersOnly];
  postButton().click();
  await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeDefined());
  expect(replyStatus()).toBe("Log in again in the new tab to post your reply. It stays here until then.");
  expect(replyBox().value).toBe("Later");
  const first = await opened(requests.at(-1)!.body!);
  answers = [member, accepted];
  signIn(link("Sign up or log in to post")!);
  await vi.waitFor(() => expect(sent()).toEqual(["Later"]));
  // The same id, so the host's Yoke takes it once even if the first one had gone through.
  expect((await opened(requests.at(-1)!.body!)).id).toBe(first.id);
  expect(link("Sign up or log in to post")).toBeUndefined();
});

it("a Viewer's reply is refused and kept to copy; a failed send can be tried again", async () => {
  await signedInMember();
  replyBox().value = "First try";
  answers = [() => { throw new Error("offline"); }];
  postButton().click();
  await vi.waitFor(() => expect(replyStatus()).toBe("Your reply didn't send. Try again."));
  expect(postButton().disabled).toBe(false);
  expect(sent()).toEqual([]);
  answers = [() => new Response(JSON.stringify({ error: "viewer" }), { status: 403 })];
  postButton().click();
  await vi.waitFor(() => expect(document.querySelector("#reply-note")?.textContent).toBe("Viewers can't post in this project. Your draft is kept here to copy."));
  expect(replyBox().value).toBe("First try");
  expect(replyBox().readOnly).toBe(true);
  expect(document.querySelector(".reply button")).toBeNull();
});

it("a reader who isn't a member posts nothing: Post asks them to join", async () => {
  await open();
  await vi.waitFor(() => expect(document.querySelector("article")!.textContent).toBe(item.text));
  replyBox().value = "Hello";
  postButton().click();
  expect(document.querySelector("dialog")!.open).toBe(true);
  expect(requests.every((r) => r.method === "GET")).toBe(true);
});

it("a reply too long for the relay isn't sent, and says so", async () => {
  await signedInMember();
  const before = requests.length;
  // Under 4,000 characters, but over the relay's size once each takes 3 bytes.
  replyBox().value = "界".repeat(3500);
  postButton().click();
  await vi.waitFor(() => expect(replyStatus()).toBe("This reply is too long to send. Shorten it and post again."));
  expect(requests.length).toBe(before);
  // The largest reply the page sends still fits the relay's 12 KiB of base64.
  // 2,996 three-byte characters: 8,999 bytes as JSON, the most under the page's 9,000.
  replyBox().value = "界".repeat(2996);
  answers = [accepted];
  postButton().click();
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  expect(JSON.parse(requests.at(-1)!.body!).sealed.length).toBeLessThanOrEqual(12 * 1024);
  replyBox().value = "fits";
  document.querySelector(".reply-status")!.textContent = "";
  answers = [() => new Response(JSON.stringify({ error: "bad_reply" }), { status: 400 })];
  postButton().click();
  await vi.waitFor(() => expect(replyStatus()).toBe("This reply is too long to send. Shorten it and post again."));
  expect(requests.at(-1)!.method).toBe("POST");
  expect(postButton().disabled).toBe(false);
});

it("a reply edited while signing in again waits for Post instead of going by itself", async () => {
  await signedInMember();
  replyBox().value = "First draft";
  answers = [membersOnly];
  postButton().click();
  await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeDefined());
  replyBox().value = "Second thoughts";
  const before = requests.length;
  answers = [member];
  signIn(link("Sign up or log in to post")!);
  await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeUndefined());
  await new Promise((r) => setTimeout(r, 50));
  // Only the re-read: nothing posted.
  expect(requests.slice(before).map((r) => r.method)).toEqual(["GET"]);
  expect(sent()).toEqual([]);
  expect(replyBox().value).toBe("Second thoughts");
});

it("a reply in a project on the server goes in words once the relay says so, under the same id", async () => {
  await signedInMember();
  replyBox().value = "Looks good";
  const moved = () => new Response(JSON.stringify({ error: "tasks_on_server" }), { status: 409 });
  const before = requests.length;
  answers = [moved, () => { throw new Error("offline"); }];
  postButton().click();
  await vi.waitFor(() => expect(replyStatus()).toBe("Your reply didn't send. Try again."));
  answers = [moved, () => new Response(JSON.stringify({ status: "posted" }), { status: 201 })];
  postButton().click();
  await vi.waitFor(() => expect(sent()).toEqual(["Looks good"]));
  expect(replyStatus()).toBe("Posted in the project's chat.");
  const posts = requests.slice(before).map((r) => JSON.parse(r.body!));
  expect(posts.map((b) => Object.keys(b))).toEqual([["id", "sealed"], ["id", "text"], ["id", "sealed"], ["id", "text"]]);
  expect(new Set(posts.map((b) => b.id)).size).toBe(1);
  expect(posts[3].text).toBe("Reply on the shared task fixture-2.5\n\nLooks good");
  expect(replyBox().value).toBe("");
});

it("a reply already posted from another account used on the page isn't offered to post again", async () => {
  await signedInMember();
  replyBox().value = "Only once";
  const refused = (error: string, status = 409) => () => new Response(JSON.stringify({ error }), { status });
  answers = [refused("tasks_on_server"), refused("id_used")];
  postButton().click();
  await vi.waitFor(() => expect(replyStatus()).toBe("Already in the project's chat, from the account you used here before."));
  expect(replyBox().value).toBe("");
  expect(sent()).toEqual(["Only once"]);
  // Refused in words for another reason, the page says that one.
  replyBox().value = "Again";
  answers = [refused("tasks_on_server"), refused("viewer", 403)];
  postButton().click();
  await vi.waitFor(() => expect(document.querySelector("#reply-note")?.textContent).toBe("Viewers can't post in this project. Your draft is kept here to copy."));
});

it("a reply the host's Yoke wouldn't read is kept to copy, with the note to open the item in Yoke", async () => {
  await signedInMember();
  replyBox().value = "Only for links";
  answers = [() => new Response(JSON.stringify({ error: "no_host_app" }), { status: 409 })];
  postButton().click();
  await vi.waitFor(() => expect(document.querySelector("#reply-note")?.textContent).toBe("Your draft is kept here to copy. To post it, open this item in Yoke."));
  expect(replyBox().value).toBe("Only for links");
  expect(sent()).toEqual([]);
  expect(link("Open in app")).toBeDefined();
});

const MSG = "01MA2D3NMW0YXYXP3V0H4ASCWP";
const WEB_MSG = "3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f";
const task = {
  kind: "task", id: "yoke-7k2.5", title: "Ask for microphone access", project: "Yoke",
  text: `Waiting on yoke-7k2.4, then task-7k2.1, not yoke-7k2.45. From msg-${MSG}, then msg-s-${MSG} and msg-s-${WEB_MSG}. <b>kept as words</b>`,
  status: "blocked", priority: 2, size: "M", risk: "medium", labels: ["ui"], parent: "yoke-7k2",
  refs: [
    { id: "yoke-7k2", epic: true, status: "blocked", needs_you: true, priority: 2 },
    { id: "yoke-7k2.1", epic: false, status: "done", priority: 2 },
    { id: "yoke-7k2.4", epic: false, status: "in_progress", priority: 1, size: "S" },
  ],
};
const pills = (root: Element) => [...root.querySelectorAll<HTMLAnchorElement>("a.pill")];
const appLink = (kind: string, id: string) => "yoke://shared-item?" + new URLSearchParams({ room: ROOM, kind, id });

it("shows a task as its panel in the app: its pill, its details, and its references as pills that open in Yoke", async () => {
  snapshot = task;
  await open();
  await vi.waitFor(() => expect(document.querySelector(".item-pill")).not.toBeNull());
  expect(document.querySelector(".banner .project")!.textContent).toBe("Yoke");
  const self = document.querySelector<HTMLAnchorElement>("header .item-pill")!;
  expect(self.querySelector(".pill-id")!.textContent).toBe("task-7k2.5");
  expect(self.querySelector(".prio")!.textContent).toBe("P2");
  expect(self.querySelector(".size")!.textContent).toBe("M");
  expect(self.getAttribute("href")).toBe(appLink("task", "yoke-7k2.5"));
  expect(self.nextElementSibling).toBe(document.querySelector("h1"));
  const rows = Object.fromEntries([...document.querySelectorAll(".details > div")].map((row) => [row.querySelector("dt")!.textContent, row.querySelector("dd")!]));
  expect(Object.keys(rows)).toEqual(["Status", "Priority", "Risk", "Size", "Epic", "Labels"]);
  expect(rows.Status.textContent).toBe("Blocked");
  expect(rows.Risk.textContent).toBe("Medium");
  expect(rows.Labels.textContent).toBe("ui");
  const epic = pills(rows.Epic)[0];
  expect(epic.textContent).toBe("epic-7k2P2");
  expect(epic.querySelector("svg.mark")).not.toBeNull();
  expect(epic.getAttribute("href")).toBe(appLink("epic", "yoke-7k2"));
  expect(epic.title).toContain("Epic, blocked, needs you");
  const article = document.querySelector("article")!;
  expect(pills(article).map((p) => [p.textContent, p.getAttribute("href")])).toEqual([
    ["task-7k2.4P1S", appLink("task", "yoke-7k2.4")],
    ["task-7k2.1P2", appLink("task", "yoke-7k2.1")],
    ["msg-" + MSG.slice(-7), appLink("message", MSG)],
    // Read from the project's server, sent from a Mac and from the web app.
    ["msg-" + MSG.slice(-7), appLink("message", "s-" + MSG)],
    ["msg-" + WEB_MSG.slice(-7), appLink("message", "s-" + WEB_MSG)],
  ]);
  // Words stay words: an id it doesn't hold, and markup.
  expect(article.textContent).toContain("not yoke-7k2.45.");
  expect(article.querySelector("b")).toBeNull();
  expect(article.textContent).toContain("<b>kept as words</b>");
});

it("draws tasks and epics a link for anyone hides as task-••• and epic-•••, opening the item by its link", async () => {
  snapshot = {
    kind: "task", id: "hidden-1", level: "full", title: "Done in task-•••", project: "Yoke",
    text: "Follows hidden-2 under hidden-3; see task-•••, PR #••• and hidden-4.",
    status: "blocked", priority: 2, parent: "hidden-3",
    refs: [
      { id: "hidden-2", epic: false, status: "done", priority: 2 },
      { id: "hidden-3", epic: true, status: "blocked", priority: 1 },
    ],
  };
  await open();
  await vi.waitFor(() => expect(document.querySelector(".item-pill")).not.toBeNull());
  const self = document.querySelector<HTMLAnchorElement>("header .item-pill")!;
  expect(self.querySelector(".pill-id")!.textContent).toBe("task-•••");
  expect(self.hasAttribute("href")).toBe(false);
  expect(self.title).not.toContain("hidden-");
  const article = document.querySelector("article")!;
  expect(pills(article).map((p) => [p.textContent, p.hasAttribute("href")])).toEqual([["task-•••P2", false], ["epic-•••P1", false]]);
  // An alias with no mark stays a word; nothing else reads as an id.
  expect(article.textContent).toContain("see task-•••, PR #••• and hidden-4.");
  expect(document.querySelector("h1")!.textContent).toBe("Done in task-•••");
  expect(link("Open in app")!.getAttribute("href")).toBe("yoke://shared-item?" + new URLSearchParams({ room: ROOM, kind: "task", share: SHARE }));
});

it("reads hidden-1 as an id like any other when nothing was hidden at the full level", async () => {
  snapshot = { ...task, id: "hidden-1", level: "floor", refs: [], parent: undefined };
  await open();
  await vi.waitFor(() => expect(document.querySelector(".item-pill")).not.toBeNull());
  expect(document.querySelector("header .item-pill .pill-id")!.textContent).toBe("task-1");
  expect(link("Open in app")!.getAttribute("href")).toBe("yoke://shared-item?" + new URLSearchParams({ room: ROOM, kind: "task", id: "hidden-1" }));
});

it("lays out an epic's tasks by status, as its panel does", async () => {
  snapshot = {
    kind: "epic", id: "yoke-7k2", title: "Voice composer", text: "Talk instead of typing.", project: "Yoke", status: "blocked", needs_you: true, priority: 2,
    children: ["yoke-7k2.1", "yoke-7k2.4", "yoke-7k2.5", "yoke-7k2.7", "yoke-unknown"],
    // A long epic's snapshot holds only some of its tasks, but counts them all.
    task_counts: { blocked: 2, in_progress: 1, done: 4 },
    refs: [
      { id: "yoke-7k2.1", epic: false, status: "done", priority: 2 },
      { id: "yoke-7k2.4", epic: false, status: "in_progress", priority: 2, size: "S" },
      { id: "yoke-7k2.5", epic: false, status: "blocked", priority: 2 },
      { id: "yoke-7k2.7", epic: false, status: "blocked", needs_you: true, priority: 2 },
      { id: "x\"><script>", epic: false, status: "done" },
    ],
  };
  await open();
  await vi.waitFor(() => expect(document.querySelector(".lanes")).not.toBeNull());
  expect(document.querySelector(".item-pill .pill-id")!.textContent).toBe("epic-7k2");
  const lanes = [...document.querySelectorAll(".lanes section")].map((lane) => [lane.querySelector("h3")!.textContent, pills(lane).map((p) => p.querySelector(".pill-id")!.textContent), lane.querySelector(".more")?.textContent]);
  expect(lanes).toEqual([
    ["Blocked 2", ["task-7k2.5", "task-7k2.7"], undefined],
    ["In progress 1", ["task-7k2.4"], undefined],
    ["Done 4", ["task-7k2.1"], "3 more in Yoke"],
  ]);
  expect(document.querySelector(".lanes")!.compareDocumentPosition(document.querySelector("article")!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
});

it("shows a snapshot from an earlier Yoke as before, with its status in its words", async () => {
  snapshot = { ...item, text: "In progress\n\nOne selected item." };
  await open();
  await vi.waitFor(() => expect([...document.querySelectorAll("article p")].map((p) => p.textContent)).toEqual(["In progress", "One selected item."]));
  expect(document.querySelector(".item-pill, .details, .lanes")).toBeNull();
  expect(document.querySelector(".banner .project")!.textContent).toBe("");
});

it("names who is signed in on the banner once sign-in comes back", async () => {
  answers = [membersOnly, member];
  await open();
  await vi.waitFor(() => expect(link("Sign up or log in")).toBeDefined());
  const account = document.querySelector<HTMLElement>(".banner .account")!;
  expect(account.hidden).toBe(true);
  signIn(link("Sign up or log in")!, "Marlow");
  await vi.waitFor(() => expect(account.hidden).toBe(false));
  expect(account.textContent).toBe("MMarlow");
  expect(account.title).toBe("Signed in as Marlow");
});

it.each([
  ["another account with no name hides", "user_2", true],
  ["the same account keeps", "user_1", false],
])("when the sign-in runs out after a name is saved, %s it on the banner", async (_who, next, hidden) => {
  answers = [membersOnly, notMemberOf, json({ status: "none" }), nameless, json({ name: "Nora Quill" }), json({ error: "unauthorized" }, 401)];
  await open();
  await vi.waitFor(() => expect(link("Sign up or log in")).toBeDefined());
  signIn(link("Sign up or log in")!, "", sessionToken(60));
  await vi.waitFor(() => expect(button("Request to join")).toBeDefined());
  button("Request to join")!.click();
  await vi.waitFor(() => expect(nameBox()).not.toBeNull());
  saveAs("Nora Quill");
  await vi.waitFor(() => expect(again()).toHaveLength(1));
  const account = document.querySelector<HTMLElement>(".banner .account")!;
  expect([account.hidden, account.title]).toEqual([false, "Signed in as Nora Quill"]);
  answers = [notMemberOf, json({ status: "requested" })];
  signIn(again()[0], "", sessionToken(60, next));
  await vi.waitFor(() => expect(status()).toBe(REQUESTED));
  expect(account.hidden).toBe(hidden);
});

it("shows no Description heading over no words, and forgets the project when the item becomes unavailable", async () => {
  snapshot = { ...task, text: "" };
  answers = [() => new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal }), { status: 200 })];
  await open();
  await vi.waitFor(() => expect(document.querySelector(".details")).not.toBeNull());
  expect([...document.querySelectorAll(".section-title")].map((h) => h.textContent)).toEqual(["Details"]);
  expect(document.querySelector("main")!.textContent).not.toMatch(/null|undefined/);
  expect(document.querySelector(".banner .project")!.textContent).toBe("Yoke");
  // A later sign-in finds the link revoked.
  answers = [() => new Response(null, { status: 404 })];
  signIn(link("Open in browser") ?? [...document.querySelectorAll<HTMLAnchorElement>("a[href^='/s/auth/']")][0]);
  await vi.waitFor(() => expect(status()).toMatch(/unavailable/));
  expect(document.querySelector(".banner .project")!.textContent).toBe("");
  expect(document.querySelector(".item-pill, .details")).toBeNull();
});

/** A Clerk session token as the page sees it: only its account and expiry, `seconds` from now, are read. */
function sessionToken(seconds: number, sub: string | null = "user_1") {
  const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return [part({ alg: "RS256" }), part({ sub, exp: Math.floor(Date.now() / 1000) + seconds, n: Math.random() }), "signature"].join(".");
}

/** Sign in as a member through a sign-in tab left open, whose session token has already run out. The
 *  tab answers each ask for a fresh one with `answer` (nothing when it returns undefined). */
async function memberWithSignInTab(answer: () => string | null | undefined, first = sessionToken(-120)) {
  answers = [membersOnly, member];
  await open();
  await vi.waitFor(() => expect(link("Sign up or log in")).toBeDefined());
  const id = /^\/s\/auth\/([0-9a-f]{32})$/.exec(link("Sign up or log in")!.getAttribute("href")!)![1];
  const tab = new BroadcastChannel("yoke-item-share:" + id);
  const asks: string[] = [];
  tab.addEventListener("message", (event) => {
    if (typeof event.data?.ask !== "string") return;
    asks.push(event.data.ask);
    const fresh = answer();
    if (fresh !== undefined) tab.postMessage({ ask: event.data.ask, fresh });
  });
  const handoff: { reply?: unknown }[] = [];
  tab.addEventListener("message", (event) => event.data?.done && handoff.push(event.data.done));
  tab.postMessage({ token: first });
  await vi.waitFor(() => expect(link("Open in app")).toBeDefined());
  await vi.waitFor(() => expect(handoff).toHaveLength(1));
  // A member, who can reply here: the sign-in tab asks them to keep it open.
  expect(handoff[0].reply).toBe(true);
  return { tab, asks };
}

it("a reply written after the sign-in's token ran out posts with a fresh one from the sign-in tab, with no second sign-in", async () => {
  const renewed = sessionToken(60);
  const { tab, asks } = await memberWithSignInTab(() => renewed);
  replyBox().value = "Written minutes later";
  answers = [(token) => (token === renewed ? accepted() : membersOnly())];
  postButton().click();
  await vi.waitFor(() => expect(sent()).toEqual(["Written minutes later"]));
  expect(asks).toHaveLength(1);
  expect(fetched.at(-1)).toBe(renewed);
  expect(link("Sign up or log in to post")).toBeUndefined();
  // A token with time left posts as it is, without asking.
  replyBox().value = "And one more";
  answers = [accepted];
  postButton().click();
  await vi.waitFor(() => expect(sent()).toEqual(["Written minutes later", "And one more"]));
  expect(asks).toHaveLength(1);
  tab.close();
});

it.each([
  ["the same account's fresh token saves it and sends the request", "user_1"],
  ["another account's fresh token isn't used", "user_2"],
])("a name typed after the sign-in's token ran out: %s", async (_what, account) => {
  const first = sessionToken(5);
  const fresh = sessionToken(60, account);
  answers = [() => new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal }), { status: 200 }), notMember, json({ status: "none" })];
  await open();
  await vi.waitFor(() => expect(link("Open in browser")).toBeDefined());
  const tab = new BroadcastChannel("yoke-item-share:" + link("Open in browser")!.getAttribute("href")!.split("/").at(-1));
  const done = new Promise((r) => tab.addEventListener("message", (event) => {
    if (event.data?.done) r(null);
    if (event.data?.ask) tab.postMessage({ ask: event.data.ask, fresh });
  }));
  tab.postMessage({ token: first });
  await done;
  answers = [nameless, json({ name: "Nora" }), json({ status: "requested" }, 201)];
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(nameBox()).not.toBeNull());
  saveAs("Nora");
  await vi.waitFor(() => expect(status()).toBe(REQUESTED));
  const used = account === "user_1" ? fresh : first;
  expect(calls.slice(-2).map((c) => c.token)).toEqual([used, used]);
  tab.close();
});

it("a token for another account signed in since in the sign-in tab doesn't post: it asks for a sign-in here", async () => {
  const { tab, asks } = await memberWithSignInTab(() => sessionToken(60, "user_2"));
  replyBox().value = "Mine";
  answers = [membersOnly];
  postButton().click();
  await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeDefined());
  expect(asks).toHaveLength(1);
  expect(claimsOf(fetched.at(-1)!).sub).toBe("user_1");
  expect(sent()).toEqual([]);
  tab.close();
});

function claimsOf(token: string) {
  return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
}

it("when the sign-in tab has no token to give, or has closed, Post asks for a sign-in again at once", async () => {
  const { tab, asks } = await memberWithSignInTab(() => null);
  replyBox().value = "No session there";
  answers = [membersOnly];
  postButton().click();
  // Well under the 5 s the page waits for a tab that doesn't answer.
  await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeDefined(), { timeout: 1000 });
  expect(asks).toHaveLength(1);
  tab.postMessage({ gone: true });
  await new Promise((r) => setTimeout(r, 20));
  answers = [membersOnly];
  postButton().click();
  await vi.waitFor(() => expect(requests.filter((r) => r.method === "POST")).toHaveLength(2), { timeout: 1000 });
  // Closed: not asked again.
  expect(asks).toHaveLength(1);
  tab.close();
});

it("a sign-in tab that closes while asked for a token doesn't keep the reply waiting", async () => {
  let tab: BroadcastChannel | undefined;
  ({ tab } = await memberWithSignInTab(() => {
    tab!.postMessage({ gone: true });
    return undefined;
  }));
  replyBox().value = "Closing";
  answers = [membersOnly];
  postButton().click();
  await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeDefined(), { timeout: 1000 });
  tab.close();
});

it("closing the prompt while the sign-in tab is asked for a fresh token saves no name", async () => {
  answers = [() => new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal }), { status: 200 }), notMember, json({ status: "none" })];
  await open();
  await vi.waitFor(() => expect(link("Open in browser")).toBeDefined());
  const tab = new BroadcastChannel("yoke-item-share:" + link("Open in browser")!.getAttribute("href")!.split("/").at(-1));
  let ask: string | undefined;
  const done = new Promise((r) => tab.addEventListener("message", (event) => {
    if (event.data?.done) r(null);
    if (event.data?.ask) ask = event.data.ask;
  }));
  tab.postMessage({ token: sessionToken(5) });
  await done;
  answers = [nameless];
  pressPost();
  button("Request to join")!.click();
  await vi.waitFor(() => expect(nameBox()).not.toBeNull());
  saveAs("Nora");
  await vi.waitFor(() => expect(ask).toBeDefined());
  closeButton()!.click();
  tab.postMessage({ ask, fresh: sessionToken(60) });
  // The button works again once the save has given up.
  await vi.waitFor(() => expect(button("Save and request")!.disabled).toBe(false));
  expect(accountCalls()).toEqual([]);
  expect(joinPosts()).toHaveLength(1);
  tab.close();
});

it.each([
  ["is the one the reply goes with", true],
  ["sends nothing when it isn't a member's", false],
])("a sign-in finished while an old, silent sign-in tab is waited for %s", async (_what, isMember) => {
  let old: string | null | undefined = null;
  const { tab, asks } = await memberWithSignInTab(() => old);
  replyBox().value = "Mine";
  answers = [membersOnly];
  postButton().click();
  await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeDefined());
  const newTab = new BroadcastChannel("yoke-item-share:" + link("Sign up or log in to post")!.getAttribute("href")!.split("/").at(-1));
  await vi.waitFor(() => expect(postButton().disabled).toBe(false));
  // Post again: the old tab doesn't answer, and the new sign-in comes back meanwhile.
  old = undefined;
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    postButton().click();
    await vi.waitFor(() => expect(asks).toHaveLength(2));
    const newer = sessionToken(60);
    answers = isMember ? [member] : [notMember, json({ status: "none" })];
    const handedBack = new Promise((r) => newTab.addEventListener("message", (event) => event.data?.done && r(null)));
    newTab.postMessage({ token: newer });
    await handedBack;
    expect(fetched.at(-1)).toBe(newer);
    answers = [accepted];
    const posts = () => requests.filter((r) => r.method === "POST").length;
    const before = posts();
    await vi.advanceTimersByTimeAsync(5000);
    if (!isMember) {
      await vi.waitFor(() => expect(postButton().disabled).toBe(false));
      expect(posts()).toBe(before);
      expect(document.querySelector(".reply-status")!.textContent).toBe("");
      expect(link("Sign up or log in to post")).toBeUndefined();
      expect(replyBox().value).toBe("Mine");
      return;
    }
    await vi.waitFor(() => expect(sent()).toEqual(["Mine"]));
    expect(fetched.at(-1)).toBe(newer);
  } finally {
    vi.useRealTimers();
    tab.close();
    newTab.close();
  }
});

/** A member's reply was refused for an expired sign-in, and its new sign-in link is open in `newTab`. */
async function waitingOnNewSignIn(answer: () => string | null | undefined) {
  const { tab, asks } = await memberWithSignInTab(answer);
  replyBox().value = "Mine";
  answers = [membersOnly];
  postButton().click();
  await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeDefined());
  const newTab = new BroadcastChannel("yoke-item-share:" + link("Sign up or log in to post")!.getAttribute("href")!.split("/").at(-1));
  await vi.waitFor(() => expect(postButton().disabled).toBe(false));
  /** Finish that sign-in, whose read of the item is answered with `read`. Gives what its tab is told. */
  const signInWith = async (...read: typeof answers) => {
    answers = read;
    const told = new Promise<{ reply?: unknown }>((r) => newTab.addEventListener("message", (event) => event.data?.done && r(event.data.done)));
    newTab.postMessage({ token: sessionToken(60, "user_2") });
    return told;
  };
  return { asks, signInWith, close: () => { tab.close(); newTab.close(); } };
}

const replyPosts = () => requests.filter((r) => r.url.endsWith("/reply")).length;
const refusedAsNonMember = () => new Response(JSON.stringify({ error: "not_member" }), { status: 403 });

function expectNoWayToPost() {
  expect(link("Sign up or log in to post")).toBeUndefined();
  expect(replyBox().value).toBe("Mine");
  expect(replyBox().readOnly).toBe(true);
  expect(document.querySelector(".reply button")).toBeNull();
}

it.each([
  ["isn't a member", [refusedAsNonMember, json({ status: "none" })], true],
  ["finds the item gone", [() => new Response(null, { status: 404 })], false],
])("a member's waiting reply isn't sent once a new sign-in %s", async (_what, read, mayAsk) => {
  let old: string | null | undefined = null;
  const { asks, signInWith, close } = await waitingOnNewSignIn(() => old);
  old = undefined;
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    postButton().click();
    await vi.waitFor(() => expect(asks).toHaveLength(2));
    const before = replyPosts();
    const told = await signInWith(...read);
    expect(told.reply).toBe(false);
    answers = [membersOnly];
    await vi.advanceTimersByTimeAsync(5000);
    // Sealing and sending take a few turns of their own.
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(replyPosts()).toBe(before);
    expectNoWayToPost();
    expect(!!button("Request to join")).toBe(mayAsk);
  } finally {
    vi.useRealTimers();
    close();
  }
});

it.each([
  ["the old sign-in expired", () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })],
  ["the chat is on the server", () => new Response(JSON.stringify({ error: "tasks_on_server" }), { status: 409 })],
])("a member's reply already on its way asks and sends nothing more once a new sign-in isn't a member, when %s", async (_what, late) => {
  const { signInWith, close } = await waitingOnNewSignIn(() => null);
  const before = replyPosts();
  let release!: (response: Response) => void;
  answers = [() => new Promise<Response>((r) => { release = r; })];
  postButton().click();
  await vi.waitFor(() => expect(replyPosts()).toBe(before + 1));
  const told = await signInWith(refusedAsNonMember, json({ status: "none" }));
  expect(told.reply).toBe(false);
  answers = [membersOnly];
  release(late());
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  expect(replyPosts()).toBe(before + 1);
  expectNoWayToPost();
  expect(button("Request to join")).toBeDefined();
  close();
});

it("a reply that waited on a sign-in doesn't go by itself with a later member's, after one who isn't a member", async () => {
  const { signInWith, close } = await waitingOnNewSignIn(() => null);
  await signInWith(refusedAsNonMember, json({ status: "none" }));
  const before = replyPosts();
  answers = [json({ error: "unauthorized" }, 401)];
  button("Request to join")!.click();
  await vi.waitFor(() => expect(link("Log in again")).toBeDefined());
  answers = [member, accepted];
  signIn(link("Log in again")!);
  await vi.waitFor(() => expect(link("Open in app")).toBeDefined());
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  expect(replyPosts()).toBe(before);
  expect(replyBox().value).toBe("Mine");
  expect(replyBox().readOnly).toBe(false);
  close();
});

it("a sign-in tab that went without a word costs one wait, after which Post asks for a sign-in again", async () => {
  const { tab, asks } = await memberWithSignInTab(() => undefined);
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    replyBox().value = "Silent tab";
    answers = [membersOnly];
    postButton().click();
    await vi.waitFor(() => expect(asks).toHaveLength(1));
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeDefined());
    answers = [membersOnly];
    postButton().click();
    await vi.waitFor(() => expect(requests.filter((r) => r.method === "POST")).toHaveLength(2));
    expect(asks).toHaveLength(1);
    // Sent with the page's own token, which the relay refuses, so the member signs in again.
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.every((c) => claimsOf(c.token!).exp < Date.now() / 1000)).toBe(true);
  } finally {
    vi.useRealTimers();
    tab.close();
  }
});

it("with no account named in either token, a fresh one isn't taken for the one signed in here", async () => {
  const { tab } = await memberWithSignInTab(() => sessionToken(60, null), sessionToken(-120, null));
  replyBox().value = "Whose?";
  answers = [membersOnly];
  postButton().click();
  await vi.waitFor(() => expect(link("Sign up or log in to post")).toBeDefined());
  expect(claimsOf(fetched.at(-1)!).exp).toBeLessThan(Date.now() / 1000);
  tab.close();
});

/** Open the sign-in tab's finished page on its own `window`, so each test's tab is apart, with a Clerk
 *  session whose getToken gives `tokens` in turn. Returns the item tab's end of the channel. That
 *  `window` has only Clerk and events (load, pagehide): a script that reads more of it needs more here. */
async function signInTab(channel: string, tokens: (string | null)[]) {
  // Typed here: the page module is Worker code, which the app's own type check doesn't read.
  const { sharedItemSignIn } = await vi.importActual<{
    sharedItemSignIn: (env: Record<string, string>, channel: string, complete: boolean) => Response;
  }>("../relay/src/sharedItemPage");
  const page = await sharedItemSignIn(
    { DEPLOY_LOGIN_ORIGIN: "https://relay.yoke.test", CLERK_ISSUER: "https://clerk.yoke.test", CLERK_PUBLISHABLE_KEY: "pk_test" },
    channel, true,
  ).text();
  document.body.innerHTML = /<body>([\s\S]*?)<script/.exec(page)![1];
  const script = [...page.matchAll(/<script type="module"[^>]*>([\s\S]*?)<\/script>/g)].at(-1)![1];
  const getToken = vi.fn(async (_options?: unknown) => tokens.shift());
  const tab = Object.assign(new EventTarget(), { Clerk: { load: async () => {}, session: { getToken }, user: { fullName: "Robin Reader" } } });
  const item = new BroadcastChannel("yoke-item-share:" + channel);
  const heard: unknown[] = [];
  item.addEventListener("message", (event) => heard.push(event.data));
  new Function("window", script)(tab);
  tab.dispatchEvent(new Event("load"));
  await vi.waitFor(() => expect(heard).toEqual([{ token: "first", name: "Robin Reader" }]));
  return { tab, item, heard, getToken };
}

it("the sign-in tab, kept open after the hand-off, answers each ask with a fresh token from its Clerk session", async () => {
  const { tab, item, heard, getToken } = await signInTab(SHARE, ["first", "second", "third", null]);
  // Before the item tab took the session, an ask gets nothing.
  item.postMessage({ ask: "early" });
  await new Promise((r) => setTimeout(r, 20));
  expect(heard).toHaveLength(1);
  item.postMessage({ done: { links: [], note: "", reply: true } });
  await vi.waitFor(() => expect(document.querySelector("h1")!.textContent).toBe("Signed in"));
  // The member who can reply there is told this tab keeps them signed in.
  expect(document.querySelector('[role="status"]')!.textContent).toBe("Return to the shared item tab to reply there. Keep this tab open while you reply.");
  item.postMessage({ ask: "one" });
  await vi.waitFor(() => expect(heard.at(-1)).toEqual({ ask: "one", fresh: "second" }));
  item.postMessage({ ask: "two" });
  await vi.waitFor(() => expect(heard.at(-1)).toEqual({ ask: "two", fresh: "third" }));
  // Each answer is a newly minted token, not one Clerk kept that may be about to run out.
  expect(getToken.mock.calls.slice(1)).toEqual([[{ skipCache: true }], [{ skipCache: true }]]);
  // With no session to give, it says so instead of leaving the item tab waiting.
  item.postMessage({ ask: "three" });
  await vi.waitFor(() => expect(heard.at(-1)).toEqual({ ask: "three", fresh: null }));
  // Kept in the back/forward cache it may come back, so it doesn't say it closed; closing does.
  const hidden = (persisted: boolean) => Object.assign(new Event("pagehide"), { persisted });
  tab.dispatchEvent(hidden(true));
  await new Promise((r) => setTimeout(r, 20));
  expect(heard.at(-1)).toEqual({ ask: "three", fresh: null });
  tab.dispatchEvent(hidden(false));
  await vi.waitFor(() => expect(heard.at(-1)).toEqual({ gone: true }));
  item.close();
});

it("the sign-in tab asks only a reader who can reply to keep it open", async () => {
  const { tab, item } = await signInTab(ROOM, ["first"]);
  const note = "This account isn't a member of this project. Ask a project member to add you.";
  try {
    item.postMessage({ done: { links: [], note } });
    await vi.waitFor(() => expect(document.querySelector('[role="status"]')!.textContent).toBe(note));
  } finally {
    tab.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
    item.close();
  }
});

it("a reader who isn't a member tells the sign-in tab they can't reply here", async () => {
  answers = [(t) => (t ? notMember() : new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal }), { status: 200 })), notMember, json({ status: "none" })];
  await open();
  await vi.waitFor(() => expect(link("Open in browser")).toBeDefined());
  const id = /^\/s\/auth\/([0-9a-f]{32})$/.exec(link("Open in browser")!.getAttribute("href")!)![1];
  const tab = new BroadcastChannel("yoke-item-share:" + id);
  const handoff: { reply?: unknown }[] = [];
  tab.addEventListener("message", (event) => event.data?.done && handoff.push(event.data.done));
  tab.postMessage({ token: sessionToken(60) });
  await vi.waitFor(() => expect(handoff).toHaveLength(1));
  expect(handoff[0].reply).toBe(false);
  tab.close();
});

it("draws the item's @-mentions as the app does: an agent with the mark of what runs it, a person with their photo", async () => {
  const shared = {
    ...item,
    kind: "message",
    id: "turn-1",
    text: "@Dragon, pair with @mary on this. @Kite too; @Sam has no photo. mark@Mary.example and @Maryland stay words.",
    mentions: [
      { name: "Dragon", agent: "claude" },
      { name: "Kite", agent: "" },
      { name: "Mary", photo: "https://img.clerk.com/mary?width=192&height=192&fit=crop" },
      { name: "Sam-Lee" },
      { name: "Eve", photo: "https://evil.example/eve" },
    ],
  };
  snapshot = shared;
  await open();
  await vi.waitFor(() => expect(document.querySelector("article")!.hidden).toBe(false));
  const article = document.querySelector("article")!;
  expect(article.textContent).toBe(shared.text);
  const pills = [...article.querySelectorAll<HTMLElement>(".mention")];
  expect(pills.map((p) => [p.className, p.textContent])).toEqual([
    ["mention agent-pill", "@Dragon"],
    ["mention person-mention", "@mary"],
    ["mention agent-pill", "@Kite"],
  ]);
  const [dragon, mary, kite] = pills;
  // The mark the app draws, without its own title or style; the pill says what runs the agent.
  expect(dragon.querySelector(".kind svg")!.getAttribute("data-mark")).toBe("claude");
  expect(dragon.querySelector("svg title")).toBeNull();
  expect(dragon.querySelector("svg")!.hasAttribute("style")).toBe(false);
  expect(dragon.title).toBe("Agent on Claude Code");
  expect(kite.querySelector(".kind")).toBeNull();
  expect(mary.querySelector<HTMLImageElement>(".member-avatar img")!.src).toBe("https://img.clerk.com/mary?width=192&height=192&fit=crop");
  expect(mary.title).toBe("Mary");
});

it("shows a person without a photo, or with one from anywhere but Clerk's image host, by their initials", async () => {
  const shared = {
    ...item,
    text: "Ask @Sam-Lee or @Eve.",
    mentions: [{ name: "Sam-Lee" }, { name: "Eve", photo: "https://evil.example/eve" }],
  };
  snapshot = shared;
  await open();
  await vi.waitFor(() => expect(document.querySelectorAll(".person-mention")).toHaveLength(2));
  expect([...document.querySelectorAll(".member-avatar")].map((a) => a.textContent)).toEqual(["SL", "E"]);
  expect(document.querySelector("article img")).toBeNull();
});

it("loads pictures only from Clerk's image host", async () => {
  const { sharedItemPage } = await vi.importActual<{ sharedItemPage: (room: string, id: string, webApp: string) => Response }>("../relay/src/sharedItemPage");
  const policy = sharedItemPage(ROOM, SHARE, WEB).headers.get("content-security-policy")!;
  expect(policy).toContain("img-src https://img.clerk.com;");
  expect(policy).toContain("default-src 'none'");
});

it("a mention that matches only by case folding still draws its pill, and an odd kind can't break the page", async () => {
  const shared = {
    ...item,
    // "ſ" matches "s" only by case folding, which lowercasing doesn't pair; the Kelvin sign lowercases to "k".
    text: "Ask @ſam and @\u212Aite, then @Odd.",
    mentions: [{ name: "Sam" }, { name: "Kite", agent: "codex" }, { name: "Odd", agent: '"] x' }],
  };
  snapshot = shared;
  await open();
  await vi.waitFor(() => expect(document.querySelector("article")!.hidden).toBe(false));
  // The words read as written; only the avatar's initials are added.
  const words = document.querySelector("article")!.cloneNode(true) as HTMLElement;
  for (const face of words.querySelectorAll(".member-avatar")) face.remove();
  expect(words.textContent).toBe(shared.text);
  expect([...document.querySelectorAll<HTMLElement>(".mention")].map((p) => [p.className, p.textContent])).toEqual([
    ["mention person-mention", "S@ſam"],
    ["mention agent-pill", "@\u212Aite"],
    ["mention agent-pill", "@Odd"],
  ]);
  expect(document.querySelectorAll(".agent-pill .kind")).toHaveLength(1);
});

it("draws task references and @-mentions together, each as its own pill", async () => {
  const shared = {
    ...item,
    id: "yoke-7k2.5",
    status: "in_progress",
    text: "@Dragon, finish yoke-7k2.4 with @Mary. yoke-7k2.4@Mary stays words, and so does @Mary-yoke-7k2.4.",
    refs: [{ id: "yoke-7k2.4", epic: false, status: "in_progress", priority: 1 }],
    mentions: [{ name: "Dragon", agent: "claude" }, { name: "Mary" }],
  };
  snapshot = shared;
  await open();
  await vi.waitFor(() => expect(document.querySelector(".item-pill")).not.toBeNull());
  const article = document.querySelector("article")!;
  const drawn = [...article.querySelectorAll<HTMLElement>(".mention, a.pill")].map((p) => [p.className, p.textContent]);
  expect(drawn).toEqual([
    ["mention agent-pill", "@Dragon"],
    ["pill bead-pill", "task-7k2.4P1"],
    ["mention person-mention", "M@Mary"],
    ["pill bead-pill", "task-7k2.4P1"],
  ]);
  expect(article.textContent).toContain("@Mary stays words");
  expect(article.textContent).toContain("@Mary-yoke-7k2.4.");
});

it("tells a reader who signed in with an account that isn't a member so in the sign-in tab, with no link to open the item", async () => {
  const { tab, item } = await signInTab(ROOM, ["first"]);
  try {
    // The item tab offers Open in app to anyone, but a non-member's Yoke would open nothing.
    item.postMessage({ done: { links: [{ label: "Open in app", href: "yoke://shared-item?" + target }], note: "", reply: false } });
    await vi.waitFor(() => expect(document.querySelector('[role="status"]')!.textContent)
      .toBe("This account isn't a member of this project. Ask a project member to add you."));
    expect(document.querySelector("h1")!.textContent).toBe("Signed in");
    expect(document.querySelectorAll("nav a")).toHaveLength(0);
  } finally {
    tab.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
    item.close();
  }
});

it("a member who signs in is told in the sign-in tab to reply in the item tab, with the item's links", async () => {
  const { tab, item } = await signInTab(ROOM, ["first"]);
  try {
    item.postMessage({ done: { links: [{ label: "Open in app", href: "yoke://shared-item?" + target }], note: "", reply: true } });
    await vi.waitFor(() => expect(document.querySelector('[role="status"]')!.textContent)
      .toBe("Return to the shared item tab to reply there, or open the item in Yoke. Keep this tab open while you reply."));
    expect([...document.querySelectorAll("nav a")].map((a) => a.textContent)).toEqual(["Open in app"]);
  } finally {
    tab.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
    item.close();
  }
});

it("hands the sign-in tab where a non-member stands once the relay says, not before", async () => {
  let answer: (r: Response) => void = () => {};
  const standing = new Promise<Response>((resolve) => { answer = resolve; });
  answers = [(t) => (t ? notMember() : new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal }), { status: 200 })), notMember, () => standing as unknown as Response];
  await open();
  await vi.waitFor(() => expect(link("Open in browser")).toBeDefined());
  const id = /^\/s\/auth\/([0-9a-f]{32})$/.exec(link("Open in browser")!.getAttribute("href")!)![1];
  const tab = new BroadcastChannel("yoke-item-share:" + id);
  const handoff: { note?: unknown }[] = [];
  tab.addEventListener("message", (event) => event.data?.done && handoff.push(event.data.done));
  tab.postMessage({ token: sessionToken(60) });
  await new Promise((r) => setTimeout(r, 30));
  expect(handoff).toHaveLength(0);
  answer(json({ status: "requested" })());
  await vi.waitFor(() => expect(handoff).toHaveLength(1));
  expect(handoff[0].note).toBe("Requested: the owner and Admins will see it in Yoke.");
  tab.close();
});

it("shows the item's Markdown as the app does: paragraphs, lists, bold, code and ARCI letters, with its pills inside", async () => {
  snapshot = {
    ...item,
    kind: "message",
    id: "turn-1",
    text: [
      "**Already done:**",
      "- I paused yoke-7k2.4, the relay piece.",
      "- [R] @finch and [C] @Mary are back at work.",
      "",
      "## Next",
      "1. Run `npm test` *first*",
      "2. Then read [the docs](https://yoke.is/docs)",
      "",
      "```",
      "const a = '**not bold** [R] @finch';",
      "```",
      "<img src=x onerror=alert(1)> stays words, as does [A] ship [B] wait.",
    ].join("\n"),
    refs: [{ id: "yoke-7k2.4", epic: false, status: "in_progress", priority: 1 }],
    mentions: [{ name: "finch", agent: "claude" }, { name: "Mary" }],
  };
  await open();
  const article = document.querySelector("article")!;
  await vi.waitFor(() => expect(article.querySelector("ul")).not.toBeNull());
  expect(article.querySelector("p strong")!.textContent).toBe("Already done:");
  const bullets = [...article.querySelectorAll("ul li")];
  expect(bullets.map((li) => li.textContent)).toEqual(["I paused task-7k2.4P1, the relay piece.", "R @finch and C M@Mary are back at work."]);
  expect(bullets[0].querySelector("a.bead-pill")).not.toBeNull();
  expect([...bullets[1].querySelectorAll(".arci")].map((a) => [a.textContent, a.className, a.getAttribute("title")]))
    .toEqual([["R", "arci arci-r", "Responsible"], ["C", "arci arci-c", "Consulted"]]);
  expect(bullets[1].querySelectorAll(".mention")).toHaveLength(2);
  expect(article.querySelector(".md-heading")!.textContent).toBe("Next");
  const steps = [...article.querySelectorAll("ol li")];
  expect(steps[0].querySelector("code")!.textContent).toBe("npm test");
  expect(steps[0].querySelector("em")!.textContent).toBe("first");
  const docs = steps[1].querySelector<HTMLAnchorElement>("a.md-link")!;
  expect([docs.textContent, docs.getAttribute("href"), docs.rel]).toEqual(["the docs", "https://yoke.is/docs", "noopener noreferrer"]);
  // A code block keeps its words as written: no bold, no pills.
  expect(article.querySelector("pre code")!.textContent).toBe("const a = '**not bold** [R] @finch';");
  expect(article.querySelector("pre strong, pre .arci, pre .mention")).toBeNull();
  // The words never become HTML, and [A] not before a mention stays text.
  expect(article.querySelector("img")).toBeNull();
  expect(article.lastElementChild!.textContent).toBe("<img src=x onerror=alert(1)> stays words, as does [A] ship [B] wait.");
});

it("links only to https addresses", async () => {
  snapshot = { ...item, text: "[run](javascript:alert(1)) and [plain](http://example.test)" };
  await open();
  await vi.waitFor(() => expect(document.querySelector("article p")).not.toBeNull());
  expect(document.querySelector("article a")).toBeNull();
  expect(document.querySelector("article p")!.textContent).toBe("[run](javascript:alert(1)) and [plain](http://example.test)");
});

it("reads a heading with a long run of spaces at once, and takes off only its closing #s", async () => {
  snapshot = { ...item, text: ["## Plan ##", "# C# notes", "#" + " ".repeat(30000) + "x" + " ".repeat(30000) + "y"].join("\n") };
  const started = performance.now();
  await open();
  await vi.waitFor(() => expect(document.querySelectorAll("article .md-heading")).toHaveLength(3));
  expect(performance.now() - started).toBeLessThan(2000);
  const headings = [...document.querySelectorAll("article .md-heading")].map((h) => h.textContent!.replace(/ +/g, " "));
  expect(headings).toEqual(["Plan", "C# notes", "x y"]);
});

const E0 = "\uE000", E1 = "\uE001";

it.each(["floor", "full"])("draws what the owner's Mac hid as blurs when the item says %s, with nothing under them", async (level) => {
  snapshot = {
    ...task, level, title: `Rotate ${E0}s24${E1} today`, project: `Acme ${E0}n8${E1}`, labels: [`ui`, `${E0}e12${E1}`],
    text: `Mail ${E0}e12${E1} or call \`${E0}p16${E1}\`, see [${E0}n8${E1}'s notes](https://example.test/notes), and an unended ${E0}a4`,
  };
  await open();
  await vi.waitFor(() => expect(document.querySelector("article .redacted")).not.toBeNull());
  const blurs = [...document.querySelectorAll<HTMLElement>(".redacted")].map((b) => [b.dataset.kind, b.getAttribute("aria-label"), b.textContent!.length]);
  expect(blurs).toEqual([
    ["n", "Hidden name", 8],
    ["s", "Hidden key", 24],
    ["e", "Hidden email", 12],
    ["e", "Hidden email", 12],
    ["p", "Hidden phone number", 16],
    ["n", "Hidden name", 8],
    ["a", "Hidden street address", 4],
  ]);
  expect(document.querySelector("article code .redacted")).not.toBeNull();
  expect(document.querySelector("article a.md-link .redacted")).not.toBeNull();
  expect(document.body.textContent).not.toMatch(/[\uE000\uE001]/);
  expect(document.querySelector("h1")!.textContent).toBe(`Rotate ${"\u2007".repeat(24)} today`);
});

it.each([
  ["light", "article", "rgba(33, 32, 28, .25)", ""],
  // The text's own colour, so it shows on the dark page and on the risk pill, which stays white.
  ["dark", "article", "currentcolor", ".3"],
  // The top bar is black with light text in both modes.
  ["light", ".banner .project", "currentcolor", ".3"],
  ["dark", ".banner .project", "currentcolor", ".3"],
])("draws a blur that shows in %s mode in %s", async (scheme, where, background, opacity) => {
  snapshot = { ...item, level: "full", project: `Acme ${E0}n8${E1}`, text: `Mail ${E0}e12${E1}` };
  await open();
  await vi.waitFor(() => expect(document.querySelector("article .redacted")).not.toBeNull());
  const device = (window as unknown as { happyDOM: { settings: { device: { prefersColorScheme: string } } } }).happyDOM.settings.device;
  const style = document.createElement("style");
  style.textContent = /<style[^>]*>([\s\S]*?)<\/style>/.exec(served)![1];
  document.head.append(style);
  device.prefersColorScheme = scheme;
  try {
    const blur = getComputedStyle(document.querySelector(`${where} .redacted`)!);
    expect([blur.backgroundColor.toLowerCase(), blur.opacity]).toEqual([background, opacity]);
  } finally {
    device.prefersColorScheme = "light";
    style.remove();
  }
});

it("shows placeholder characters as they are in an item that hides nothing, so no one can forge a blur", async () => {
  snapshot = { ...item, text: `Not hidden: ${E0}e12${E1}` };
  await open();
  await vi.waitFor(() => expect(document.querySelector("article")!.textContent).toContain(`${E0}e12${E1}`));
  expect(document.querySelector(".redacted")).toBeNull();
});

it("serves the app's own renderer ahead of the page's script", async () => {
  await open();
  const { redactedParts } = await import("./redactedText");
  expect(served).toContain(`const redactedParts = ${redactedParts.toString()};`);
});

it.each(chatMarkdownCases)("draws the chat Markdown case '$name' as the app does, or as the case says the page differs", async (c) => {
  snapshot = { ...item, kind: "message", id: "turn-1", text: c.text };
  await open();
  const article = document.querySelector("article")!;
  await vi.waitFor(() => expect(chatMarkdownShape(article.children)).toEqual(c.sharedPage?.shape ?? c.shape));
});

it("links a bare https address without the punctuation after it, and leaves http and code alone", async () => {
  snapshot = { ...item, kind: "message", id: "turn-1", text: "Read https://yoke.is/docs/(intro). Not http://yoke.is or `https://yoke.is/x`, nor a.https://yoke.is." };
  await open();
  await vi.waitFor(() => expect(document.querySelector("article a.md-link")).not.toBeNull());
  const links = [...document.querySelectorAll<HTMLAnchorElement>("article a")];
  expect(links.map(a => [a.textContent, a.getAttribute("href"), a.target, a.rel])).toEqual([
    ["https://yoke.is/docs/(intro)", "https://yoke.is/docs/(intro)", "_blank", "noopener noreferrer"],
  ]);
  expect(document.querySelector("article p")!.textContent).toContain("(intro). Not http://yoke.is");
});

it("draws > lines as one quote, a quote in a quote inside it, and leaves other > text and code as written", async () => {
  snapshot = { ...item, kind: "message", id: "turn-1", text: "Above\n> first\n>\n> - one\n> > deeper\nBelow\n\n>= 5 passed\n\n```\n> not a quote\n```" };
  await open();
  await vi.waitFor(() => expect(document.querySelector("article blockquote.md-quote")).not.toBeNull());
  const article = document.querySelector("article")!;
  expect([...article.children].map((b) => b.tagName.toLowerCase())).toEqual(["p", "blockquote", "p", "p", "pre"]);
  const quote = article.querySelector("blockquote")!;
  expect([...quote.children].map((b) => [b.tagName.toLowerCase(), b.textContent])).toEqual([
    ["p", "first"],
    ["ul", "one"],
    ["blockquote", "deeper"],
  ]);
  expect(article.children[3].textContent).toBe(">= 5 passed");
  expect(article.querySelector("pre")!.textContent).toBe("> not a quote");
});

it("stops reading quotes in quotes past eight deep, as the app does", async () => {
  snapshot = { ...item, kind: "message", id: "turn-1", text: `${"> ".repeat(12)}deep` };
  await open();
  await vi.waitFor(() => expect(document.querySelector("article blockquote")).not.toBeNull());
  let node = document.querySelector("article")!.firstElementChild!;
  let depth = 0;
  while (node.tagName === "BLOCKQUOTE") {
    node = node.firstElementChild!;
    depth++;
  }
  expect(depth).toBe(8);
  expect(node.textContent).toBe("> > > > deep");
});

it("draws a table's header, rows and alignment, its cells' Markdown inline", async () => {
  snapshot = { ...item, kind: "message", id: "turn-1", text: "| Name | Count |\n|:---|---:|\n| **a** \\| b | 2 |\n| c |\nafter" };
  await open();
  await vi.waitFor(() => expect(document.querySelector("article .markdown-table")).not.toBeNull());
  const table = document.querySelector("article .markdown-table table")!;
  const cells = (tag: string) => [...table.querySelectorAll(tag)].map(c => [c.textContent, c.className]);
  expect(cells("th")).toEqual([["Name", "md-align-left"], ["Count", "md-align-right"]]);
  expect(cells("td")).toEqual([["a | b", "md-align-left"], ["2", "md-align-right"], ["c", "md-align-left"], ["", "md-align-right"], ["after", "md-align-left"], ["", "md-align-right"]]);
  expect(table.querySelector("td strong")!.textContent).toBe("a");
});

// A trim that rescans the address per bracket runs past the test's timeout here.
it("trims a long run of brackets after a bare address, and never links one carrying a redaction", async () => {
  snapshot = { ...item, kind: "message", id: "turn-1", text: `https://yoke.is/a${")".repeat(50_000)} and https://yoke.is/?k=\uE000s30\uE001` };
  await open();
  await vi.waitFor(() => expect(document.querySelector("article a.md-link")).not.toBeNull());
  expect([...document.querySelectorAll("article a")].map(a => a.getAttribute("href"))).toEqual(["https://yoke.is/a", "https://yoke.is/?k="]);
});
