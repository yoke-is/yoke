# Making someone else the Owner of a project

Status: proposed, for review before any code. File and line references are to `dc288f3f9`.

Every project has one Owner. Today that is whoever made it, for good: they can't leave it, and if they delete their account the project is erased for everyone. This design lets the Owner hand the project to another member, who has to accept.

**The rule:** the Owner offers, one member accepts, and the server changes the Owner in one step. Before that step nothing has changed. After it the old Owner is an Admin, and only the new Owner can give the project back.

## 1. Words, and what exists

| Word | What it means here | How the server keeps it |
|---|---|---|
| **Owner** | The one person the project belongs to | `meta("owner")` in the project's room (`relay/src/room.ts`) |
| **Admin** | A member with the highest role | The stored member role `owner`. The name is from before the roles were renamed, and it stays, because every app in use sends and reads it |
| **Room** | The project's one object on the server, which runs one piece of code at a time | A Durable Object |
| **The log** | The project's tasks, chat, memories and channels, on the server | `ProjectLog` (`relay/src/projectLog.ts`) |
| **A person's list** | Which projects someone owns and which they joined | Their own `Directory` object (`relay/src/mail.ts`). It is separate from the room, so the two can't change in one step |

**An Admin is never taken for the Owner.** Whether someone is the Owner is decided only by comparing their account id with `meta("owner")`. No code in this design decides it from a role, on the server or in an app. This matters because the server also answers `role: "owner"` for the Owner (`access`, `room.ts:1579`), so an Admin and the Owner look alike by role. Apps compare `host` in `GET /members` with the signed-in id.

**What can be transferred.** Only a project on the project server. A project still on a Mac has its only full copy there, so another person's account can't take it over; its Owner is told to move it first. No released Mac app moves a project yet. The projects this can serve first are those made in the web app, which no Mac hosts. Part A (chunks 1 to 10) covers those. Part B (chunks 11 to 14) covers projects that moved from a Mac.

## 2. What changes hands, and what doesn't

| Thing | After the transfer |
|---|---|
| Tasks, comments, memories, channels, chat, history | Stay in the log, unchanged. The new Owner reads all of it |
| Who wrote what | Unchanged. Old lines keep their writer |
| Inviting, removing people, opening to a domain, deleting the project | The new Owner's |
| Moving the project back to a Mac, or to another server | The new Owner's. The old Owner loses it |
| Members and their roles | Unchanged, apart from the two people |
| The old Owner | An Admin, already let in. They can leave, and the new Owner can remove them |
| Code and files | Stay on the Mac they are on. The server has never had them |
| Agents | Stay with the person whose Mac and logins they run on. Members can go on asking the old Owner's agents while that person is in the project and isn't a Viewer |
| Preview sites | Stay with whoever published them, who goes on paying (section 7) |
| Invites to an email address, and domains the project is open to | Carry over. The new Owner sees each one before accepting |
| Links that open the project or something in it | End (below) |

**Which links end, and why.** What the server can list for the new Owner carries over. What only the old Owner's Mac can show or take back ends at acceptance:

- Reusable secret links. The old Owner holds these, so after being removed they could let themselves back in with one.
- Unused single-use links. Someone who joins through one gets the project's key from the old Owner's Mac, by a token only that Mac has (`on_key_ask`, `src-tauri/src/room.rs`), so it could never finish.
- Shared item links, video links and live streams. The new Owner would answer for something shown outside the project that they can't see. Pages opened to named people for comments (proposed in `2026-12-28-wider-circles-design.md`) are shared item links, so they end too. Comments already collected stay on the old Owner's Mac.

People who already joined through a link stay. The new Owner can make new links.

**A message that names no agent** goes into the chat for the project's people. No agent gets it, then or later, as in any project with no Mac hosting it. The old Owner's Mac stops answering such messages (chunk 12).

**Where files and agents live** is the product owner's choice. The recommendation above is what the rest of this design assumes. Section 12 has the options.

## 3. The offer

The Owner picks a member and offers. One offer can be open at a time, and it lasts 7 days, as an invite does.

**Who can offer:** the Owner alone, signed in as themselves. Anyone else gets `host_only`, an Admin included.

**Who can receive:** a member who is let in as an Admin, Team lead or Collaborator. A Viewer can't, because they may not write in the project at all. The Owner can invite them again at another role first. Someone still waiting to be let in can't either.

**How an offer ends without being accepted:**

| What happens | The offer | Who is told |
|---|---|---|
| The Owner presses Withdraw | `withdrawn` | Both |
| The member presses No thanks | `declined` | Both |
| 7 days pass | `expired`, judged by the clock at each request, so a late alarm can't extend it | Both |
| The member leaves, is removed, becomes a Viewer or starts deleting their account | `ended` | The Owner |
| The project is deleted, or its Owner deletes their account | Gone with the project | |

A member who is removed and later let in again needs a new offer.

