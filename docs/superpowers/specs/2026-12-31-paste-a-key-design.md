# Paste a key: an agent asks for it, and never sees it

Status: the first version, as decided on 31 December 2026. For review before any code.

**This covers only apps deployed through Yoke.** The need came from a new user whose app stopped when its API key expired. They fixed it by hand in Cloudflare's dashboard, so their app was almost certainly in their own Cloudflare account. **This version would not have helped them.** Doing so would mean Yoke holding a Cloudflare credential of theirs, which needs a design of its own.

For an app deployed through Yoke, an agent that sees a key is missing or expired can ask for it by name. The person pastes it into a box Yoke draws and presses **Save**. It stays in the Mac's Keychain until the next deploy, which the person starts in the Ship tab. The agent hears that it was saved, and later that a deploy sent it. It never sees the value.

"App" here means a Worker that Yoke deploys: the project's own preview, or one of its named products.

**Two things differ from the task as written:**

- The task says the agent can "then deploy with it". Here the person deploys, because only a person starts a preview deploy in Yoke today.
- The task says deleting a key works the same way. Here the person deletes it under **Keys** in the Ship tab, as today. An expired key needs replacing, not deleting.

## 1. What exists, and what is missing

| Part | Today |
|---|---|
| Keeping, replacing and removing a key | **Keys** in the Ship tab. `worker_keys.rs` keeps the values in one Keychain item per project, and gives the window only names |
| Getting it to the app | A deploy reads the preview's keys just before it uploads, and sends them as Worker secrets (`Ready::with_keys`) |
| Keeping it out of a deploy's result | `without_keys` hides a reason that holds 8 or more characters in a row of a key |
| An agent asking Yoke for something | An outbox file whose first line is a marker, as for a secret link (`chat/secret_link.rs`) |

Missing: a way to ask, a box opened at the right key, and an answer. The Keychain item, the upload and the relay don't change.

## 2. How an agent asks

An outbox file, written under a temporary name and then renamed:

```
<!-- yoke:key -->
{"from":"Fern","key":"STRIPE_KEY","app":"Shop","service":"Stripe","why":"Payments fail: the key expired today."}
```

| Field | Rule |
|---|---|
| `from` | An agent or connected session of this project (`agent::member`), at most 40 characters |
| `key` | A name the code can read (`worker_deploy::identifier`, at most 64 characters), and not a key itself (`secrets::key_as_name`). The refusal doesn't repeat it |
| `app` | Optional: a named product that is up, by its exact name (`site_deploy::named`). Without it, the project's own preview, whether or not it is up |
| `service` | Up to 40 characters; a longer one is refused |
| `why` | Up to 200 characters; a longer one is refused |

An agent may ask without being told to. Any other field refuses the request (`deny_unknown_fields`), so nobody can add a `value`, a link or a command.

`from`, `service` and `why` become one line, lose every invisible character, and pass through the strict screen, `secrets::strict_spans`, before they are kept. An invisible character can split a key, so the text is read both with and without them. It also hides a short key that starts with `sk_live_` or `rk_live_`.

**Yoke refuses when:**

- the project isn't on this Mac;
- no named product with that name is up;
- the app's config on this Mac names no Worker (`main`), since a static site can't use a key. A config that can't be read doesn't stop an ask;
- an ask for that key and app hasn't ended yet: "already asked";
- the owner pressed **Not now** for that key and app in the last 24 hours;
- the project has 3 asks that are Open, or has made 10 in the last 24 hours. An ask that is Saved doesn't count towards the 3: it waits for a deploy, not for an answer.

The limits are per project, not per agent, because an agent can write another's name in `from`. A refused request doesn't count towards the 10.

Only this project's agents and sessions draw on these limits; a person never does. At a limit, the agent reads in its refusal which one it met and when it can ask again, and the owner can still add any key under Keys.

