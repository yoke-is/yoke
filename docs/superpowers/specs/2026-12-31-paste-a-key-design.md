# Paste a key: an agent asks for it, and never sees it

Status: proposed, for review before any code.

An app that calls an outside service needs that service's key, and keys expire. A new user's app stopped working when its key did, and they had to fix it by hand in Cloudflare's dashboard. Their agent knew what was wrong, but had no safe way to ask for a new key.

This design gives it one. The agent asks for a key by name. The person pastes it once into a box Yoke draws. The value goes to the Mac's Keychain and, with a deploy, to the app. The agent hears that it worked, or which step failed, and never sees the value.

"App" here means a Worker that Yoke deploys to a preview address: the project's own, or one of its named products.

## 1. What exists, and what is missing

| Part | Today |
|---|---|
| Keeping a key | **Keys** in the Ship tab (#3483). `worker_keys.rs` keeps the values in one Keychain item per project, sorted by preview, and gives back only names |
| Getting it to the app | Each deploy reads the preview's keys and sends them in the upload. The relay passes them to Cloudflare as Worker secrets, and neither stores nor logs them |
| Keeping it out of a deploy's result | `Seen` and `without_keys` hide a reason that holds 8 or more characters in a row of a key |
| Replace and remove | Both are in Keys. Each is a line in `worker-keys.jsonl`: name, who, when, undo |
| An agent asking Yoke for something | An outbox file whose first line is a marker, as for a secret link (`chat/secret_link.rs`) |
| Deploying a preview | **Only a person starts one.** The [safe outputs design](2026-12-25-safe-outputs-design.md) offers agents no deploy |
| Going ahead when nobody answers | Never for keys, at any Autonomy level ([goes ahead unless you object](2026-12-25-goes-ahead-unless-you-object-design.md)) |

Missing: a way for the agent to ask, a box that shows what is asked and by whom, and an answer the agent can act on. The Keychain item, the upload and the relay stay as they are.

## 2. The whole path

1. Fern sees that the shop's payments fail with "expired key". It leaves a request in the project's outbox, naming the key and the app.
2. Yoke checks the request and keeps it as an **ask**. The project's owner gets a row in the Inbox, a card at the end of the chat, and one notification.
3. The owner presses **Paste key**, reads what the box says, and pastes.
4. They press **Save and deploy**, or **Save** to deploy later.
5. Yoke saves the key in the Keychain and deploys as the Deploy button does.
6. Yoke tickets Fern: `STRIPE_KEY for Shop was saved, and Shop was deployed.` Fern checks the app and says so in the chat.

## 3. How an agent asks

An outbox file, with a single-use name, written under a temporary name and then renamed:

```
<!-- yoke:key -->
{"from":"Fern","do":"save","key":"STRIPE_KEY","app":"Shop","service":"Stripe","why":"Payments fail: the key expired today.","asked":"msg-01ABC"}
```

| Field | Rule |
|---|---|
| `from` | An agent or connected session of this project (`agent::member`) |
| `do` | `save` (a new key or a replacement) or `remove` |
| `key` | A name the code can read (`worker_deploy::identifier`), at most 64 characters |
| `app` | Optional. A live named product, by its exact name. Without it, the project's own preview |
| `service` | Up to 40 characters |
| `why` | Up to 200 characters, on one line |
| `asked` | Optional. The chat message this is about |

Any other field refuses the request (`deny_unknown_fields`), so nobody can add a `value`. The refusal is fixed words and never quotes the file.

`service` and `why` lose control characters and characters that reorder text, and pass through `secrets::redact` before they are kept. **They are never compared with a saved key** (section 7).

Yoke refuses when:

- the project isn't on this Mac, or the app doesn't exist or was taken down;
- the app has no Worker code by its config on this Mac, because a static site can't use a key;
- `do` is `remove` and no key has that name;
- `asked` isn't a message in this project's chat;
- a limit below is reached.

The agent can't give an address, a link to press, a command or a folder.

### Stopping a flood

- **One ask per key and app.** A second request joins the open ask and changes none of its words.
- **Three open asks per project**, and ten new ones in 24 hours.
- **Not now** means no for 24 hours: that key and app can't be asked for again until then.
- An open ask ends after 7 days.
- A refusal goes only beside the outbox file (`.why`) and, for a session, in its inbox. It makes no chat note, no ticket and no notification.
- While everything is stopped, requests wait in the outbox.

The limits are per project, not per agent, because an agent can write another's name in `from`.

## 4. The box

> **STRIPE_KEY for Shop**
> Replaces the key saved on 3 October by Dana.
>
> App: **Shop**, shop--acme.example, from the folder `apps/shop`
> Asked by: **Fern**, 2 minutes ago, about Dana's message "Checkout is broken"
>
> Fern says it's for: Stripe
> Fern says: "Payments fail: the key expired today."
>
> [ Paste the key ]  51 characters
>
> Use a key made for this app, never a password. The app's code can use this key, and agents write that code.
> Save and deploy publishes the folder as it is now. It has changes that aren't in a commit.
>
> **Save and deploy**  Save  Not now

**Facts and claims are kept apart.** Yoke works out the app, address, folder, whether a key is replaced, when and by whom, and who wrote the cited message. The service and the reason are the agent's, always after "Fern says", in plain text with no working links. A false reason can't change what Yoke says beside it.

What the person can check:

- **Which app gets it.** If another app in the project has a key of the same name, the box says: "Shop admin has a STRIPE_KEY too. This changes only Shop's."
- **Whether the code expects it.** If the config lists the name under `secrets.required`, the box says "Shop's config asks for this key". If not, it says "Shop's config doesn't mention this key".
- **Whether the paste is whole**, by its length. The value is never shown, not even its last characters.

**What is on screen is what is saved.** An ask never changes once kept. The window sends the ask's id and the value; the backend takes the key's name and app from its own record. So a second request can't swap the app under the person's hands.

**Remove** has the same box without a field: "Remove STRIPE_KEY from Shop", then **Remove and deploy**, **Remove** and **Not now**. It says that the version kept for Roll back still holds the old key, and to turn the key off where they got it.

### After Save

- **Saved and deployed:** "STRIPE_KEY is saved and Shop is live with it."
- **Saved, and the deploy failed:** "STRIPE_KEY is saved. Shop still runs with what it had, because the deploy failed: …" and **Deploy again**. The reason is the one the Ship tab shows, after `without_keys`. The key stays saved, so nobody pastes twice.
- **Clear clipboard** empties the clipboard. It is a button, because many services show a key only once and the person may need it elsewhere.

### Wrong and empty values

| Value | What happens |
|---|---|
| Empty, or only spaces | Save stays off, and the backend refuses it too |
| Over 5 KB | "That key is too long", as in Keys |
| The key this app already has | "That's the key Shop already has. If it expired, make a new one at the service." Nothing is saved, and **Deploy** is offered in case the live app doesn't have it yet. Only the person sees this |
| Wrong, but well formed | Yoke can't tell. It saves it, and the agent finds out by using the app. It can ask again |
| Several lines (a PEM file) | Kept whole, as Keys does |

Yoke keeps no copy of a replaced key. The box says so before the person saves.

## 5. Where the box lives, and what could read it

The box is a dialog in Yoke's own window on the project's Mac. There is one at a time, opened from the Inbox or the chat. It uses the password field Keys uses, moved into one shared function so there aren't two versions of it.

| What could read it | What stops it |
|---|---|
| **Page errors.** An uncaught error goes to `yoke.log` and problem reports | The value lives in the field and in the one call that saves it. No error or key in a map is ever built from it. The save call catches its own failure |
| **Drag.** Objects carry context into the chat | The dialog's context is made from the ask, never read from the page. Text can be dropped in; a password field's text can't be dragged out |
| **Screenshots, screen videos, live streams** | The field shows dots. The value is never drawn, on Yoke's captures or macOS's |
| **Screen readers** | A password field gives them dots. The length is read out |
| **Talk.** Holding the talk key works anywhere in the window | It does nothing while the field has focus, so nobody reads a key aloud into a transcript. Read aloud never reads the dialog |
| **Saved drafts, usage counts, browser autofill** | The field is in no draft store and has autocomplete off. No draft, count or log is given the arguments of the save call |
| **A redraw** | The same field element is kept while the dialog is open, then thrown away |
| **A clipboard history app** | **Yoke can't stop it.** Such an app has the key from the moment it is copied. Clear clipboard doesn't clear its history |
| **A program running as the person, YOLO agents included** | **Yoke can't stop it** from reading the clipboard between copy and Clear. The Keychain item is Yoke's own, so macOS should ask the person before another program reads it |

A native macOS sheet would keep the value out of the page altogether. It isn't proposed: Keys already takes values in the page, so both would have to move, and the browser checks couldn't cover it. It is worth its own task if the page ever runs code Yoke didn't write.

**The app's code is the real limit.** Agents write it, and it can send its key anywhere the hosting allows. No box can prevent that. This is why the box says so, and why a person starts the deploy.

## 6. Who and where

- **The owner, on the project's Mac**, is the only one who sees asks and can answer them. The commands are in `HOST_ONLY`, and refuse a project that isn't on this Mac.
- **Invited people and Admins, on any Mac**, see no ask and no box. Passing a key from their Mac to the owner's would send it through the relay in a new way. One of them can still tell an agent that a key expired; the box then shows whose message it was.
- **The phone and the local web view** get no asks. No room message carries one.
- **An agent on another Mac:** Yoke deploys only from the project's own Mac. A request in a project whose agents run elsewhere is refused: "Shop's keys are kept on the Mac that holds the project. Ask from there." Agents of another project can ask one of this project's agents, which decides whether to ask.
- **A connected session** asks and hears back like an agent, through its inbox.

## 7. What the agent learns

Yoke tickets the agent (`send_yoke_ask`), or writes to the session's inbox, because it may have ended its turn. These are the only answers:

| When | Words, with the key's and app's names |
|---|---|
| Request accepted | Nothing. A refused one gets its `.why` |
| Saved, not deployed | `STRIPE_KEY for Shop was saved. Shop gets it at its next deploy, which the owner starts.` |
| Saved or removed, and deployed | `STRIPE_KEY for Shop was saved, and Shop was deployed.` |
| The deploy failed | `STRIPE_KEY for Shop was saved, but the deploy failed. The owner sees why in the Ship tab.` |
| Not now | `The owner didn't add STRIPE_KEY for Shop. Don't ask again for 24 hours.` |
| 7 days passed | `Nobody answered about STRIPE_KEY for Shop in 7 days, so the ask ended.` |

The removal answers say "removed" instead. Each is sent once. While everything is stopped they wait for Resume, and they survive a restart.

**It never hears** the length, whether the value was the same as before, how often the person tried, or the deploy's own reason.

**Nor does it get any answer that depends on a saved value.** `worker_keys::shows` matches any 8 characters in a row. If a request were refused for "holding part of a key", an agent could write guesses in `why` and learn a key one character at a time: many keys start with 8 known characters, such as `sk_live_`. So a request is judged only by its form, the names and the limits.

## 8. What is stored, logged and sent

- **`key-asks.json`** in Yoke's data folder: the ask's id, project, preview, key name, `do`, agent, service, why, cited message, times, state, and whether the agent was told. Never a value. A finished ask is kept 7 days. A damaged file is set aside and asks start empty; keys aren't affected.
- **`worker-keys.jsonl`** gets its line, as today, plus `"asked_by":"Fern"`.
- **The project's audit log** gets who asked, and who saved, removed or declined, by name only.
- **Undo:** remove or replace the key and deploy again. A **Not now** is undone by adding the key under Keys in the Ship tab.
- **Leaving the Mac:** nothing new goes to the relay or Cloudflare. The agent's ticket holds the key's name, so its model provider sees that name. `AGENTS.md` ("What leaves the Mac") must say so.
- **Forgetting a project** deletes its asks with its keys.

## 9. When things overlap

| Meanwhile | Result |
|---|---|
| The person adds the key under Keys in the Ship tab | The ask is answered as saved |
| They save, then deploy from the Ship tab or an epic | The ask takes that deploy's result |
| A deploy was already running when they saved | It counts only if it read its keys after the save. Otherwise the ask stays "saved" |
| The app is taken down, or the project forgotten, with the box open | Save is refused with the reason, and the ask ends |
| Yoke quits after the Keychain save, before the ask is updated | At launch the ask is still open. Pasting the same key then says the app already has it, and offers **Deploy**. A removal whose key is already gone counts as done |
| Yoke quits during the deploy | At launch the agent is told "saved", not "deployed" |
| Stop is pressed | Saving works, since it stays on the Mac. Deploying is refused, as today |
| Save is pressed twice | The buttons are off until the first ends |

## 10. The planted key test

A test puts in a key that exists nowhere else, then looks for it everywhere.

**In Rust**, with the stand-in kitchen, relay and Keychain that the deploy tests use: ask, save, deploy; replace with a second key while the relay refuses and quotes it back; remove. Then search for both keys, whole, in any 8-character piece, in base64, percent-encoded and JSON-escaped, in:

- every file under Yoke's data folder, the project folder and the stand-in home (outbox, sessions, replies);
- the log file and the log kept in memory;
- every argument and input given to `kitchen`, `git` and `wrangler`;
- every ticket, chat event, audit entry, room message and command answer;
- every request to the relay, where it may appear once, inside `secrets`.

**In the browser**, in Chromium and WebKit: paste a key, force a redraw, throw an uncaught error while it is there, make the save fail, then succeed. Search the page's HTML, every attribute, the accessibility tree, local and session storage, the console, the log lines sent, and the arguments of every command except the save.

**The search must prove it can find.** Each run first checks that it finds the key in the one place it belongs: the relay's `secrets`, and the save call.

**By hand, once, in the built app with a made-up key:** VoiceOver, a Yoke screenshot, a screen video, and dictation with the field focused. A browser check can't show these.

## 11. Known limits

- `from` is a claim. Any agent on the Mac can write another's name, as with secret links today. The box's facts don't rest on it.
- Yoke can't tell whether a key is right, or what it may do at the service.
- Roll back brings back the key that version had, which may be the expired one.
- Keys of a product that was taken down stay with yoke-0b6v.33.
- A deploy's logged result already depends on saved keys: a skipped file whose name holds 8 characters of one is listed without its name in `deploys.jsonl`, which an agent on the Mac can read. That is so today. An agent that can write such files can also write code that sends the key away, so it gains nothing new.
- The relay must be running #3483's code. Until then a deploy with keys is refused, with the reason.
- An expired key in an app Yoke didn't deploy isn't covered (question 1).

## 12. Questions

**1. Which apps does this cover?**
- **A (recommended).** Apps deployed through Yoke. For any other, the agent is told Yoke can't, and the person does it by hand.
- **B.** Also apps in the person's own Cloudflare account. Yoke would hold a Cloudflare credential of theirs, which is a bigger secret than the key. Using the project's own `wrangler` instead isn't safe, since agents can change that program.
- *If A is wrong:* someone whose app is in their own account still has the problem that started this. B can be added later without undoing A.

**2. What does Save and deploy publish?**
- **A (recommended for now).** The project's folder as it is, like every deploy. The box warns when it has uncommitted changes, and **Save** alone is there.
- **B.** Only the new key, with the live code untouched. It fits an expired key best. It needs a new relay route, and Cloudflare's way of changing one secret on a hosted Worker has to be tried on staging first.
- *If A is wrong:* fixing a key puts half-finished work live, and Roll back returns the old code with the expired key. The way out is another deploy.

**3. May an agent ask without being told to?**
- **A (recommended).** Yes, within the limits in section 3. Agents often notice an expired key first.
- **B.** Only when it cites the owner's own message from the last day, as for secret links.
- *If A is wrong:* up to ten unwanted asks a day per project, and a turned agent gets a trusted-looking place to fish for a key. *If B is wrong:* the app stays broken until the owner happens to notice.

## 13. Open pull requests on the same files

None builds this. Expect merges with #3906 and #3677 (`sitePreview.ts`), #3881, #3201 and #3146 (outbox answers in `chat/agent.rs`), #3253 (audit entries), #3604 and #3885 (`inboxView.ts`), and #3249 and #3745 (`preamble.rs`). If #3201 lands first, use its way of leaving a reason beside a file.

## Chunks

### Global Constraints

These hold in every chunk.

- A value is in: the password field, the arguments of `key_ask_save` and `worker_key_set`, `worker_keys`, and the deploy upload. Nowhere else, tests aside. No type that holds one has `Debug` or `Serialize`.
- Nothing this design adds for agents to read depends on a saved value, not even a refusal.
- The key's name and app come from the kept ask, never from the window.
- Only the owner's window on the project's Mac sees or answers an ask. New commands go in `HOST_ONLY` and in one group in `stop.rs`.
- Words for agents are fixed constants with only the key's and app's names put in.
- A person starts every save, removal and deploy. No Autonomy level changes that.
- Tests never touch the real Keychain, Cloudflare or a sign-in. Made-up keys only.
- No agent is told about asking until chunk 5.
- Line counts are net, without tests, then tests.

### Chunk 1: Asks, kept and limited

Sections 3 (rules and limits) and 8 (`key-asks.json`). New `src-tauri/src/key_asks.rs`. No caller yet.

```rust
pub enum Do { Save, Remove }
pub enum State { Open, Saved { at: u64, deploying: bool }, Deployed, DeployFailed, Declined, Expired }
pub struct Ask { pub id: String, pub preview: String, pub key: String, pub what: Do, pub from: String,
    pub service: String, pub why: String, pub asked: Option<String>, pub at: u64, pub state: State, told: bool }
pub fn add(store: &Store, new: New, now: u64) -> Result<Ask, Refused>; // joins an open one
pub fn open(store: &Store, project: &str, now: u64) -> io::Result<Vec<Ask>>;
pub fn settle(store: &Store, id: &str, to: State) -> io::Result<Ask>;
pub fn untold(store: &Store) -> io::Result<Vec<Ask>>;
pub fn forget_project(store: &Store, project: &str) -> io::Result<()>;
```

Done when tests show: each limit at its edge; a joined request changes no words; Not now holds for 24 hours, also after a restart; an ask ends at 7 days; a damaged file is set aside; forgetting the project deletes its asks.

About 220 lines, 200 of tests.

### Chunk 2: Answering an ask

Sections 4 (values), 6, 8 (logs) and 9. Needs chunk 1. In `lib.rs`, `worker_keys.rs` and `key_asks.rs`.

```rust
key_asks(id) -> Vec<AskView>            // the ask, plus the facts Yoke works out
key_ask_save(ask, value, deploying) -> AskView
key_ask_remove(ask, deploying) -> AskView
key_ask_decline(ask) -> AskView
worker_keys::set(.., asked_by: Option<&str>)   // and remove
key_asks::key_changed(store, preview, key, what, at)     // from worker_key_set and _remove too
key_asks::deploy_ended(store, preview, keys_read_at, ok) // from deploy_preview, once logged
```

`keys_read_at` is taken just before `with_keys` reads the Keychain. The deploy itself stays the existing `site_deploy` command.

Done when tests show: every row of section 9 that has no window in it; a guest's window and a project on another Mac are refused; the same key again is refused and changes no file; two apps with one key name change apart.

About 230 lines, 260 of tests.

### Chunk 3: The box

Sections 4 and 5. Needs chunk 2. New `src/components/keyAsk.ts` and `keyField.ts` (the field moved out of `workerKeys.ts`). Rows in `inboxView.ts`, a card in `chatView.ts`, one notification (as `tellAboutRequest` does it, with words of its own, since there is nothing to approve), the talk key held off in the field, and stand-in asks in `dev/mock.ts`.

```ts
keyField(opts: { onChange(): void }): { el: HTMLElement; value(): string; clear(): void }
openKeyAsk(ask: KeyAskView): void
keyAskCards(p: Project): HTMLElement[]
```

The deploy goes through the existing `deployWithKeys`.

Done when: `dev/keyAsk.check.mjs` passes in Chromium and WebKit at 1440 and 700 wide, covering both `do` values, each result in section 4, a redraw while typing, and keyboard focus on open and close; `dev/workerKeys.check.mjs` still passes; screenshots of each state are in the pull request; the checks by hand in section 10 are done and described there.

About 300 lines, 330 of tests and checks.

### Chunk 4: Requests in, answers out

Sections 3 (the file) and 7. Needs chunks 1 and 2. New `src-tauri/src/chat/key_ask.rs`, called from the outbox loop in `chat.rs` beside `secret_link`.

```rust
pub(super) const MARKER: &str = "<!-- yoke:key -->";
impl Threads { pub(super) fn agent_key_ask(&self, bridge, project, post, deliver) -> Result<bool> } // file done with
pub(crate) fn tell(bridge: &KitchenBridge, ask: &Ask, deliver: &dyn Fn() -> bool) -> bool;
```

Done when tests show: each refusal's words; a file with a `value` field is refused without being quoted; a `why` holding part of a saved key gets the same answer as one that doesn't; each answer is sent once, waits for Resume and survives a restart; a session hears through its inbox.

About 190 lines, 240 of tests.

### Chunk 5: The planted key, then on

Section 10. Needs all the others. The Rust test, the browser search added to `dev/keyAsk.check.mjs`, and then the line that tells agents: in `preamble.rs`, only for a project on this Mac whose config names a Worker. It ends with "Never ask anyone to paste a key into the chat." Also `docs/agent-requests.md`, `docs/deploy.md` and `AGENTS.md` (what leaves the Mac, and one more case where Yoke tickets an agent itself).

Done when: both searches pass; each fails when a leak is put in on purpose (the value in an error, in a ticket, and in a log line), with that output in the pull request; an agent in a test project asks, the box is answered with a made-up key, and the agent hears the result.

About 60 lines, 280 of tests.

**In all: about 1,000 lines of code and 1,310 of tests.** Chunks 3 and 4 can be built at the same time.