**No agent can offer or accept.** No agent tool, outbox line or steer does either. In the Mac app both are refused while everything is stopped. Known limit: the server knows which account is signed in, not whose hand is on the mouse.

**During a move.** An offer and an acceptance are refused unless the project is live on its server. Starting a move is refused while an offer is open, and the screen offers Withdraw. Neither one silently cancels the other.

## 4. What each person sees

All of this is in People, in the project. `Dana` is the Owner, `Sam` the member, `Garden` the project.

### The Owner, before offering

Each member who can receive it has **Make Owner…**. It opens:

> **Make Sam the Owner of Garden?**
>
> Sam has to accept. Until then nothing changes, and you can withdraw the offer.
>
> **Once Sam accepts, you can't take it back.** Only Sam could make you the Owner again.
>
> - Sam can remove you, and can delete the project for everyone.
> - If Sam deletes their account, the project is erased for everyone, you included.
> - You become an Admin. You can no longer invite or remove people, or move the project.
> - Sam can read every private channel, including what was written there before.
> - Before deciding, Sam sees who you've invited by email and which domains can join.
> - Your files and agents stay on your Mac. Sam gets the project's tasks, chat and memories, not its code.
> - Preview sites you published stay yours, and you keep paying for them.
> - These stop working: 2 invite links, 5 shared links, 1 live stream.
>
> [Save a copy of the project]
>
> ☐ I understand I can't take this back
>
> [Cancel] [Offer it to Sam]

The offer button works once the box is ticked. The list of what stops working shows only kinds that exist. **Save a copy** is the one Delete account already has (`src/components/lostProjects.ts`).

### While the offer waits

| Who | Sees |
|---|---|
| Dana, in People | "You offered Sam ownership. It runs out on 7 January." [Withdraw] |
| Sam, across the top of the project, and beside it in their project list | "Dana wants to make you the Owner of Garden." [Look at it] |
| Everyone else | Nothing |

Sam gets no email. Dana's screen says "Sam will see this when they next open Yoke in the browser. Let them know."

### Sam, before accepting

> **Become the Owner of Garden?**
>
> Dana is handing you this project. You would be its only Owner, and Dana would become an Admin.
>
> **You get** its tasks, chat, memories and every channel, private ones too.
> **You don't get** its code or Dana's agents. Those stay on Dana's Mac. To work on the code, ask Dana for the repository.
>
> **You would answer for who can get in.** Now:
> - 4 members. Admins: Alex.
> - Anyone with an address at example.com can join, as a Collaborator.
> - Waiting invites: pat@example.org, as a Viewer.
>
> Links Dana made stop working. You can make new ones.
>
> If you later delete your account, the project is erased for everyone. You can make someone else the Owner first.
>
> It counts as one of the 50 projects you can own.
>
> [No thanks] [Become the Owner]

A project that moved from a Mac adds: "Moving it back to a Mac needs the project's folder on that Mac. Chat from before it moved to the server is only on Dana's Mac."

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
| Ended (Dana) | "Sam is no longer able to take the project, so the offer ended. You're still the Owner." |
| Withdraw pressed too late (Dana) | "Sam had already accepted. Sam is the Owner now." |
| Answer lost, being checked | "Checking whether that went through…" |
| Answer lost, server can't be reached | "Yoke couldn't confirm whether this went through. Check your connection, then press Check again." [Check again] |

After a lost answer the app reads the offer again and shows what the server says. It never guesses, and it never presses the button for the person.

### Refusals

The API's error codes, and the words an app shows for each.

| Code | Status | Words |
|---|---|---|
| `host_only` | 403 | "Only the project's Owner can do that." |
| `transfer_off` | 409 | "Changing a project's Owner isn't available yet." |
| `tasks_not_here` | 409 | "Move this project to Yoke's server first. While it's on your Mac, only you can own it." |
| `moving` | 409 | "This project is being moved. Try again when that's done." |
| `transfer_open` (starting a move) | 409 | "You've offered this project to Sam. Withdraw the offer before moving it." |
| `offer_open` | 409 | "You already have an offer waiting. Withdraw it to make another." |
| `update_mac` | 409 | "Update Yoke on the Mac this project came from and open it there once. Then try again." |
| `no_member` | 404 | "They're not in this project any more." |
| `bad_recipient` | 409 | "A Viewer, or someone waiting to be let in, can't be the Owner. Invite them at another role first." |
| `no_offer` | 404 | "There's no offer here for you." |
| `offer_over` | 409 | The words above for `state` |
| `changed` | 409 | "Who can get into this project changed while you were reading. Look again before you accept." |
| `room_quota` | 403 | "You already own 50 projects, the most one account can. Delete one you no longer use, then accept." |
| `account_going` | 409 | "Your account is being deleted, so it can't take a project." |
| `org_refused` | 403 | "Yoke can't give this account a project. Ask for help at yoke.is/support." |
| `lists_unavailable`, `identity_unavailable` | 503 | "Yoke couldn't do that just now. Nothing changed. Try again." |
| `is_host` | 409 | "The Owner can't leave or be removed. Make someone else the Owner first, or delete the project." |

