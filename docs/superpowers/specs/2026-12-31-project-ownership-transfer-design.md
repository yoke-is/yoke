# Making someone else the Owner of a project

Status: first version. It passed its second review on 31 December, and that review's small points are settled in the text. File and line references are to main at `72b05ded7`.

- **Decided** by Dragon on 31 December: build the smallest safe version, yes to both product choices (section 2), and no Undo for a finished transfer (section 8).
- **Done:** the role rename (https://github.com/yoke-is/yoke/pull/2570) merged on 24 December. The words Owner and Admin are on main.
- **Waits for:** `yoke-wex8t.39` (https://github.com/yoke-is/yoke/pull/3978, open). Until it lands, people invited to a project made in the browser can't join it, so there is nobody to hand one to.

Every project has one Owner. Today that is whoever made it, for good: they can't leave, and if they delete their account the project is erased for everyone. This design lets the Owner hand the project to another member, who has to accept.

**The rule:** the Owner offers, one member accepts, and the server changes the Owner in one step. Before that step nothing has changed. After it the old Owner is an Admin, and only the new Owner can give the project back.

**This version covers only projects made in the browser** that have no links and no open domain. Everything else is refused in plain words. Section 9 lists what waits.

## 1. Words, and what exists

| Word | What it means here | How the server keeps it |
|---|---|---|
| **Owner** | The one person the project belongs to | `meta("owner")` in the project's room (`relay/src/room.ts`) |
| **Admin** | A member with the highest role | The stored member role `owner`. The name is older than the rename and stays, because every app in use sends and reads it |
| **Room** | The project's one object on the server, which runs one piece of code at a time | A Durable Object |
| **The log** | The project's tasks, chat, memories and channels | `ProjectLog` (`relay/src/projectLog.ts`) |
| **A person's list** | Which projects someone owns and which they joined | Their own `Directory` object (`relay/src/mail.ts`). It is separate from the room, so the two can't change in one step |

**An Admin is never taken for the Owner.** Whether someone is the Owner is decided only by comparing their account id with `meta("owner")`, never from a role. The server also answers `role: "owner"` for the Owner, so by role the two look alike. Apps compare `host` in `GET /members` with the signed-in id.

## 2. What changes hands, and what doesn't

| Thing | After the transfer |
|---|---|
| Tasks, comments, memories, channels, chat, history | Stay in the log, unchanged. The new Owner reads all of it, private channels included |
| Who wrote what | Unchanged |
| Inviting, letting in and removing people | The new Owner's |
| Deleting the project, opening it to a domain | The new Owner's on the server. The browser has no control for either today, so no screen offers one |
| Members, their roles, and invites waiting for an email address | Unchanged, apart from the two people. The new Owner sees each invite before accepting |
| The old Owner | An Admin, already let in, and a member of every private channel. They can leave, and the new Owner can remove them |
| Files and agents | Stay where they are (decided). The server has never had the files. Members can go on asking the old Owner's agents while that person is in the project and isn't a Viewer |

**If the new Owner later deletes their account, the project is erased for everyone** (decided). It is today's rule for every Owner. Both people are told so before they agree (section 4).

### What can't be transferred yet

Checked when offering, and again inside the acceptance. The words are for either person.

| Code | When | Words |
|---|---|---|
| `not_browser_made` | The project is still on a Mac, a Mac has hosted it, or its tasks were brought in from one | "For now, only a project made in the browser can get a new Owner." |
| `has_links` | It has a working invite link, shared item link, video link or live stream | "This project has links that open it or something in it. A project with links can't get a new Owner yet." |
| `open_domain` | It is open to an email domain | "This project is open to everyone at example.com. A project open to a domain can't get a new Owner yet." |

The words don't say "end them first", because the browser has no control for links or domains. No released app can put either on a project made in the browser, so today these refusals cost nobody anything.

**How the server tells a project made in the browser.** All of these hold:

- its tasks are on the server (`tasks_on_server`) and it has `guest_scope=project`
- neither `host_app` nor `registry` is set. Only a Mac's app sets those. `host_seen` won't do, because the Owner's browser sets it too
- every task id is one this log made: `t-` and ten hex digits. `openBrowserMade()` in #3978 asks the same, and the two share one function
- `room_keys`, `epochs` and `device_chain` are empty. Only Macs write those

**A working link** is a reusable invite that hasn't run out, a single-use one that is unused and hasn't run out, or any row for a live shared item, video or stream.

## 3. The offer

The Owner picks a member and offers. One offer can be open at a time, and it lasts 7 days, as an unused invite does.

**Who can offer:** the Owner alone, signed in as themselves. Anyone else gets `host_only`, an Admin included.

**Who can receive:** a member who is let in as an Admin, Team lead or Collaborator. A Viewer can't, because they may not write in the project. The Owner can invite them again at another role first. Someone waiting to be let in can't either.

| What happens | The offer | Who is told |
|---|---|---|
| The Owner presses Withdraw | `withdrawn` | Both |
| The member presses No thanks | `declined` | Both |
| 7 days pass | `expired`, judged by the clock at each request, so a late alarm can't extend it | Both |
| The member leaves, is removed, becomes a Viewer or deletes their account | `ended` | The Owner |
| The project is deleted, or its Owner deletes their account | Gone with the project | |

A member who is removed and later let in again needs a new offer. No agent tool, outbox line or steer can offer or accept. Known limit: the server knows which account is signed in, not whose hand is on the mouse.

## 4. What each person sees

All of this is in People, in the project, in the browser. `Dana` is the Owner, `Sam` the member, `Garden` the project.

### Dana, before offering

Each member who can receive it has **Make Owner…**. It shows only when `can` is true (section 5), so a project that can't be transferred has no button. It opens:

> **Make Sam the Owner of Garden?**
>
> Sam has to accept. Until then nothing changes, and you can withdraw the offer.
>
> **Once Sam accepts, you can't take it back.** Only Sam could make you the Owner again.
>
> **If Sam ever deletes their account, Garden is erased for everyone, you included.**
>
> - You become an Admin. You can no longer invite people, let them in or remove them. Sam can remove you.
> - Deleting the project and opening it to an email domain will be up to Sam too, once Yoke has those in the browser.
> - Sam can read every private channel, including what was written there before.
> - Before deciding, Sam sees who you've invited by email.
> - Your files and agents stay with you. Sam gets the project's tasks, chat and memories.
>
> [Save a copy of the project]
>
> ☐ I understand I can't take this back, and that Garden is erased if Sam deletes their account
>
> [Cancel] [Offer it to Sam]

The offer button works once the box is ticked. **Save a copy** is the one Delete account already has in the browser (`save`, `src/components/lostProjects.ts`).

### While the offer waits

| Who | Sees |
|---|---|
| Dana, in People | "You offered Sam ownership. It runs out on 7 January." [Withdraw] "Sam will see this when they next open Yoke in the browser. Let them know." |
| Sam, across the top of the project, and beside it in their project list | "Dana wants to make you the Owner of Garden." [Look at it] |
| Everyone else | Nothing |

Sam gets no email.

### Sam, before accepting

> **Become the Owner of Garden?**
>
> Dana is handing you this project. You would be its only Owner.
>
> **If you ever delete your account, Garden is erased for everyone in it.**
>
> **You can't leave while you're the Owner.** Someone else would have to accept it from you first.
>
> **You get** its tasks, chat, memories and every channel, private ones too.
> **You don't get** Dana's files or agents. Those stay with Dana.
>
> **Dana stays, as an Admin.** Dana will be in every private channel, and like any Admin can rename one and change who is in it. You can remove Dana.
>
> **You would decide who gets in.** Now:
> - 4 members. Admins: Alex.
> - Waiting invites: pat@example.org, as a Viewer.
>
> It counts as one of the 50 projects you can own.
>
> [No thanks] [Become the Owner]

### Afterwards

| Who | Sees |
|---|---|
| Sam | "You're the Owner of Garden." People now has Invite, Remove and Make Owner… |
| Dana | "Sam accepted and is now the Owner of Garden. You're an Admin." The Owner's controls are gone |
| Everyone else | A line in the project: "Sam is now the Owner of this project. Dana is an Admin. The Owner can read every private channel." |

### When it doesn't go through

| Case | Words |
|---|---|
| Declined (Dana) | "Sam said no thanks. You're still the Owner." |
| Withdrawn (Dana) | "You withdrew the offer. You're still the Owner." |
| Withdrawn (Sam) | "Dana withdrew the offer. Nothing changed." |
| Expired (Dana) | "Sam didn't answer in 7 days, so the offer ran out. You're still the Owner." |
| Expired (Sam) | "This offer ran out. Dana is still the Owner." |
| Ended (Dana) | "Sam can't take the project any more, so the offer ended. You're still the Owner." |
| Withdraw pressed too late (Dana) | "Sam had already accepted. Sam is the Owner now." |
| Answer lost, being checked | "Checking whether that went through…" |
| Answer lost, server can't be reached | "Yoke couldn't confirm whether this went through. Check your connection, then press Check again." [Check again] |

After a lost answer the page reads the offer again and shows what the server says. It never guesses, and never presses the button for the person.

### Refusals

With the three in section 2, these are all the codes.

| Code | Status | Words |
|---|---|---|
| `host_only` | 403 | "Only the project's Owner can do that." |
| `transfer_off` | 409 | "Changing a project's Owner isn't available yet." |
| `not_browser_made`, `has_links`, `open_domain` | 409 | Section 2 |
| `offer_open` | 409 | "You already have an offer waiting. Withdraw it to make another." |
| `no_member` | 404 | "They're not in this project any more." |
| `bad_recipient` | 409 | "A Viewer, or someone waiting to be let in, can't be the Owner. Invite them at another role first." |
| `no_offer` | 404 | "There's no offer here for you." |
| `offer_over` | 409 | The words above for `state` |
| `access_changed` | 409 | "Who can get into this project changed while you were reading. Look again before you accept." |
| `owner_quota` | 403 | "You already own 50 projects, the most one account can, so you can't take another." |
| `account_going` | 409 | "Your account is being deleted, so it can't take a project." |
| `org_refused` | 403 | "Yoke can't give this account a project. Ask for help at yoke.is/support." |
| `lists_unavailable`, `identity_unavailable` | 503 | "Yoke couldn't do that just now. Nothing changed. Try again." |
| `is_host` | 409 | "You're this project's Owner. You're already in it, and you can't leave it while you're the Owner." |

`access_changed` has a name of its own because `changed` already tells someone that their edit of a task clashed. `identity_unavailable` and `org_refused` also have other words in `src/web/project.ts`, so the transfer screens look up the words here first and leave those as they are.

`owner_quota` is a code of its own because the words for `room_quota` tell people to delete a project, which no app lets them do. `is_host` answers joining, leaving and removing alike. Only the Owner can meet it, always about themselves.

## 5. The server API

All routes are under `/api/projects/<project>` and need the caller's sign-in. `GET /transfer`, for the Owner:

```json
{
  "can": false,
  "why": "offer_open",
  "domain": null,
  "offer": {
    "id": "6f0c5a52-3a55-4a0e-9d0c-1f6f0b7a2c11",
    "state": "open",
    "from": {"id": "user_dana", "name": "Dana"},
    "to": {"id": "user_sam", "name": "Sam"},
    "made": 1798700000000,
    "expires": 1799304800000
  },
  "carries": null,
  "print": null
}
```

- `can` says whether an offer could be made now, and `why` is the code when it couldn't. `domain` is the first open domain when `why` is `open_domain`.
- `offer` is the newest offer, over or not, so either screen can say how it ended. `state` is `open`, `accepted`, `declined`, `withdrawn`, `expired` or `ended`.

For the person offered it, while the offer is open:

```json
{
  "can": false,
  "why": "host_only",
  "domain": null,
  "offer": {
    "id": "6f0c5a52-3a55-4a0e-9d0c-1f6f0b7a2c11",
    "state": "open",
    "from": {"id": "user_dana", "name": "Dana"},
    "to": {"id": "user_sam", "name": "Sam"},
    "made": 1798700000000,
    "expires": 1799304800000
  },
  "carries": {
    "members": 4,
    "admins": [{"id": "user_alex", "name": "Alex"}],
    "invites": [{"email": "pat@example.org", "role": "viewer"}]
  },
  "print": "sha256:5f0c0f5b1d0e"
}
```

`print` is a fingerprint of `admins` and `invites`, sorted. Accepting sends it back, so nobody accepts an open door they weren't shown. Once the offer is over, `carries` and `print` are null. Anyone else gets `{"can": false, "why": "host_only", "domain": null, "offer": null, "carries": null, "print": null}`.

| Call | Body | Answer |
|---|---|---|
| `POST /transfer` (Owner) | `{"id": "<uuid>", "to": "user_sam"}` | 201 `{"offer": {…}}`. The same id and `to` again: 200 with the offer as it now is. The same id with another `to`: 409 `id_used` |
| `DELETE /transfer/<id>` (the person who offered) | | 200 `{"offer": {…}}`, also when already withdrawn. Otherwise 409 `{"error": "offer_over", "state": "accepted"}` |
| `POST /transfer/<id>/decline` (the person offered) | `{}` | As above, for `declined` |
| `POST /transfer/<id>/accept` (the person offered) | `{"print": "sha256:5f0c0f5b1d0e"}` | 200 `{"offer": {…}}` with `state` `accepted`, also when sent again after it went through |

`{…}` is the `offer` object above, with every field. A refusal is `{"error": "<code>"}`, with `"domain"` beside `open_domain`. `GET /api/projects` adds `"offered": true` to the project's line for the person offered it, while the offer is open.

**In the log**, each step is an event:

```json
{"seq": 812, "at": 1798700000000, "by": "user_dana", "kind": "transfer", "ref": "6f0c5a52-3a55-4a0e-9d0c-1f6f0b7a2c11", "data": {"state": "open", "from": "user_dana", "to": "user_sam"}}
{"seq": 840, "at": 1798790000000, "by": "user_sam", "kind": "transfer", "ref": "6f0c5a52-3a55-4a0e-9d0c-1f6f0b7a2c11", "data": {"state": "accepted", "from": "user_dana", "to": "user_sam"}}
```

Everyone in the project gets the `accepted` event. The others go only to the two people named (`reader`, `projectLog.ts`), so a "no thanks" isn't announced. A live stream withholds any kind of event it has no rule for (`streamView.ts:447`), and it gets none for this one.

## 6. Accepting, step by step

The room and the two people's lists are separate objects, so they can't all change at once. The order is: get ready, change the room in one step, then put the lists right. The room alone says who the Owner is, so no list, however late, gives or takes any power.

### Getting ready

Nothing here changes who the Owner is. The room first counts in memory that an acceptance by this person is under way, and takes it off the count when it ends, however it ends. Sam may be accepting in two tabs, so **only the last to end gives back the pending place**, and only if Sam isn't the Owner by then.

1. Check the caller is the person offered it and the offer is open. Ask the sign-in service about both people now, not from memory.
2. Find or make the new Owner's own organization, as Create project does (`ownOrg`, `clerk.ts:374`).
3. Write a `settle` row for each of the two people. The room's alarm retries these until each person's list agrees with the room, so a crash from here on repairs itself. **The alarm leaves alone anyone whose acceptance is under way**, or it could drop the place made in step 4 too early, and an account deletion in that gap wouldn't ask this room. A crash clears the count with the rest of memory, and then the alarm may act.
4. Ask the new Owner's list to hold a place: `claimOwned(room, org, offer)`. In one step it refuses if their account is deleted or being deleted (`account_going`), or if they own 50 projects (`owner_quota`). Otherwise it adds the room marked `pending`, which counts towards the 50.

### The change

One transaction in the room, with no waiting inside it. It first checks everything again, because anything may have happened meanwhile:

- the offer is still open, unexpired and between these two people, and `meta("owner")` is still who made it
- the member is still let in and isn't a Viewer
- the project isn't being deleted and wasn't erased with an account
- none of section 2's three refusals applies
- `print` still matches

If any check fails, nothing is written, and the pending place is given back unless another acceptance by the same person is still under way. Then, all together:

1. `owner` becomes the new Owner, and `org` their own organization (section 7).
2. The new Owner's row in `members` is deleted, and any `removed` mark, join request or `unlisted` row. Their name and photo in `people` stay.
3. The old Owner gets a row in `members`: role `owner` (Admin), let in, with no invite and no domain, and a new `membership` id. Their verified addresses go in `people`, so a later removal ends invites waiting for them, as for any member.
4. Email invites waiting for an address of either person end. Invite links that no longer work are deleted, so none can be given new life.
5. In each private channel, the new Owner comes off the list of people, since the Owner reads every channel without being listed. The old Owner goes on it. They could read it until now, their agents may be at work in it, and there anyone in the channel can see them.
6. The log gets the `accepted` event, a `member` event for each of the two, and a `channel` event for each channel changed.
7. The offer becomes `accepted`.

Connected apps are told only after the transaction has gone through. One that fails tells nobody anything.

### Putting the rest right

1. Forget the cached log (`room.ts:1567`), which remembers the Owner it was made with.
2. Close every connection of both people with code 4002. Apps reconnect after it with a fresh sign-in and learn their new place. Never 4001, 4003, 4004 or 4005, which mean they are out or the project is gone.
3. Settle both lists. For the new Owner, `placeOwned(room, org)` makes the pending place permanent, adding it if it is missing, and drops the project from their joined list. For the old Owner, `releaseRoom` frees the place among their 50, and `noteProject` adds the project to their joined list, so their account can still be deleted cleanly. As `listFor` does (`room.ts:2156`), the room checks its own state again after each answer, and repeats if it changed.
4. Settle the notes of the email invites that ended.

### What if it stops half-way

| Where | What is true | What happens next |
|---|---|---|
| Before the change | Dana is the Owner. Sam's list may hold a pending place | The alarm finds Sam is a member and drops the place. Sam can press again |
| The answer to Sam is lost | Sam is the Owner | The page reads the offer again and says so. Accepting again gets the same answer |
| After the change, before the lists are right | Sam is the Owner, with every power | The alarm retries. Until then a list may show the project twice or not at all |
| Dana withdraws while Sam's accept is getting ready | The room does one at a time | If Withdraw is first, the change finds the offer over. If the change is first, Withdraw answers `offer_over` |
| Dana removes Sam, or the project is deleted, at that moment | The same | The change finds it and writes nothing |
| Sam accepts in two tabs | The place is held once per offer, until both have ended | One makes the change. Both answer `accepted`. If one fails, the other still has its place |
| The sign-in service is down | Nothing changed | `identity_unavailable`. The offer still stands |

### Requests already under way

Today some requests check the Owner, wait, and then act. After a transfer they could act with a power the person no longer has.

| Place | Today | Rule |
|---|---|---|
| **Joining** through an invite, a link or a domain (`join`, `redeem`, `room.ts:1915`, `2498`) | Checks for the Owner once, asks the sign-in service, then `letIn` (`room.ts:2551`) writes a member row. Sam joining again while accepting would become an Owner with a member row | `letIn` refuses the Owner's id with `is_host`, checked with no wait before its first write. No path to it can skip that |
| Routes for the Owner alone (after `room.ts:1335`) | One check, then some read a body or make a hash before writing (invites, links, join requests, email invites) | Check again after the last wait, just before writing. For an emailed invite, before the email goes too |
| Signing in to a connection (`room.ts:2925`) | `owner` is worked out before asking the sign-in service, and used after | Work it out again after |
| Asking the sign-in service about someone (`person`, `room.ts:764`) | Decides whether they are a guest, waits, then uses that. Sam becoming the Owner meanwhile has no member row any more, so is told they aren't a member | Work out again after the wait whether they are a guest. If that changed, ask again |
| `ownerDeleted()` (`room.ts:736`) | Reads the Owner, waits for that person's list, then answers. If Dana deletes their account as Sam accepts, a request can be told `project_erased` though the project lives | Read the Owner again after the wait. If it changed, ask again about the new one |
| Adding the project to its Owner's list on a first call (`room.ts:1692`) | Reads the Owner, then waits | If the Owner changed meanwhile, settle the list of the person it was sent to. Built in chunk 5, which has `settle` |
| An open connection | Its role is kept with it | Both people's connections are closed (above) |
| Sharing an item, starting or changing a stream | Checks the Owner again just before writing (`room.ts:1250`) | Kept, with a test for each |
| Video links, and the members' copy of a shared item | Checked once, in `shareActor` (`room.ts:858`) | Check the Owner again before each write |

## 7. Rules that assumed the Owner never changes

**The new Owner must not be locked out.** The server checks the Owner against `meta("org")`, the organization of whoever made the project (`person`, `room.ts:764`). Sam usually isn't in Dana's. So the change sets `org` to Sam's own organization, the one Create project would use, and Sam is then judged exactly as if they had made the project.

- This is safe here because every project that can be transferred has `guest_scope=project`, where `org` is only ever about the Owner. Members are judged by their own accounts.
- It replaces the earlier design's `owner_by` and `owner_org`, which older rooms would need. It also means an older server treats a transferred project correctly.
- Tests answer as the sign-in service does: someone not listed in a team isn't in it. A test that says yes to everyone would hide this fault.

**There is always exactly one Owner, and they can't be removed.** The Owner has no row in `members`. That is so today, and the change keeps it so. Removing someone, closing a domain and losing an address all work by deleting that row, so none can reach the Owner. `letIn` can't write one (section 6). As a second guard, `remove`, `admitWaiting` and `takeOut` refuse the Owner's id before writing anything. Without it, `remove` leaves a `removed` mark even for someone who isn't a member.

**Previews.** No released app can publish a preview from a project made in the browser, so this version adds nothing for them and no screen mentions them. If one existed, the server would fail closed: `canViewDeploy` (`room.ts:632`) says no to everyone once its publisher isn't the Owner.

## 8. Deleting an account, and leaving

**The new Owner must have been shown the project before it is erased.** The server refuses to delete an account until the app has named every project that goes with it (`projects_not_confirmed`, `account.ts`). A project accepted between that check and the erasing would slip through. So:

1. Deleting starts with `Directory.beginDelete()`, which gives **this try a mark of its own**, for an hour. While any try's mark is left, `claimOwned` refuses.
2. It answers with any pending places. The deletion asks each of those rooms to end the offer (`endOfferTo`), and gives back the place unless the room answers `owner`. The room does one thing at a time. Either the offer ends, and the place with it, or it was already accepted: then the room makes the place permanent before answering `owner`. A room that can't be asked stops the deletion with `projects_unavailable`, and this try's mark is taken off.
3. Only then is the list of projects compared with what the app named. If one is missing, this try's mark is taken off and the answer is `projects_not_confirmed`, with nothing deleted. Another try's mark stays: two can run at once, from two tabs, and one that is refused must not let a project in under one that goes on. So from here no project can arrive.

**The old Owner deletes their account later.** They are a member now, so the project stays, and they are taken out of it as any member is. If their account is already deleted when their list is settled, the list says so and the room takes them out at once, as `listFor` does today.

**The old Owner deletes their account while an offer is open.** They are still the Owner, so the project goes, and the offer with it. If the acceptance gets in first, the project is Sam's and survives (`closeItemShares` does nothing for someone who isn't the Owner, `room.ts:706`).

**The new Owner wants to leave.** They can't until someone else accepts it from them. Sam is told this before accepting.

**The old Owner leaves or is removed.** They lose access at once. No link of theirs lets them back in, because a project with working links can't be transferred.

**Turning it off, and older servers.** Offers sit behind the setting `OWNERSHIP_TRANSFER`, off until chunk 9. Turning it off later stops new offers and acceptances. Withdraw and No thanks still work, and transfers already made stand. An older server lets both people in correctly, but doesn't retry `settle` rows or refuse a claim during a deletion. So chunks 1 to 3 are live before chunk 9, and before rolling back past them the setting is turned off and the `settle` rows have run.

**What people are told in AGENTS.md.** Under Project server, with chunk 9:

> The Owner of a project made in the browser can offer it to another member, who has to accept within 7 days. The relay keeps each offer, whose it was, who it was to and how it ended, with the project's log; only those two can read one that wasn't accepted. When it is accepted that member becomes the Owner and reads every private channel, what was written before included; the old Owner becomes an Admin, and there is no undo. If the new Owner deletes their account the project is erased for everyone. Its files and agents stay where they are.

**A finished transfer has no Undo.** Dragon decided this on 31 December, as an exception to AGENTS.md's rule that anything done on a person's behalf can be undone. Before the other person accepts, the Owner can withdraw the offer, and both see a clear warning first. Afterwards the new Owner can offer the project back. An Undo would let the old Owner take back a project someone already relies on owning, and would add a state in which it isn't settled who the Owner is. Chunk 9 adds the exception to that rule's text and cites this decision.

## 9. Later

None of this is in the ten chunks. Each needs its own design text and review first.

- **Projects that moved from a Mac, and Yoke for Mac's own screens.** Still to settle: what the old Owner's Mac stops doing, older apps, and imported history, where the log tells people from agents by comparing with the Owner.
- **The room's keys** (`room_keys`, `epochs`, `device_chain`). Members' Macs accept a new key only when the old Owner's device signs it, and the server would accept one only from the new Owner. The design must say whether these rows are deleted, frozen or handed over, and test it.
- **A new Owner whose Mac has already joined the project.** Their Mac would keep its old role and wait for itself as host.
- **Links, live streams, open domains and previews.** A stream hides the names of agents, which the log collects from the current Owner's own writes (`named`, `projectLog.ts:534`): one started after a transfer must also hide those of earlier Owners' agents. Ending links at acceptance, and showing domains and closing them in the browser.
- **Make someone else the Owner** beside each project in Delete account.
- **Moving a project** back to a Mac (`yoke-mfus9.113`) or to another server (`yoke-mfus9.114`). Neither is built. The right to move goes with ownership, since both ask for `meta("owner")`. Whichever is built first depends on `yoke-tpque`, refuses to start while an offer is open, and makes offers and acceptances refuse during a move. People's ids mean nothing on another server, so that move must also say how the Owner is named there.

## Chunks

### Rules for every chunk

- **The Owner is `meta("owner")`.** Every chunk that touches a check of the Owner has a test in which an Admin (stored role `owner`) is refused.
- **Stored and sent values don't change.** `owner` stays the stored role for Admin, and `host` the field that names the Owner.
- **Nothing is offered until chunk 9.** Each chunk lands alone and leaves projects as they are today. `OWNERSHIP_TRANSFER` is off everywhere but tests and a local server.
- **Check again after every wait.** Each request that waits has a test that holds the wait open while the Owner changes, and while the offer ends.
- **One set of words.** Screens use section 4's exactly. No text names a control the browser doesn't have.
- Each chunk is one pull request, with the checks in AGENTS.md's Definition of done. Lines are net, tests included.
- **Order:** 1 and 2 need 0. 3 needs none. 4 needs 1, 2 and 3. 5 needs 4. 6 needs 1. 7 needs 4 and 6. 8 needs 5 and 7. 9 needs all.

| Chunk | Net lines |
|---|---|
| 0. People from other teams can join a project made in the browser | 170 |
| 1. The Owner can't be removed or given a member row, and no request outlives a check | 320 |
| 2. Which projects qualify, and an Owner who didn't make the project | 140 |
| 3. People's lists and account deletion | 340 |
| 4. Offers | 400 |
| 5. Accepting | 500 |
| 6. The few texts that would be wrong | 60 |
| 7. Browser: offering | 300 |
| 8. Browser: answering | 330 |
| 9. Turning it on | 60 |
| **Total** | **about 2,620** |

**Chunk 0. People from other teams can join a project made in the browser.** The open pull request has 168 lines.
- Implements: `yoke-wex8t.39`, in #3978. It is not built here.
- Consumes: nothing.
- Produces: `guest_scope=project` on every project made in the browser, old ones included, and `openBrowserMade()`.
- Done when: #3978 is merged, and its test has someone from another team join a project made by the web app's own `create`.

**Chunk 1. The Owner can't be removed or given a member row, and no request outlives a check.** 320 lines.
- Implements: section 6, "Requests already under way", apart from adding the project to its Owner's list; section 7, "There is always exactly one Owner".
- Consumes: chunk 0.
- Produces: `letIn`, `remove`, `admitWaiting` and `takeOut` refuse the Owner's id. All but `takeOut` answer 409 `{"error": "is_host"}`. `stillOwner(user): boolean`, asked after the last wait on each Owner route and on signing in to a connection.
- Done when:
  - A member's `join` is held while the sign-in service answers, `meta("owner")` becomes that member and their row goes, and the join then answers `is_host` and writes no row. The same for `redeem`, and for joining through a domain.
  - Removing or admitting the Owner is refused on both APIs and leaves no `removed` mark.
  - For each of making a link, changing its length, answering a join request, emailing an invite, each write of a video link and the members' copy of a shared item, a test changes the Owner while the wait is held, and the request then writes nothing. Signing in to a connection the same way signs in as what the person now is.
  - An ordinary request by a member, and the alarm's check of them, each held while the sign-in service answers as they become the Owner, don't call them `not_member` or close their connection as someone who is out.
  - `ownerDeleted()` held while the Owner changes from a deleted account to a live one doesn't answer `project_erased`.

**Chunk 2. Which projects qualify, and an Owner who didn't make the project.** 140 lines.
- Implements: section 2, "What can't be transferred yet"; section 7, "The new Owner must not be locked out".
- Consumes: `openBrowserMade()`'s rule from chunk 0, moved into a function both use.
- Produces: `cantTransfer(): {"error": "not_browser_made"} | {"error": "has_links"} | {"error": "open_domain", "domain": "example.com"} | null`, which never waits. A test helper, `handOver(room, to, org)`, that writes the state section 6 leaves, until chunk 5 replaces it.
- Done when:
  - Each condition in section 2 has a test that breaks it alone and gets its code: `host_app`, `registry`, one imported task id, one row in each key table, each kind of link, and a domain. A link that ran out, or a used single-use one, refuses nothing.
  - After `handOver` to someone outside the first Owner's team, that person can read, write, invite and connect, also once the kept answer about them has run out and the sign-in service is asked again. The old Owner, as a member, can read and write but not invite.

**Chunk 3. People's lists and account deletion.** 340 lines.
- Implements: section 6's `claimOwned` and `placeOwned`; section 8, the first two cases.
- Consumes: nothing from the other chunks.
- Produces: `Directory.claimOwned(room, org, offer): "claimed" | "full" | "going"`; `placeOwned(room, org): boolean`, false when the account is deleted; `dropClaim(room, offer)`; `beginDelete(): {attempt: string, pending: {room: string, offer: string}[]}`; `cancelDelete(attempt)`; a nullable `offer` column on the list's `rooms`, set while a place is pending, and a table `deletions (id TEXT PRIMARY KEY, until INTEGER NOT NULL)`, one row for each try. `Room.endOfferTo(user): "ended" | "owner" | "none"`, which never answers `ended` until chunk 4. `rooms()` leaves out pending places.
- Done when:
  - With 49 projects and a pending one, both another claim and Create project are refused.
  - Claiming twice for one offer counts once. `placeOwned` run twice ends the same. Dropping a claim frees its place, and never drops a permanent one.
  - While an account is being deleted a claim answers `going`. After `projects_not_confirmed`, or an hour after a deletion that failed, a claim works again.
  - Two deletions at once: the first is held after its comparison, the second is refused, and a project accepted then isn't erased by the first.
  - A pending place whose room already belongs to the person is made permanent and has to be named. One whose room doesn't is given back. A room that can't be asked stops the deletion.
  - A list stored before the `offer` column loads and works.
  - Deleting an account with no pending place behaves as today.

**Chunk 4. Offers.** 400 lines.
- Implements: sections 3 and 5, apart from accept.
- Consumes: `stillOwner` (1), `cantTransfer` (2), `endOfferTo`'s place in deletion (3).
- Produces: `GET` and `POST /transfer`, `DELETE /transfer/<id>`, `POST /transfer/<id>/decline`; `offered` in `GET /api/projects`; the `transfer` event and who may read it; `endOfferTo` for real; the setting `OWNERSHIP_TRANSFER`; table `transfers (id TEXT PRIMARY KEY, sender TEXT NOT NULL, receiver TEXT NOT NULL, made INTEGER NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL)`, newest 20 kept.
- Done when:
  - Each of `host_only`, `transfer_off`, `not_browser_made`, `has_links`, `open_domain`, `offer_open`, `no_member`, `bad_recipient`, `no_offer`, `offer_over` and `id_used` has a test. An Admin's offer is `host_only`.
  - Each row of section 3's table ends the offer: withdrawing, declining, leaving, being removed, a lowered role, and deleting the account. A deletion that asks the room through `endOfferTo` ends it too. An offer past its time is over though the alarm hasn't run.
  - A third member never receives an event about an offer that wasn't accepted, live or on catching up. A stream shows nothing of one.
  - With the setting off, offering is `transfer_off` and an open offer can still be withdrawn or declined.

**Chunk 5. Accepting.** 500 lines.
- Implements: section 6; section 8's cases that need an acceptance.
- Consumes: everything from 1 to 4.
- Produces: `POST /transfer/<id>/accept`; table `settle (id TEXT PRIMARY KEY, due INTEGER NOT NULL)`; `ProjectLog.handOver(from, to, offer)`, which runs inside the room's transaction and tells clients only after it.
- Done when:
  - One test asserts every numbered line of "The change", using real rows made through the API. Chunk 2's `handOver` test helper is gone, and its tests run on a real acceptance.
  - A failure injected after each write leaves all of it undone and no event sent.
  - Each row of "What if it stops half-way" has a test. Those about a crash restart the room there.
  - Section 2's three refusals each stop an acceptance whose offer was made before the cause existed. `print` refuses when an Admin or an invite was added after it was read. `owner_quota`, `account_going`, `org_refused` and `identity_unavailable` each leave the offer open and no place held.
  - Deleting an account while an acceptance is held before the claim, after it, and after the change either ends the offer, or is refused with `projects_not_confirmed` and deletes nothing. The alarm runs during each hold and doesn't drop the place.
  - Adding the project to its Owner's list, held while the Owner changes, leaves it in the new Owner's list alone.
  - One of two acceptances in two tabs fails while the other is held after its claim: the place stays, and the other goes through.
  - The old Owner deletes their account after the change but before the lists are right: the project lives, and they are out of it.
  - Afterwards each list shows the project once, in the right place, the old Owner has room for one more, and both people's open connections were closed with 4002. The new Owner can hand the project back.

**Chunk 6. The few texts that would be wrong.** 60 lines.
- Implements: section 4's words for `host_only` and `is_host`, and the texts that say "made" where they mean Owner.
- Consumes: `is_host` from chunk 1.
- Produces: these texts, and no others:

| Where | Now | Becomes |
|---|---|---|
| `src/web/project.ts:41`, `project_erased` | "…when the person who made it deleted their account." | "This project was erased from the server when its Owner deleted their account." |
| `src/web/project.ts:42`, `host_only` | "Only the person who made this project can do that." | "Only the project's Owner can do that." |
| `src/web/project.ts:46`, `is_host` | "You made this project, so you are already in it." | Section 4's words |
| `src/components/lostProjects.ts:65` | "You made this project on Yoke's server.", "You made these projects…" | "You own this project on Yoke's server.", "You own these projects…" |
| `relay/README.md:253` | The host "is the person who created it, and no one else" | The host is the project's Owner: whoever created it, or whoever last accepted it |
| `relay/README.md:740`, `744`, `745` (`GET /members`, admit and remove, `/leave`) | "the creator" | "the Owner", with `is_host` named for all three writes |

- Done when: a test asserts each of the first four texts as written here, and the README's three rows and its line on the host read as above.

**Chunk 7. Browser: offering.** 300 lines.
- Implements: section 4, Dana's side.
- Consumes: `GET`, `POST` and `DELETE /transfer` (4), the texts of chunk 6, and `save` from `src/components/lostProjects.ts`, made usable for one project.
- Produces: commands `server_transfer` (read), `server_transfer_offer` and `server_transfer_withdraw`, beside `server_remove` in `src/web/tauri.ts`; `src/components/projectTransfer.ts`, used by `src/components/serverPeople.ts`; the words for every code in sections 2 and 4, in `src/web/project.ts`.
- Done when:
  - A browser check walks from Make Owner… to the waiting line and Withdraw, at a wide and a narrow window. It asserts the sentence about Sam deleting their account, and that the offer can't be sent until the box is ticked.
  - Make Owner… is absent on an Admin's page, on a Viewer's row, on a waiting person's row, and whenever `can` is false.
  - Tests hold the offer open against Withdraw, closing the dialog, that member leaving, and a second press. A lost answer shows "Checking…", then what the server says.
  - Each of the dialog's bullets is asserted as text.

**Chunk 8. Browser: answering, and what everyone sees after.** 330 lines.
- Implements: section 4, Sam's side and Afterwards.
- Consumes: `POST …/accept` (5), `POST …/decline` and `offered` (4), chunk 7's component.
- Produces: commands `server_transfer_accept` and `server_transfer_decline`; the web app takes `transfer` events, and reads `host` from `GET /members` again on `accepted`. Today it reads `host` only when the project opens (`src/web/project.ts`, `read`).
- Done when:
  - A check with two signed-in people runs an offer to its acceptance, and each page changes without a reload: the Owner's controls appear on one and go from the other. A third person sees the one line.
  - Sam's screen is asserted to say, before the button: the project is erased if Sam deletes their account, Sam can't leave while they are the Owner, and Dana stays in every private channel and can rename it and change who is in it.
  - Accepting after an invite was added shows `access_changed` and the new list. Every row of "When it doesn't go through" is drawn once from a real answer.

**Chunk 9. Turning it on.** 60 lines.
- Implements: section 8, "Turning it off, and older servers" and "What people are told in AGENTS.md".
- Consumes: all of the above, live on the server.
- Produces: `OWNERSHIP_TRANSFER` on in `relay/wrangler.toml`; AGENTS.md's two texts; the new routes and setting in `relay/README.md`.
- Done when, with the results on the task:
  - On the test server, two real accounts in different organizations have transferred a project made in the browser and transferred it back. The old Owner has then been removed and refused.
  - A third account that accepted a project has been deleted. The deletion named that project first, and the project was then gone for the others.
  - A person has approved the deploy.
