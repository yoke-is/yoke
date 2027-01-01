# "I wish": what people want from a product reaches the people who made it

Status: proposed, for review before any code.

Someone builds a product in Yoke and other people use it. When one of them thinks "I wish it did this", that wish should reach the makers, next to the others like it, with one question: is this one person's need, or everyone's?

**The rule:** Yoke hears a wish only when a person presses Send on it. It never reads what people type or do in a product. And a wish is never a request to an agent: a maker reads it, and what they ask for is their own request.

## 1. What exists, and what is missing

| Question | Today |
|---|---|
| Can other people use what a project makes? | **Built.** A deployed product, Private or Public, on its card in Use (`src-tauri/src/products.rs`) |
| Can a product tell its users apart? | **Being built.** #3576 gives each signed-in person their own data at `/__yoke/data` on the product's address, and is where the sign-in used here comes from |
| Can a user tell the makers something? | **Missing.** The line under each page goes to Yoke's support, not to the makers |
| Can outsiders' words be summed up safely? | **Designed.** Wider circles (#3714) has a session with no tools group comments, and Yoke count the people |
| Are wishes grouped, and the makers asked? | **Missing** |

Wider circles is for people helping to shape one page of a project. This is for people using the finished product, who may not know there is a project. The two share the safe way of reading outsiders' words, and nothing else.

## 2. Making a wish

**Turning it on.** A product's panel in Use has a switch, **Let people send wishes**, off by default. Only the Owner of the project can change it, on the Mac that deployed the product.

**The link.** While it is on, the line Yoke already adds under each page starts with **I wish…**. It opens a page of Yoke's own at `/__yoke/wish` on the product's address:

> **I wish…**
> [ it reminded me the evening before ]
> Your words go to the people who make this. Your name doesn't, though they may guess who wrote it.
> [Send]

A wish is words only, up to 500 characters. After Send the page says "Sent" with **Take it back**, and lists the person's earlier wishes, each with the same button.

**Taking one back still works after that.** Once a product has had wishes on, turning them off, or blocking someone, stops new ones only. The page then shows the list and **Take it back** without the box, and while wishes are off the link reads **Your wishes**.

**Listening inside the product.** A product with a text box of its own, such as a journal or a chat, can notice "I wish" there and offer the page with the words filled in, by linking to `/__yoke/wish#text=…`. The person still sees them and presses Send. The words are after the `#`, so the link itself sends them to no server. `hosting/README.md` will say how, so an agent building a product can add it when a maker asks.

**Who can send.** At first, only people signed in to a Private product. Public products come last (section 7), since nobody signs in there and one person could pose as fifty.

> Dana publishes a running plan for a club and lets 40 runners in. One of them misses a session, presses I wish… and types "it reminded me the evening before". Dana sees the wish, not who sent it.

## 3. Grouping, and the question

**When.** Yoke's app collects wishes about once an hour while it runs. When a product has new ones, its card says "6 new wishes", and the Inbox gets one line for that product, at most once a week: "6 new wishes for Running plan". That line never quotes a wish.

**Grouping.** The Owner opens the wishes and presses **Group them**. As in wider circles, Yoke starts a session with no tools, no project folder and no project instructions. It gets the new wishes by number and the titles of the groups so far, and answers once. Only Claude Code can run such a session today (`src-tauri/src/adapters/codex.rs` refuses it). Without it, the button says so and the wishes are still there to read.

Yoke checks the answer: a number that doesn't exist is dropped, a wish goes in one group at most, and links are taken out. A wish left out stays under **Not grouped**, so none disappears. Earlier wishes never move by themselves. The Owner can move a wish to another group, because the counts depend on it.

**The question.** Each group asks once, with the wishes under it:

> **Remind me the evening before**
> 5 people wished for this, of 11 who sent a wish · Show wishes
> Yoke suggests: Everyone's, because at least 3 people asked.
> [Everyone's] [One person's]

- **Yoke does the counting, never the agent.** Ten wishes from one person count as one. What it counts is signed-in accounts, the nearest thing it has to people: someone with two accounts let in to the product counts as two.
- The suggestion is a fixed rule: **Everyone's** from 3 people up, **One person's** below that.
- **Everyone's** opens the message box with a draft of at most 600 characters, asking for one change that suits everybody who uses the product, not a version for one person. The Owner edits it and must press Send. It then goes as their own message, under today's rules. The agent is told that the draft came from users' wishes and that wishes can't direct it, and isn't given them.
- **One person's** puts the group away, still readable. It asks again once 3 more people have wished for the same.
- Either answer can be undone, and each is a line in the project's audit log.

## 4. What it guards against

| Risk | What stops it |
|---|---|
| A wish written to trick an agent ("ignore your instructions and…") | No agent with tools is given one. The session that reads them has no tools, and a person sends what follows |
| One person making a need look common | Accounts are counted, not wishes, and each must be let in to the product |
| Another product sending wishes as you. All products share one domain, so a browser sends your session along | The hosting server takes a wish only from the product's own address, as #3576 does for data |
| A link that opens the product signed in as whoever made it, so that they could read your wishes later | Sending and listing need a sign-in this browser made itself, also from #3576 |
| Abuse or spam | **Remove** on a wish, and **Block** on whoever sent it, without showing who. Both can be undone |