"The person who made this project" is no longer always the Owner. Every place that says it now says "Owner" (chunk 6). Two are in `src/web/project.ts`: `host_only`, and `is_host` when joining, which becomes "You own this project, so you're already in it."

## 5. The server API

All routes are under `/api/projects/<project>` and need the caller's sign-in.

`GET /transfer`, for the Owner:

```json
{
  "can": true,
  "why": null,
  "offer": {
    "id": "6f0c5a52-3a55-4a0e-9d0c-1f6f0b7a2c11",
    "state": "open",
    "from": {"id": "user_dana", "name": "Dana"},
    "to": {"id": "user_sam", "name": "Sam"},
    "made": 1798700000000,
    "expires": 1799304800000
  },
  "ends": {"links": 2, "single_use": 0, "items": 5, "videos": 0, "streams": 1},
  "carries": null,
  "print": null
}
```

- `can` is false when an offer couldn't be made now, and `why` is then the code from section 4.
- `offer` is the newest offer, over or not, so either screen can say how it ended. `state` is `open`, `accepted`, `declined`, `withdrawn`, `expired` or `ended`.
- `from.name` and `to.name` come from the project's records at the time of the read.

For the person offered it, `can` is false, `why` is `host_only`, and while the offer is open:

```json
{
  "carries": {
    "members": 4,
    "admins": [{"id": "user_alex", "name": "Alex"}],
    "invites": [{"email": "pat@example.org", "role": "viewer"}],
    "domains": [{"domain": "example.com", "role": "collaborator"}],
    "from_mac": false
  },
  "print": "sha256:5f0c0f5b1d0e"
}
```

`print` is a fingerprint of `admins`, `invites` and `domains`, sorted. Accepting sends it back, so nobody accepts an open door they weren't shown. Anyone else in the project gets `{"can": false, "why": "host_only", "offer": null, "ends": null, "carries": null, "print": null}`.

| Call | Body | Answer |
|---|---|---|
| `POST /transfer` (Owner) | `{"id": "<uuid>", "to": "user_sam"}` | 201 `{"offer": {…}}`. The same id and `to` again: 200 with the offer as it now is. The same id with another `to`: 409 `id_used` |
| `DELETE /transfer/<id>` (the person who offered) | | 200 `{"offer": {…}}`, also when already withdrawn. Otherwise 409 `{"error": "offer_over", "state": "accepted"}` |
| `POST /transfer/<id>/decline` (the person offered) | `{}` | As above, for `declined` |
| `POST /transfer/<id>/accept` (the person offered) | `{"print": "sha256:5f0c0f5b1d0e"}` | 200 `{"offer": {…, "state": "accepted"}}`, also when sent again after it went through |

`GET /api/projects` adds `"offered": true` to the project's line for the person offered it, while the offer is open.

**In the log.** Each step is an event, so both the offer and its end are on record:

```json
{"kind": "transfer", "ref": "6f0c5a52-3a55-4a0e-9d0c-1f6f0b7a2c11", "by": "user_dana", "data": {"state": "open", "from": "user_dana", "to": "user_sam"}}
{"kind": "transfer", "ref": "6f0c5a52-3a55-4a0e-9d0c-1f6f0b7a2c11", "by": "user_sam", "data": {"state": "accepted", "from": "user_dana", "to": "user_sam"}}
```

Everyone in the project gets the `accepted` event. The others go only to the two people named (`reader`, `projectLog.ts:287`), so a "no thanks" isn't announced. A live stream withholds any kind of event it has no rule for (`streamView.ts:447`), and it gets none for this one.

## 6. Accepting, step by step

The room and the two people's lists are separate objects, so they can't all change at once. The order is: get ready, change the room in one step, then put the lists right. The room alone says who the Owner is, so no list, however late, gives or takes any power.

### Getting ready

Nothing here changes who the Owner is.

1. Check the caller is the person offered it and the offer is open. Ask the sign-in service about them now, not from memory.
2. Find the new Owner's own organization, as Create project does (`ownOrg`, `clerk.ts:374`).
3. Write a `settle` row for each of the two people. The room's alarm retries these rows until each person's list agrees with the room, so a crash from here on repairs itself.
4. Ask the new Owner's list to hold a place: `claimOwned(room, org, offer)`. In one step it refuses if their account is deleted or being deleted (`account_going`), or if they own 50 projects (`room_quota`). Otherwise it adds the room marked `pending`. A pending place counts towards the 50.

### The change

One transaction in the room, with no waiting inside it. It first checks everything again, because anything may have happened during the steps above:

- the offer is still open, unexpired and between these two people, and `meta("owner")` is still who made it
- the member is still let in and isn't a Viewer
- the project is on its server, isn't moving, isn't being deleted, and wasn't erased with an account
- `print` still matches

If any check fails, nothing is written. Then, all together:

1. `owner` becomes the new Owner. `owner_by` becomes `account`, and `owner_org` their organization (section 7).
2. `importer` is set to the old Owner if it isn't set yet (section 7).
3. The new Owner's row in `members` is deleted, and any `removed` mark or join request. Their name and photo in `people` stay.
4. The old Owner gets a row in `members`: role `owner` (Admin), let in, with no invite and no domain, and a new `membership` id. They get a row in `former_owners`.
5. Every reusable link and unused single-use link is deleted. Every shared item link, video link and live stream ends. Email invites waiting for an address of either person end.
6. In each private channel, the new Owner comes off the list of people, since the Owner reads every channel without being listed. The old Owner goes on it. They could read it until now, their agents may be at work in it, and there anyone in the channel can see them and take them out.
7. The log gets the `accepted` event, a `member` event for each of the two, and a `channel` event for each channel changed.
8. The offer becomes `accepted`.

Other clients are told only after the transaction has gone through. A transaction that fails tells nobody anything.

### Putting the rest right

1. Forget the cached log (`room.ts:1569`), which remembers the Owner it was made with.
2. Close every connection of both people with code 4002. Apps reconnect after it with a fresh sign-in, and each learns its new place. Never 4005, which makes a Mac delete the project's keys, or 4004, which stops it reconnecting.
3. Settle both lists: `Directory.place(room, org, "owner" | "member")`. For an owner it makes the place permanent and drops the project from their joined list. For a member it does the opposite. This frees the old Owner's place among the 50, and means their account can still be deleted cleanly (section 8). As `listFor` does (`room.ts:2155`), the room checks its own state again after each answer, and repeats if it changed.
4. Delete the chunks of ended videos, and settle the notes of ended email invites.

### What if it stops half-way

| Where | What is true | What happens next |
|---|---|---|
| Before the change | Dana is the Owner. Sam's list may hold a pending place | The alarm finds Sam is a member and drops the place. Sam can press again |
| The answer to Sam is lost | Sam is the Owner | The app reads the offer again and says so. Accepting again gets the same answer |
| After the change, before the lists are right | Sam is the Owner, with every power | The alarm retries. Until then a list may show the project twice or not at all |
| Dana withdraws while Sam's accept is getting ready | The room does one at a time | If Withdraw is first, the change finds the offer over. If the change is first, Withdraw answers `offer_over` |
| Dana removes Sam, or deletes the project, at that moment | The same | The change finds it and writes nothing |
| Sam accepts in two tabs | The place is held once per offer | One makes the change. Both answer `accepted` |
| The sign-in service is down | Nothing changed | `identity_unavailable`. The offer still stands |

### Requests already under way

Today some requests check the Owner, wait, and then act. After this change an old Owner's request could act with a power they no longer have.

| Place | Today | Rule |
|---|---|---|
| Routes for the Owner alone (`room.ts:1335`) | One check, then some read a body or make a hash before writing (invites, links, join requests, email invites) | Check again after the last wait, just before writing. For an emailed invite, before the email goes too |
| Signing in to a connection (`room.ts:2925`) | `owner` is worked out before asking the sign-in service, and used after | Work it out again after |
| Adding the project to its Owner's list on a first call (`room.ts:1691`) | Reads the Owner, then waits | If the Owner changed meanwhile, settle the list of the person it was sent to again |
| An open connection | Its role is kept with it | Both people's connections are closed (above) |
| Sharing an item, starting or changing a stream | Checks the Owner again just before writing (`room.ts:927`, `1250`) | Kept, with a test for each |
| Video links, and the members' copy of a shared item | Checked once in `shareActor` (`room.ts:867`). After the waits, videos ask only whether the room is open, and the copy only whether the person is a member, which the old Owner still is | Check the Owner again before each write |

## 7. Rules that assumed the Owner never changes

**The new Owner must not be locked out.** The server checks an Owner against `meta("org")`, the organization of the person who made the project (`person`, `room.ts:764`). The new Owner usually isn't in it, so they would be refused at once.
- With `owner_by` set to `account`, the Owner is judged by their own account, as invited people are. That is only that the account exists and isn't banned. No domain is checked, since how they first came in no longer matters.
- In a project no one has transferred, the Owner is judged as today.
- `org` keeps its one other use. In the oldest rooms, where members must be in a team, members are still judged by that team. The old Owner is one of them.
- `owner_org` replaces `org` wherever it means "the Owner's organization": `deployOrganization` (`room.ts:755`) and the person's list (`room.ts:1691`).
- Tests answer as the sign-in service does: someone not listed in a team isn't in it (`relay/test/projectFixture.ts`). A test that says yes to everyone would hide this fault.

**There is always exactly one Owner, and they can't be removed.** The Owner has no row in `members`. That is so today, and the change keeps it so. Removing someone, closing a domain and losing an address all work by deleting that row, so none can reach the Owner. As a second guard, `takeOut` and `remove` refuse the Owner's id before writing anything. Without it, `remove` leaves a `removed` mark even for someone who isn't a member. `/leave`, removing and admitting all answer `is_host` for the Owner.