A refusal is fixed words that never quote the file. It goes beside the outbox file (`.why`) and, for a session, in its inbox. It makes no chat note, ticket or notification. While everything is stopped, requests wait in the outbox.

**No refusal depends on a saved key.** `worker_keys::shows` matches any 8 characters in a row, so a refusal for "holding part of a key" would let an agent guess a key one character at a time. A request is judged only by its form, the names and the limits.

## 3. What the owner sees

One row in the Inbox and one notification, both in Yoke's fixed words: **"An agent asks for a key for Shop"**. Neither shows anything the agent wrote. **Open** shows the box:

> **An agent asks for a key for Shop**
>
> App: **Shop**, shop--acme.example
> **New to Shop:** it has no key with this name yet.
>
> **The agent says** (Yoke hasn't checked any of this)
> Name: `STRIPE_KEY`
> From: Fern
> For: "Stripe"
> Why: "Payments fail: the key expired today."
>
> [ Paste the key ]  51 characters
>
> Use a key made for this app, never a password. The app's code can use this key, and agents write that code.
> Saving puts nothing live. Shop gets the key at its next deploy.
>
> **Save**  Not now

### Yoke's words and the agent's words

**Everything an agent wrote is shown under "The agent says", and nowhere else.** That includes the key's name and who asked. `YOUR_GITHUB_PASSWORD` is a valid name, and any agent on the Mac can write another's name in `from`.

Yoke states only what it works out itself:

- **The app and its address.** For a project's own preview that isn't up: "Shop isn't up. Deploying puts it up; the Ship tab shows the price and who can open it."
- **Whether Shop has a key with this name**, from the Keychain. Either "New to Shop: it has no key with this name yet", which is the case to be careful with, or "Shop has a key with this name. Saving replaces it, and Yoke keeps no copy of the old one." If the Keychain can't be read, the box says so and Save is off.

The box shows no cited message and doesn't say whether the app's config lists the key. An agent picks the first and can edit the second, so either would lend an unproven request some weight.

The agent's text is plain, quoted and capped, with no working links. Its group has a border and the heading above, which a screen reader also reads.

### What is on screen is what is saved

The window sends the ask's id and value, and also the key's name, the app and whether a key is replaced, as it showed them. The backend works them out again when Save is pressed. If any differs, it saves nothing and says: "This changed while the box was open. Check it and save again." Focus goes to what the box shows now, not back to the field, so a second Return can't save it unread.

### After Save

> Saved on this Mac. Shop doesn't have it yet: it goes with the next deploy.
> A deploy builds and publishes Shop from its files as they are then, agents' unreviewed changes included, with every key saved for it. If you don't know what changed, find out before you deploy.
> Your clipboard may still hold the key. Copy something else to clear it.
>
> **Open the Ship tab**  Close

The link opens the app's Preview section, which already shows the price, who can open the app, the checks and **Deploy**. The box itself never deploys. The Ship tab also shows its usual "Deploy again to update the live Worker" under Keys, now with the same two sentences about what a deploy publishes.

### Values

| Value | What happens |
|---|---|
| Empty, or only spaces | Save stays off, and the backend refuses it too |
| Over 5 KB | "That key is too long", as in Keys |
| The key this app already has | Saved like any other, so the ask is answered. The window adds: "That's the key Shop already had. If it expired, make a new one at the service." Nothing on disk or told to the agent shows that it was the same |
| A key whose text is in the key's name | Refused, as in Keys. The ask stays open, and the agent hears nothing about it |
| Wrong, but well formed | Yoke can't tell. The agent finds out by using the app after a deploy, and can ask again |
| Several lines (a PEM file) | Kept whole, whether pasted or dropped in |

The value is never shown, only its length.

## 4. What the agent hears

Yoke tickets the agent (`send_yoke_ask`, which puts "Yoke, not a person, asks:" in front), or writes to the session's inbox. These are the only answers. `STRIPE_KEY` and `Shop` stand for the names in the ask.

| When | Words |
|---|---|
| Saved | `Yoke, not a person, asks: note that the owner saved STRIPE_KEY for Shop. The running app doesn't have it yet. It goes with the next deploy, which the owner starts in the Ship tab.` |
| A deploy sent it | `Yoke, not a person, asks: check Shop now. A deploy just sent it the STRIPE_KEY saved in Yoke. Yoke can't tell whether the key works.` |
| Not now | `Yoke, not a person, asks: don't ask for STRIPE_KEY for Shop again for 24 hours. The owner chose Not now.` |
| Removed under Keys while Saved | `Yoke, not a person, asks: note that the owner removed STRIPE_KEY for Shop in Yoke. The running app may still have it until the next deploy.` |

The last one doesn't say that no deploy sent the key: it can be removed while it is being uploaded, or after a deploy whose answer was lost.

An ask that ends any other way ends silently (section 5). A deploy that fails, or that doesn't send the key, tells the agent nothing: "It goes with the next deploy" is still true.

The agent never hears the key's length, whether it was the same as before, how often the owner tried, or why a deploy failed.

**An answer is sent at most once.** It is recorded as told before the ticket goes, as agent requests do, so a crash in between can lose an answer but never repeat it. Only `NotDelivered`, which means the ticket surely wasn't queued, is tried again. Answers wait while everything is stopped, survive a restart, and are dropped after 7 days. If the ask has moved on before an answer went out, only the newest is sent.

### When Yoke may say "a deploy sent it"

**Not when a deploy merely succeeds.** A Worker project deploys as a static site when the relay can't host Workers (`Plan::StaticWithoutWorker`), and one whose config no longer names a Worker does too. Both are logged as `ok`, and neither sends a key.

So `deploy_preview` does three things:

1. Just before `with_keys` reads the Keychain, it lists the app's asks that are **Saved**. An ask becomes Saved only after its key is in the Keychain, so this read finds that key or a newer one.
2. After `with_keys`, it takes the names of the keys in the upload itself. A static site has none.
3. Once the relay has answered that the deploy is up, each listed ask whose key's name was in the upload becomes **Sent**.

Anything else leaves the ask Saved. That covers each early exit from `deploy_preview`, a refusal, a static site, a key that isn't in the upload, and a relay that couldn't be reached. A key removed under Keys while a deploy runs makes its ask Removed (section 5), and the deploy never makes that one Sent.

An ask has no "deploying" state, so a failed or stopped deploy leaves nothing to clear. A key saved during a deploy, after step 1, waits for the next one: the agent may hear late, but never too early.

## 5. How an ask ends

| From | What happens | Then |
|---|---|---|
| Open | The owner presses Save, or adds the key under Keys | **Saved** |
| Open | Not now | **Declined**, which ends it |
| Saved | A deploy sends it (section 4) | **Sent**, which ends it |
| Saved | The owner removes the key under Keys | **Removed**, which ends it |
| Open or Saved | 7 days in that state | Ends silently |
| Open or Saved | A named product isn't up any more, or the project isn't on this Mac any more | Ends silently |
| Any | The project is forgotten | Deleted with its keys |

The silent ends are worked out each time asks are read, so no timer can miss one. Once an ask has ended, the agent can ask for that key again, unless it was Not now.

**When things overlap:**

| Meanwhile | Result |
|---|---|
| The app is taken down or the project forgotten with the box open | Save is refused with the reason |
| Yoke quits after the Keychain save, before the ask is updated | The ask is still Open. The owner can paste the same key again, which answers it, or it ends at 7 days. The agent hears nothing false |
| The key is saved, but `key-asks.json` can't be written | The ask is still Open, as above. The window says: "The key is saved on this Mac, but Yoke couldn't record it, so the agent wasn't told." |
| Yoke quits during a deploy | The ask stays Saved, and the next deploy that sends the key ends it |
| The owner replaces the key under Keys after saving | The ask stays Saved. The deploy sends the newer key |
| Everything is stopped | Save works, since nothing leaves the Mac. The answer waits for Resume |
| Save is pressed twice | The buttons are off until the first ends |
| Not now, or a take-down, while a save is on its way | The first wins. If the ask has ended, Save keeps no key and says why. If the key is saved first, Not now says the request was already answered |

## 6. Who and where

- **The owner's window on the project's Mac** is the only place that shows or answers an ask. The commands are in `HOST_ONLY` and refuse a project that isn't on this Mac.
- **Invited people, the phone and the web app** get nothing. No room message carries an ask. An invited person can tell an agent that a key expired, and the box then shows the agent's request like any other.
- **Agents on another Mac** can't ask, because keys are kept, and apps deployed, on the project's own Mac.

## 7. What is stored, and what leaves the Mac

- **`key-asks.json`** in Yoke's data folder: each ask's id, preview, key's name, agent, service, why, times, state, which answer was told, and how many times its key was saved. That count keeps a deploy that sent an earlier key from ending the ask. Never a value, nor whether one was the same. An ended ask is kept 7 days. A damaged file is set aside and asks start empty; keys aren't affected.
- **`worker-keys.jsonl`** gets its usual line for each save, with its undo.
- **Leaving the Mac:** nothing new goes to the relay or Cloudflare. The answer to the agent holds the key's name, so its model provider sees that name. `AGENTS.md` ("What leaves the Mac") must say so.
- **Undo:** remove or replace the key under Keys. Not now is undone by adding the key there.

## 8. What could read the key

The box uses the same password field as Keys, moved into one shared function. The value is in that field and in the one call that saves it. No error, log line, draft, count or drag context is built from it, and the field is emptied when the box closes.

**What Yoke can't stop:**

- **The app's own code.** Agents write it, and it can send its key anywhere. One misled agent could write such code, ask for a key, and wait for the owner to deploy. It doesn't have to commit it: a deploy builds the folder as it stands. The owner can also deploy from an epic's panel or while sharing a page, away from the box's words. Save alone puts nothing live, and the box says who writes the code and what a deploy publishes, but nothing shows what changed since the last deploy.
- **The clipboard.** A clipboard history app, or a program running as the person (YOLO agents included), can read a copied key.
- **Yoke's own plain files.** A program running as the person can edit `key-asks.json` or `deploys.jsonl`. It could add an ask past the limits, or give a false address. The check at Save stops it from changing the key's name or app under an open box, and the value isn't in any of these files.

## 9. Known limits

- An app Yoke didn't deploy isn't covered.
- Roll back brings back the key that version had, which may be the expired one. The Ship tab says so.
- Keys of a product that was taken down stay in the Keychain, as today.
- If a key is replaced during its upload and `key-asks.json` can't be written just then, the deploy of the older key can still make the ask Sent. The log says the ask couldn't be marked.
- Holding the talk key while the field has focus is no different here from Keys today.
- The relay must take keys (`worker_secrets`). Until it does, a deploy with keys is refused with the reason, and asks stay Saved.

**Left for later, on purpose:** Save and deploy, a key changed without publishing code, asking to remove a key, a card in the chat, joining an open ask, and apps in a person's own Cloudflare account. None needs this version undone.

## 10. The planted key test

A test uses a made-up key that exists nowhere else, then looks for it everywhere.

**In Rust**, with the stand-in Keychain, relay and agents that the deploy tests use: ask, save, deploy, then replace it while the relay refuses and quotes it back. Look for both keys, whole, in any 8-character piece, and in base64, in:

- every file under Yoke's data folder, the project folder and the stand-in home;
- the log;
- every argument and input given to another program;
- every ticket, chat event, room message and command answer;
- every request to the relay, where it may appear once, inside `secrets`.

**In the browser**, in Chromium and WebKit: paste a key, force a redraw, throw an uncaught error, make the save fail, then succeed. Look in the page's HTML and attributes, local and session storage, the console, and the arguments of every command except the save.

**Each search first proves it can find the key** where it belongs: in the relay's `secrets`, and in the save call.

## 11. Open pull requests on the same files

None builds this. Expect merges with #3906 and #3677 (`lib.rs`, `sitePreview.ts`), #3881 and #3201 (`chat.rs`), #3146 and #3745 (`chat.rs`, `preamble.rs`), #3249 (those and `inboxView.ts`), and #3604 and #3885 (`inboxView.ts`). If #3201 lands first, use its way of leaving a reason beside a file.

## Chunks

Each lands alone, in this order. Chunk 3 can be built beside chunk 4, but must land first, so that no ask is ever kept without a box to answer it. Agents aren't told that they can ask until chunk 5.

Line counts are net estimates. **A chunk that goes a quarter over stops and asks.**

### Rules for every chunk

- A value is only in the password field, the arguments of `key_ask_save` and `worker_key_set`, `worker_keys`, and the deploy upload. No type that holds one has `Debug` or `Serialize`.
- Nothing an agent can read depends on a saved value.
- What an agent wrote is shown only under "The agent says".
- Words for agents are fixed, with only the key's and app's names put in.
- A person starts every save and every deploy, at every Autonomy level.
- Tests never touch the real Keychain, Cloudflare or a sign-in.

### Chunk 1: Asks, kept and limited

Sections 2 (rules and limits), 5 (states and time) and 7. New `src-tauri/src/key_asks.rs`, with no caller but `forget_project`.

```rust
pub enum State { Open, Saved, Sent, Declined, Removed }
pub struct Ask { pub id: String, pub preview: String, pub key: String, pub from: String,
    pub service: String, pub why: String, pub at: u64, pub state: State, pub since: u64,
    taken_down: usize, told: Option<State> }
pub fn add(store: &Store, new: New, now: u64) -> Result<Ask, Refused>;
pub fn current(store: &Store, project: &str, now: u64) -> io::Result<Vec<Ask>>; // Open and Saved
pub fn settle(store: &Store, id: &str, from: State, to: State, now: u64) -> io::Result<bool>;
```

**Done when tests show:**
- each limit at its edge, and that a refused request doesn't count;
- a second ask is refused while the first is Open or Saved, and accepted once it is Sent;
- Not now holds for 24 hours, also after a restart;
- an ask ends after 7 days as Open, and after 7 days as Saved;
- `settle` changes nothing when the ask is no longer in `from`;
- a damaged file is set aside, and forgetting a project deletes its asks.

About 280 lines, 265 of tests.

### Chunk 2: Answering, and what a deploy sent

In two parts: **2a**, what a change under Keys and a deploy do to an ask, then **2b**, the three commands on top of it.

Sections 3 (values, and what is on screen), 4 (when Yoke may say it) and 5. In `lib.rs`, `site_deploy.rs`, `worker_keys.rs` and `key_asks.rs`.

```rust
// 2b
key_asks(id) -> Vec<AskView>                                   // Open asks, with the facts of section 3
key_ask_save(ask, shown: Shown, value) -> Changed { names, same, recorded } // Shown { key, preview, replaces }
key_ask_decline(ask)
// 2a
Ready::key_names(&self) -> Vec<String>                         // the keys in the upload
key_asks::key_changed(store, preview, key, removed: bool)      // from worker_keys::change, under its lock
key_asks::sent(store, preview, listed: &[Ask], names: &[String]) // from deploy_preview
```

**2a is done when tests show:**
- the rows of section 5's two tables about a change under Keys or a deploy;
- a deploy that sends the key makes its ask Sent, and no other app's;
- the ask stays Saved after a static fallback, a config that lost its `main`, a refusal, an unreachable relay, a Stop, and a deploy whose record can't be read;
- a key removed under Keys during the build or the upload makes its ask Removed, never Sent. Chunk 4 tests the words for it, which don't say whether a deploy sent the key;
- a key saved after step 1 of section 4 waits for the next deploy.

About 70 lines, 250 of tests.

**2b is done when tests show:**
- the other rows of section 5's two tables that need no window;
- a save is refused when the key's name, app or `replaces` differs from what was shown;
- the same key again answers the ask, and no file differs from a save of a new key except in its times and ids;
- a guest's window and a project on another Mac are refused, and the three commands work while everything is stopped (`HOST_ONLY` in `lib.rs` and `SAFE_WHILE_STOPPED` in `stop.rs`).

About 155 lines, 200 of tests.

### Chunk 3: The box

Section 3. New `src/components/keyAsk.ts`, and `keyField.ts` moved out of `workerKeys.ts`. A row in `inboxView.ts`, one notification, and stand-in asks in `dev/mock.ts`.

```ts
keyField(onChange: () => void): { el: HTMLInputElement; value(): string; clear(): void }
openKeyAsk(ask: KeyAsk, from: HTMLElement): void // focus goes back to from
keySaved(id: string, names: string[]): void // in workerKeys.ts: the Ship tab then says to deploy again
showPreview(id: string): void // in sitePreview.ts: the Ship tab lands on this app's section
```

**Done when:**
- `dev/keyAsk.check.mjs` passes in Chromium and WebKit, at 1440 and 700 wide. It covers a new key, a replaced one, an app that isn't up, an unreadable Keychain, a failed save, the same key again, a change while the box was open, a redraw while typing, and where the focus goes on open and close;
- it also shows that a name, asker, service and reason made to look like Yoke's words appear only inside "The agent says", and never in the row or the notification;
- a key of several lines is kept whole when pasted and when dropped in;
- **Open the Ship tab** lands on the right app's section;
- `dev/workerKeys.check.mjs` still passes, and screenshots of each state are in the pull request;
- the words about what a deploy publishes show after Save and beside "Deploy again" under Keys.

A person, not an agent, then checks once in the built app, with a made-up key, that VoiceOver, a screenshot and a screen video don't give the value away. Chunk 3 can land before that; chunk 5, which tells agents they can ask, waits for it.

About 210 lines, 200 of tests and checks.

### Chunk 4: Requests in, answers out

Sections 2 (the file) and 4. Needs chunks 1 to 3. New `src-tauri/src/chat/key_ask.rs`, called from the outbox loop in `chat.rs` beside `secret_link`.

```rust
pub(super) const MARKER: &str = "<!-- yoke:key -->";
pub(super) fn take(bridge, project, post, now) -> Result<Option<String>>; // the refusal's words, if refused
pub(super) fn tell(bridge, project, deliver: &dyn Fn() -> bool, now);     // answers not told yet
```

**Done when tests show:**
- the words of each refusal, and that a file with a `value` field is refused without being quoted;
- a `why` that holds part of a saved key gets the same answer as one that doesn't;
- the exact ticket for each of the four answers, and no ticket for a silent end;
- no answer goes twice after a restart or an `Unconfirmed`, and one does go again after `NotDelivered`;
- requests and answers wait for Resume;
- an ask that is saved and then sent before its answer goes out tells only the second;
- a session hears through its inbox.

About 150 lines, 190 of tests.

### Chunk 5: The planted key, then on

Section 10. Needs all the others. Then the line in `preamble.rs` that tells agents how to ask, only for a project on this Mac whose config names a Worker. It ends: "Never ask anyone to paste a key into the chat." Also `docs/agent-requests.md`, `docs/deploy.md` and `AGENTS.md` (what leaves the Mac, and one more case where Yoke tickets an agent itself).

**Done when:**
- both searches pass;
- each fails when a leak is put in on purpose (the value in an error, in a ticket and in a log line), with that output in the pull request;
- in one test an agent asks, the box's save is called with a made-up key, a deploy sends it, and the agent gets both answers.

About 20 lines, 140 of tests.

**In all: about 800 lines of code and 1,000 of tests.**