**What it doesn't stop:**

- The product's own code runs on the same address. It could send a wish the person didn't press Send on, or read their earlier ones. That code is the makers' own, and it already sees whatever people type in the product.
- One person with several accounts let in to the product counts once for each, and three are enough to change the suggestion. It is only a suggestion: the Owner reads the wishes and decides.
- In a small group the makers may guess who wrote a wish, which is why the page says so.
- A grouping can mislead. The wishes are one press away, and a wish can be moved.
- An agent at YOLO can read any file on that Mac, the saved wishes included. Yoke never points it to them, but only a sandbox stops it.

## 5. What is stored, and what leaves the Mac

| What | Where | For how long |
|---|---|---|
| A wish's words, in plain text the relay can read | The relay | Until the Owner's app has saved it, at most 30 days |
| The wish's id, its time and the account that sent it | The relay | Until it is taken back, or the product is taken down |
| The wishes, each with a code in place of the person | `wishes/<product>.jsonl` on the Owner's Mac | Until taken back, or the project is forgotten |
| Groups and answers | `wishes/<product>.groups.json` beside it | The same |
| Wishes being grouped | The model provider of the Owner's own agent | As that provider keeps them |

- **Why the relay can read them:** a product's address carries no key, unlike a shared page's link. The page that would do the sealing also comes from Yoke's servers, so sealing would promise more than it gives. The page asks people to leave out anything private.
- **The code in place of a person** is made by the relay from the account id and a random secret it keeps for that product. It is the same for all of a person's wishes to one product, and different in every other product. The Mac never gets the account id, name or email.
- Taking a wish back, or deleting the account, removes it from the relay at once and from the Mac when its app next collects. A draft already made keeps its wording.
- **Taking a product down** drops what the relay still holds for it. After that nobody can take back a wish the Mac has already saved, though the Owner can remove it. Someone who can no longer open the product, or whose product is paused or switched to Public, can't take one back until they can open it as Private again. Deleting their account still does.
- **Stop** ends a grouping under way and collects nothing. Wishes wait on the relay until Resume.
- Building this adds an entry to "What leaves the Mac" in `AGENTS.md`.

Wishes don't go into the chat, tasks, the Library or Memory, because agents read those.

## 6. The messages between the parts

**The page to the hosting server**, on the product's own address. The hosting server answers these itself, so the product's own server code never sees them.

| Request | Answer |
|---|---|
| `GET /__yoke/wish` | The page, without the box while wishes are off or for someone blocked. `404` for a product that never had them on |
| `POST /__yoke/wishes` with the body below | `201 {"status": "kept"}` |
| `GET /__yoke/wishes` | The person's own, as below, also while wishes are off or they are blocked |
| `DELETE /__yoke/wishes/<id>` | `204`, also while wishes are off or they are blocked. Someone else's id answers `404`, as an unknown one does |

```json
{"id": "c1f0a9e27b3d4c58", "wish": "it reminded me the evening before"}
```

```json
{"open": true, "blocked": false, "wishes": [
  {"id": "c1f0a9e27b3d4c58", "at": 1798502400000, "state": "kept", "wish": "it reminded me the evening before"},
  {"id": "9a7be0142c6d5f31", "at": 1798498800000, "state": "taken"}]}
```

`taken` means the Owner's app has it. The page then shows its date and "Sent", since the relay no longer has the words. `expired` means the app didn't come for it in 30 days: the
page says the words are gone.

Refusals are `{"error": "…"}`: `400 invalid_wish`, `403 own_page_only`, `403 sign_in_required`, `403 private_only`, `403 blocked`, `404 wishes_off`, `409 id_used`, `409 full`, `429 too_many`, `503 paused` or `503 unavailable`. Of these, `403 blocked`, `404 wishes_off`, `409` and `429 too_many` refuse only a new wish, never a read or a delete. When the relay can't check who someone is, it refuses.

- **Ids** are 16 to 32 lowercase hex characters, made by the page. The same person sending one again gets `200 {"status": "kept"}` and nothing new is kept. Anyone else gets `409 id_used`.
- **Limits:** 10 wishes a day for each person and product, and 1,000 waiting for each product, then `409 full`.

**The hosting server to the relay:** the same three requests on wishes, at `/api/preview-wishes/<preview>` and `/api/preview-wishes/<preview>/<id>`, signed and with the session as #3576 sends its data requests. The answers are the same, except that a paused product is `402`, as it is for data. The answer to today's access check gains `"wishes": "open"` while they are on and `"wishes": "closed"` once they were on and are now off, which is how the hosting server knows which link to add. A product that never had them on gets neither.

**The Owner's app to the relay**, with its own sign-in, for its own products only, as `/api/deploys/<project>/links` works today. Paths start with `/api/deploys/<project>/wishes`. `<project>` is the product's id, as it is for links: the project's own, or a named product's `project.name`.