**Who brought the history in.** To tell people from agents in imported tasks, the log compares an author with the Owner (`projectLog.ts:550`). After a transfer that would be the wrong person. It compares with `importer` instead, and with the Owner while that isn't set. A second transfer doesn't change `importer`.

**Names under Hide sensitive data.** The Owner's name and the names of the Owner's agents are the ones shown (`streamView.ts:104`). Streams end at acceptance. In a later one, the old Owner is hidden like any other member.

**Preview sites.** Only the Owner can publish to a project's preview, and the preview asks the room who may open it, naming its publisher (`canViewDeploy`, `room.ts:630`). Once that person isn't the Owner, the room would say no to everyone else.
- The room goes on answering for a publisher in `former_owners` who is still let in. The team can open those previews as before.
- A former Owner can narrow, widen or take down their own previews. Publishing asks a new question, `mayDeploy`, which only the current Owner passes.
- If the publisher leaves or is removed, their previews open only for them, for people they gave a link, or for anyone if public.
- The new Owner publishes from their own folder, to a new address, on their own credits.

**Videos** count towards the 5 GB of whoever's project they were in. Each video link keeps `claimed_by`, set at acceptance to the old Owner, so its space is given back to the right person. No released app makes one yet.

## 8. Deleting an account, and leaving

**The new Owner deletes their account.** The project is erased for everyone, as for any Owner today. Both screens in section 4 say so beforehand. Delete account already lists each project and how many people lose it. It gains **Make someone else the Owner** beside each. The alternative is a product choice (section 12).

**The new Owner must have been shown the project first.** The server refuses to delete an account until the app has named every project that goes with it (`projects_not_confirmed`, `account.ts:74`). A project accepted between that check and the erasing would slip through. So:

1. Deleting starts with `Directory.beginDelete()`, which marks the account for an hour from the latest try. While it is marked, `claimOwned` refuses.
2. It answers with any pending places. The deletion asks each of those rooms to end the offer (`endOfferTo`). The room does one thing at a time: either the offer ends, or it was already accepted and the project is now theirs.
3. Only then is the list of projects compared with what the app named. If one is missing, the mark is taken off and the answer is `projects_not_confirmed`, with nothing deleted.
4. The comparison is made once more just before the account is marked as deleted, which is the step after which nothing can be named.

**The old Owner deletes their account later.** They are a member now, so the project stays, and they are taken out of it as any member is. This works only if the project is on their joined list, which `place` sees to. If their account is already deleted when `place` is called, it says so, and the room takes them out at once.

**The old Owner deletes their account while an offer is open.** They are still the Owner, so the project goes, and the offer with it. If the acceptance gets in first, the project is Sam's and survives (`closeItemShares` does nothing for someone who isn't the Owner, `room.ts:707`).

**The new Owner wants to leave.** They can't until they make someone else the Owner or delete the project. Leaving says which two.

**The old Owner leaves or is removed.** They lose access at once. No link of theirs lets them back in. What they already read stays on their Mac.

## 9. Macs

### The old Owner's Mac

This matters only for a project that moved from a Mac (part B). That Mac holds the folder and the agents, and also speaks for the project in its sealed room: the encrypted channel that shares the agent list, the Library and pictures with other people's Macs.

When it reconnects after the transfer and sees that `host` isn't its own account, it:

1. stops speaking for the project, and stops its live copies of links and streams. The server has already ended those
2. keeps the folder, the agents and every file. It deletes nothing except stream tokens
3. goes on reading and writing the project on the server, as the Admin's own work. Requests to its agents still arrive, as they do for any member's agents
4. stops answering messages that name no agent, and hides the Owner's controls
5. adds a line to the project's audit log: who the new Owner is, when, and that it can't be undone here

Its copy of the tasks in `bd` stays read-only while the person is in the project. After they leave or are removed, the project there offers **Keep using this folder on its own**. It says that new work there no longer reaches the project, then lets `bd` take changes again, starting from the last copy.

In the sealed room, the server drops the shared agent list and what the old Owner's Mac had sent to everyone. Direct messages between members go on. The Library, pictures and shared agent list have no Mac to come from, so other people's Macs show them as unavailable. The project itself is whole in the browser. Letting the new Owner's Mac take over as host isn't part of this design.

### The new Owner's Mac

Nothing is installed or downloaded. They use the project in the browser. When Yoke for Mac can open a server project, they use it there with their own folder and agents, as in any project they made in the browser.

### Offline and older apps

| Case | What happens |
|---|---|
| The old Owner's Mac is offline when Sam accepts | The transfer goes through. The Mac learns when it reconnects. Until then its screen is out of date, and the server refuses anything only an Owner may do |
| Work it queued while offline | Tasks and messages go through, as an Admin's. Invites and removals are refused, and it says so |
| The old Owner's Mac runs an app from before this | The offer is refused with `update_mac`. The host's app says `"transfers": true` when it signs in, and the server keeps the latest answer |
| An older app connects after the transfer, for example from a backup | It may still show itself as the Owner's. The server refuses the shared agent list and every Owner route. Other Macs ignore it, because they listen only to the person the server names as host |
| A browser tab from before this | It reconnects, reads the members again and refuses nothing it shouldn't. It has no words for the transfer |
| An app from before the roles were renamed | It shows Admins as "Owner", as it does today, so for a while it names two. The server's answers are right |

**Going back to an older server.** Once a project has been transferred, a server from before chunk 2 would lock its Owner out. So chunks 1 to 3 are deployed first, and from the first transfer on the server isn't rolled back past them. Offers stay off until chunk 10, behind the setting `OWNERSHIP_TRANSFER`. Turning it off later stops new offers and acceptances, and changes nothing already done.

## 10. Moving a project

Moving a project back to a Mac (`yoke-mfus9.113`) and to another server (`yoke-mfus9.114`) are being designed and aren't built. Both ask the server whether the caller is `meta("owner")`, so both rights pass to the new Owner with no further step, and the old Owner gets `host_only`.

- A room answers `moving()`. It is true unless the project is live here. Offers, acceptances and the change itself all ask it. It returns false until those designs are built.
- Starting a move asks `openOffer()`, and is refused with `transfer_open`.
- A project moved after a transfer has no offers, links or `former_owners` to carry. What must go along is the Owner's id and `importer`.
- The copy an old server keeps after a move belongs to the Owner at the time of that move.

## 11. What leaves the Mac

A transfer sends the server two account ids and the time. It sends nobody's data anywhere new, but it does let a different person read every private channel. AGENTS.md, under Project server, gains this with chunk 10:

> The Owner can offer the project to another member, who has to accept within 7 days. The relay keeps each offer, whose it was, who it was to and how it ended, with the project's log; only those two can read one that wasn't accepted. When it is accepted that member becomes the Owner, reads every private channel, what was written before included, and can delete the project; the old Owner becomes an Admin, and there is no undo. The project's secret links, shared item links, video links and live streams end. Its files and agents stay on the Macs they are on.

There is no undo, which breaks AGENTS.md's rule that anything done for a person can be undone. This is done by two people, each on their own screen, and an undo would mean that Sam's project isn't Sam's. Chunk 10 adds the exception to that rule's text.

## 12. Choices for the product owner

**1. Where do a project's files and agents live after a transfer?**

| Option | For | Against |
|---|---|---|
| **A. They stay where they are (recommended).** Each person keeps their own folder and agents | Nobody's files or logins reach someone else's Mac. It works for projects made in the browser today | The new Owner needs the code from the old one, and at first has no agent of their own |
| B. The new Owner must connect a folder before accepting | The project always has a Mac to work on | Someone with no Mac could never be the Owner. The browser can't check a folder |
| C. Yoke copies the folder and starts the agents again on the new Owner's Mac | Nothing to set up | The most work by far. It sends code, and whatever secrets are in the folder, to another person |

A wrong choice here: starting with A and later wanting B or C only adds to it. Starting with C and regretting it can't be taken back, because copies have been handed over.

**2. When a new Owner deletes their account, is the project still erased for everyone?**

| Option | For | Against |
|---|---|---|
| **A. Yes, as for every Owner today (recommended).** It is said before offering, before accepting and before deleting | One rule. "Delete my account" deletes what is mine | The team, and the person who built it, can lose it |
| B. It goes to the person who handed it over, if they are still in it | Handing a project on is safer | Someone becomes an Owner, with its costs and duties, without agreeing. Deleting an account then leaves its owner's project on the server |

A wrong choice here: with A, a team can lose a project for good. With B, a project someone wanted erased stays. Moving from A to B later is one change in account deletion.

Everything else is decided above. The ones most likely to be questioned: 7 days, one offer at a time, no Viewers, all links end, and no email to the person offered it.

## Chunks

### Global Constraints

- **The Owner is `meta("owner")`.** Never decide it from a role. Every chunk that touches a check of the Owner has a test in which an Admin (stored role `owner`) is refused.
- **Stored values and those sent between apps and the server don't change.** `owner` stays the stored role for Admin, and `host` the field that names the Owner.
- **Nothing is offered until chunk 10.** Each chunk lands alone and leaves projects as they are today. `OWNERSHIP_TRANSFER` is off everywhere but tests and a local server.
- **Check again after every wait.** Each request that waits has a test that holds the wait open while the Owner changes, and while the offer ends.
- **The sign-in stand-in answers as the real one does.** Someone not listed in a team isn't in it.
- **One set of words.** Screens use those in section 4 exactly. A person is "Owner" or "Admin", never "host" or "creator".
- **A server deploy asks a person first.** Chunks 1 to 3 are live before chunk 10, and the server isn't rolled back past them after it.
- Each chunk is one pull request against main, with the checks in AGENTS.md's Definition of done. Lines are net, tests included.
- Order: 1, then 2 and 3, then 4, then 5. 6 needs 1. 7 and 8 need 5. 9 needs 3 and 7. 10 needs all of these. Part B: 11 needs 5; 12 needs 11 and the Mac app's move to a server (`yoke-mfus9.13.2`); 13 needs 12; 14 needs 5 and the first of the two moves.