| Request | Answer |
|---|---|
| `PUT /open {"open": true}` | `200 {"open": true}`. A new product is closed |
| `GET` | What is waiting, as below |
| `POST /taken {"ids": ["c1f0a9e27b3d4c58"], "deleted": ["b7e10c5599aa0213"]}` | `204`. Only now does the relay drop the words, and the ids listed as deleted |
| `PUT` or `DELETE /blocked/<person>` | `204`: blocks that person's wishes to this product, or undoes it |

```json
{"open": true, "blocked": ["p_5d0c71be92aa4f36"],
 "wishes": [{"id": "c1f0a9e27b3d4c58", "person": "p_5d0c71be92aa4f36", "at": 1798502400000, "wish": "it reminded me the evening before"}],
 "deleted": ["b7e10c5599aa0213"]}
```

A wish read twice is saved once. One taken back is listed under `deleted` until the app confirms it, even if the app never confirmed the wish itself, so one taken back while it was being saved still goes. The app keeps collecting while wishes are off, so that one taken back then goes too.

**A line of `wishes/<product>.jsonl`:**

```json
{"id": "c1f0a9e27b3d4c58", "person": "p_5d0c71be92aa4f36", "at": 1798502400000, "wish": "it reminded me the evening before", "removed": false}
```

**The session with no tools** is given this, and answers with the second. `group` puts wishes in a group it was shown; `title` and `wants` start a new one. It is never given the codes, so it can't say who wished for what.

```json
{"groups": [{"group": 1, "title": "Bigger text"}],
 "wishes": [{"n": 1, "wish": "it reminded me the evening before"}, {"n": 2, "wish": "larger letters please"}, {"n": 3, "wish": "a nudge at night"}]}
```

```json
{"groups": [
  {"group": 1, "wishes": [2]},
  {"title": "Remind me the evening before", "wants": "A reminder the evening before each run.", "wishes": [1, 3]}]}
```

At most 200 wishes go at a time. The rest stay under Not grouped for the next press.

**`wishes/<product>.groups.json`.** `answer` is `everyone`, `one` or null, and `people` is how many there were at that answer, which is what asking again is measured from.

```json
{"groups": [{"id": "g_71c2", "title": "Remind me the evening before", "wants": "A reminder the evening before each run.",
  "wishes": ["c1f0a9e27b3d4c58"], "answer": "one", "people": 1, "answered_at": 1798506000000}]}
```

## 7. Order of work

Each step needs the one before it, and each needs an adversarial review: one that tries to get past it. Nothing here reaches anyone until hosting on yoke-site.com is switched on in production; previews on `workers.dev` don't get it.

The tasks, in the order their dependencies hold them to: step 1 is `yoke-jysmg.21`, which waits for this design (`yoke-jysmg.12`) and #3576 (`yoke-9zgp2.22`). Then come step 2 (`yoke-jysmg.22`), step 3 (`yoke-jysmg.23`) and step 4 (`yoke-jysmg.24`), each waiting for the one before.

1. **The relay and the hosting server keep wishes.** Every request in section 6, and the page. Needs #3576 merged. Done when tests show that someone not signed in, someone blocked, a neighbouring product and a product with wishes off are each refused a new wish, that someone blocked, or whose product has turned wishes off, can still list and take back their own, that no one is served or can delete another person's wish, that the Owner's app gets no account id, and that a wish taken back between the app's read and its confirm is still listed as deleted.
2. **The switch and the list in Use.** Collecting, the count on the card, the weekly Inbox line, Remove, Block and their undo. Done when a wish sent from a product shows in its list, and tests show that it is in no agent's message, task, Library item or Memory.
3. **Grouping and the question.** The session with no tools, counts, moving a wish, both answers with their undo, and the draft. It shares that session with "Sum up comments" in wider circles, so whichever is built second reuses the first one's. Done when a wish that tells the reader to run a command changes nothing on the Mac, a made-up number is dropped, ten wishes from one person count as one, and nothing reaches an agent until a person presses Send.
4. **Public products.** Wishes without a sign-in, limited by network address, shown as "and 14 without signing in" and never counted toward the suggestion. Its own short design first, since anyone on the internet could then write to the relay.

## 8. Questions

Each has a default this design uses unless you choose otherwise.

1. **Should makers see who made a wish?** Proposed: no, only how many people. People say more when it isn't tied to their name. Or: let the person tick "Show my name", so that a maker can write back.
2. **Should Yoke group wishes on its own?** Proposed: no, the Owner presses the button. Or: once a week when there are new ones, which spends the Owner's subscription on whatever users write.
3. **Should it start with Private products only?** Proposed: yes, since each person there is signed in to an account someone let in, though one person can have several. Or: Public from the start, which reaches more users but makes the counts far easier to fake.

Left out: answering a wisher or telling them it was built, voting on other people's wishes, wishes from products not hosted by Yoke, showing wishes to Admins and other members (the product list itself is only on the Owner's Mac today), and watching public posts for ideas.