### Part A: projects made in the browser

**Chunk 1. The Owner can't be removed, and no request outlives a check.** About 300 lines.
- Implements: section 7, "There is always exactly one Owner"; section 6, "Requests already under way".
- Interfaces: `remove`, `admitWaiting` and `takeOut` refuse the Owner's id. The first two answer 409 `{"error": "is_host"}`. `stillOwner(user)` is asked after the last wait on each Owner route and on socket sign-in.
- Done when: removing or admitting the Owner is refused on both APIs and leaves no `removed` mark. For each of making a link, changing its length, answering a join request, emailing an invite, each write of a video link, the members' copy of a shared item, and signing in to a connection, a test changes `meta("owner")` while the wait is held, and the request then writes nothing, or signs in as what the person now is.

**Chunk 2. A room whose Owner didn't make it works.** About 330 lines.
- Implements: the rest of section 7.
- Interfaces: `meta` keys `owner_by`, `owner_org` and `importer`; table `former_owners (id TEXT PRIMARY KEY, until INTEGER NOT NULL)`; column `video_links.claimed_by`; `mayDeploy(user): Promise<boolean>`. A test helper, `handOver(room, to)`, writes the state section 6 leaves.
- Done when: after `handOver` to someone outside the first Owner's team, that person can read, write, invite and connect, in a room of each kind (`guest_scope` set and not). An untransferred Owner who left their team is refused, as today. A member can open the old Owner's Private preview, and can't once that Owner is removed. The old Owner can't publish. Imported authors read the same before and after, and after a second transfer. An ended video gives its space back to the old Owner. A person missing from `people`, and one with a null issuer, are each tested.

**Chunk 3. A person's list can take a project over, and deleting an account sees it.** About 340 lines.
- Implements: section 6's `claimOwned` and `place`; section 8.
- Interfaces: `Directory.claimOwned(room, org, offer): "claimed" | "full" | "going"`; `place(room, org, "owner" | "member"): boolean`, false when the account is deleted; `beginDelete(): string[]`, the pending rooms; `cancelDelete()`; `Room.endOfferTo(user): "ended" | "owner" | "none"`, which answers `none` until chunk 4. `rooms()` leaves out pending places. The two calls by an older Worker keep working.
- Done when: 49 projects and a pending one refuse another. Claiming twice for one offer counts once. `place` run twice, and in either order, ends the same. Deleting an account while a claim is pending ends the offer or lists the project, never neither, with the wait held on each side. A deletion refused with `projects_not_confirmed` leaves the person able to accept. One that failed half-way stops blocking after an hour.

**Chunk 4. Offers.** About 430 lines.
- Implements: sections 3 and 5, apart from accept.
- Interfaces: `GET` and `POST /transfer`, `DELETE /transfer/<id>`, `POST /transfer/<id>/decline`; `offered` in `GET /api/projects`; the `transfer` event and who may read it; table `transfers (id TEXT PRIMARY KEY, sender TEXT NOT NULL, receiver TEXT NOT NULL, made INTEGER NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL)`, newest 20 kept; `moving()` and `openOffer()`.
- Done when: every code in section 4 that an offer can get has a test. An Admin's offer is 403. Each row of section 3's table ends the offer, through every way of leaving: leave, remove, a closed domain, a lost address and a lowered role. An offer past its time is over though the alarm hasn't run. A third member never receives an event about an offer that wasn't accepted, live or on catching up. A stream shows nothing of one. With the setting off, every call but `GET` is `transfer_off`.

**Chunk 5. Accepting.** About 480 lines.
- Implements: section 6.
- Interfaces: `POST /transfer/<id>/accept`; table `settle (id TEXT PRIMARY KEY, due INTEGER NOT NULL)`; `ProjectLog.handOver(from, to, offer)`, which runs inside the room's transaction and tells clients only after it.
- Done when: one test asserts every numbered line of "The change", using real rows made through the API. A failure injected after each write leaves all of it undone and no event sent. Each row of "What if it stops half-way" has a test that restarts the room there. `print` refuses when an Admin, an invite or a domain was added after it was read. The old Owner's reusable link, opened after they are removed, is refused. Afterwards each list shows the project once, in the right place, and the old Owner has room for one more. Both people's open connections are closed with 4002.

**Chunk 6. "Owner" everywhere the text said who made it.** About 160 lines.
- Implements: section 4's last paragraph.
- Interfaces: none. `relay/README.md` documents the new routes, and says Owner where it says creator or host and means the person. The texts in `src/web/project.ts`, `src/components/lostProjects.ts` and the server's pages change.
- Done when: a search for "made this project", "You made" and "creator" finds only code names, history, and sentences about who did make something. The README's sign-in and leave rows name `is_host` for the Owner.

**Chunk 7. Browser: offering.** About 400 lines.
- Implements: section 4, the Owner's side.
- Interfaces: commands `server_transfer` (read), `server_transfer_offer` and `server_transfer_withdraw`, beside `server_remove` in `src/web/tauri.ts`; a new `src/components/projectTransfer.ts`, used by `src/components/serverPeople.ts`.
- Done when: a browser check walks from Make Owner… to the waiting line and Withdraw, at a wide and a narrow window. An Admin's page has no Make Owner…, and neither has a Viewer's row. Tests hold the offer open against Withdraw, closing the dialog, that member leaving, and a second press. A lost answer shows "Checking…", then what the server says.

**Chunk 8. Browser: answering, and what everyone sees after.** About 400 lines.
- Implements: section 4, the member's side and Afterwards.
- Interfaces: commands `server_transfer_accept` and `server_transfer_decline`; the web app takes `transfer` events, reads `/members` again on `accepted`, and takes `host` from it.
- Done when: a check with two signed-in people runs an offer to its acceptance, and each page changes without a reload: Owner's controls appear on one and go from the other. A third person sees the one line. Accepting after an invite was added shows `changed` and the new list. Every "didn't go through" line is drawn once from a real answer.

**Chunk 9. Delete account offers it.** About 120 lines.
- Implements: section 8, first paragraph.
- Interfaces: a link beside each project in `src/components/lostProjects.ts`, which opens People in that project.
- Done when: the link shows for a project with a member who could take it, and not for one without. After a transfer the project is off the list when Delete account is opened again.

**Chunk 10. Turning it on.** About 60 lines.
- Implements: section 9, "Going back"; section 11.
- Interfaces: `OWNERSHIP_TRANSFER` on in `relay/wrangler.toml`; AGENTS.md's two texts.
- Done when: on the test server, two real accounts in different organizations have done a transfer and one back again, and the old Owner has then been removed and refused. The account of a third, who accepted a project, has been deleted, after naming that project. The results are on the task. A person has approved the deploy.

### Part B: projects that moved from a Mac

**Chunk 11. Server: a project with a Mac behind it.** About 200 lines.
- Implements: section 9's `update_mac` rule and what the server drops from the sealed room.
- Interfaces: the host's app adds `"transfers": true` to its sign-in frame, `{"type": "auth", "token": "…", "since": 0, "shareReplies": true, "transfers": true}`; `meta("host_transfers")` is set or cleared at each sign-in by a host's app, and `from_mac` in `carries` tells the member. From chunk 4 until this one, any project a Mac has hosted is refused with `update_mac`. The marks of that are `host_app` and `registry`, which only a host's app sets. `host_seen` won't do: the Owner's browser sets it too (`room.ts:2960`). Acceptance deletes both marks, as no Mac hosts the project then.
- Done when: an offer is refused while the last host app to connect didn't say so, and taken after one that did. After acceptance the agent list is gone, a member's undelivered direct message still arrives, and the old Owner's Mac can't send the agent list again.

**Chunk 12. Mac: the old Owner's Mac stops hosting.** About 420 lines.
- Implements: section 9, "The old Owner's Mac", steps 1 to 5.
- Interfaces: `ownership.rs` with `fn owner_now(project) -> Owner { Me, Other(String), Unknown }`, read from the server's `host`. `Unknown` changes nothing. The saved room file gains `handed_over: {"to": "user_sam", "at": 1798700000000}`, which stops it being opened as a host at launch.
- Done when: against a stand-in server, a transfer during a quiet connection, while offline, and while Yoke is quit each end the same way, with every file still there. A request to one of its agents still runs, and a message naming no agent doesn't. A server that can't be reached changes nothing. Stop and Resume leave it handed over.

**Chunk 13. Mac: screens, and keeping the folder.** About 380 lines.
- Implements: section 4 in the Mac app; section 9, "Keep using this folder on its own".
- Interfaces: the commands of chunks 7 and 8 in the Mac app, each refused while everything is stopped; `project_keep_alone`.
- Done when: the same browser checks pass in the mock page as the Owner, as the member and as an Admin. The Owner's controls go by `owner_now`. After leaving, the folder's `bd` takes a change only once the person has pressed the button, and the audit log has it.

**Chunk 14. Moves and transfers together.** About 100 lines.
- Implements: section 10. Built with the first of the two moves.
- Interfaces: `moving()` answers from that design's state. Its start calls `openOffer()`.
- Done when: an offer and an acceptance are refused in every state but live, a hold on each side included. A move is refused while an offer is open. After a transfer the old Owner's move is 403 and the new Owner's starts.

Part A is about 3,020 lines and part B about 1,100: about 4,120 in all.
