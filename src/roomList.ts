// Settings > Your rooms: the project rooms you opened on Yoke's relay, against the limit on how
// many you may have, each with a Delete that ends it for everyone.
import { settingsHelp } from "./settingsDetails";
import { button, h } from "./dom";
import type { Call } from "./settings";
import { connectionsRunning, onStop } from "./stopSignal";

export interface OwnedRoom {
  room: string;
  /** The server it is on, which its Stop sharing names back. */
  relay: string;
  /** On Yoke's test server, not this app's own: not counted against the limit. */
  test_server: boolean;
  /** Milliseconds since the epoch. */
  created: number;
  /** The project on this Mac the room serves, if it is still here. */
  project: string | null;
  /** Its name, when it is on this Mac or kept on the server. */
  name: string | null;
  /** Its project is kept on Yoke's server, the only live copy, so it has no Stop sharing here. */
  on_server?: boolean;
  /** The room its project moved from: the project stays shared from Yoke's server without it. */
  old_room?: boolean;
}

export interface OwnedRooms {
  rooms: OwnedRoom[];
  /** Null when this app's own server couldn't be read. */
  quota: number | null;
  /** Each server that couldn't be read, and why. */
  unlisted: string[];
}

const message = (e: unknown) =>
  (e as { message?: string })?.message ?? String(e);

/** How long to wait before each try the list makes by itself, after one that couldn't be read. */
export const RETRY_GAPS_MS = [2_000, 5_000, 15_000];

/** Words of the Mac's errors (src-tauri/src/relay.rs, auth.rs), which reach here inside a sentence
 *  naming the server, so the error's own kind is lost. Failures that may pass within seconds: */
const PASSING = /can't reach the sharing service|sharing didn't work just now|sign-in service can't be reached|sign-in failed: (?!Keychain)|timed out/i;
const SIGNED_OUT = /signed out; sign in again/;
/** This press of Stop sharing did nothing. It says nothing of an earlier press, so never that the
 *  project is still shared. The last three are why a project that moved, or may have, is kept
 *  (src-tauri/src/server_move.rs). Any other failure can come after the server acted, and doesn't tell. */
const REFUSED = /signed out; sign in again|sign-in failed: |didn't accept your sign-in|Sharing is busy right now|Sharing didn't stop: |Only the person who shared|doesn't recognize your signed-in account|on a server Yoke doesn't know|so sharing can't be stopped here|to its project server isn't settled|This project is on its project server|can't read its record of where a project moved/;

/** Yoke's relays, as the Mac app names them in `unlisted` (server_name in src-tauri/src/rooms.rs). */
const TEST_RELAY = "https://relay-staging.yoke.is";
const LIVE_RELAY = "https://yoke.is";

/** Whether `problems` says the server `r` is on couldn't be read. */
function unread(r: OwnedRoom, problems: string[]): boolean {
  const relay = r.relay.replace(/\/+$/, "");
  const named = (server: string) => problems.some((p) => p.includes(`shared on ${server} aren't listed`));
  if (relay === TEST_RELAY) return named("Yoke's test server");
  // The live server is "another" only to an app whose own server is a different one.
  if (relay === LIVE_RELAY && named("another of Yoke's servers")) return true;
  return named("Yoke's server");
}

/** What a room is called in the list: its project here, if this Mac has it open. */
export function roomLabel(r: OwnedRoom): string {
  if (r.name) return r.name;
  return r.project ? "A project no longer on this Mac" : "Not open on this Mac";
}

/** "3 of 50 rooms", so the limit is plain before it is reached. */
export function roomCount(rooms: number, quota: number): string {
  return `${rooms} of ${quota} shared project${quota === 1 ? "" : "s"}`;
}

/** Why the list, or a part of it, couldn't be read; `kept` while rows of an earlier read show. */
function listProblem(why: string, kept: boolean): string {
  if (SIGNED_OUT.test(why)) return "You're signed out. Log in to see your shared projects.";
  // The Mac's words already name what isn't listed.
  if (why.startsWith("Projects shared on ")) return kept ? why.replaceAll(" aren't listed: ", " couldn't be refreshed: ") : why;
  return `Can't list your shared projects: ${why}`;
}

/** Why a press of Stop sharing didn't go through; `again` when an earlier one got no clear answer. */
function refusal(r: OwnedRoom, why: string, again: boolean): string {
  const time = again ? " this time" : "";
  const name = nameOf(r);
  const press = r.old_room ? "Ending the old sharing" : "Stop sharing";
  if (why.startsWith("Sharing didn't stop: ")) {
    return `${press} didn't finish for ${name}${time}: Yoke couldn't confirm that its share on Yoke's test server was deleted. Try again in a minute.`;
  }
  return `${press} didn't go through for ${name}${time}: ${SIGNED_OUT.test(why) ? "you're signed out. Log in, then try again." : why}`;
}

const nameOf = (r: OwnedRoom) => r.name ?? "that project";
const capital = (text: string) => text[0].toUpperCase() + text.slice(1);
/** One project can have a share on each of two servers. */
const sameProject = (a: OwnedRoom, b: OwnedRoom) => a.room === b.room || (a.project !== null && a.project === b.project);
/** One room the server keeps the project in, or the one it moved from: both are listed. */
const moved = (r: OwnedRoom) => !!(r.on_server || r.old_room);

/** Says that a Stop sharing got no clear answer: `listed` when a read since still has the room,
 *  `later` when the list will tell by itself. */
function unconfirmed(r: OwnedRoom, listed: boolean, later: boolean): string {
  const [it, ended, end] = r.old_room
    ? [`the old sharing for ${nameOf(r)}`, "ended", "End old sharing"]
    : [nameOf(r), "stopped being shared", "Stop sharing"];
  if (listed) {
    return `${capital(it)} is still listed${r.old_room ? ", so ending it" : " as shared, so Stop sharing"} hasn't gone through. Press it again to ${r.old_room ? "end it" : "stop"}. If it keeps failing, use Report a problem.`;
  }
  return `Yoke couldn't confirm whether ${it} ${ended}. ${later ? "The list shows what is still shared once Yoke can read it again." : `Press ${end} again to make sure.`}`;
}

/** What pressing Stop sharing on the room a project moved from did, the project still being shared. */
const oldEnded = (what: string) =>
  `Ended the old sharing for ${what}. Its old links no longer work. The project is still shared from Yoke's server.`;

/** What a read of every server without `r` in it says of a Stop sharing of it that got no clear answer. */
function outcome(r: OwnedRoom, now: OwnedRoom[]): string {
  if (r.old_room) return oldEnded(nameOf(r));
  const name = capital(nameOf(r));
  // Another share of it: Stop sharing this one may well have worked.
  if (now.some((x) => sameProject(x, r))) return `${name} is still shared: it's in the list below.`;
  return `${name} is no longer shared.`;
}

/** The section, and `stop` for when Settings closes: nothing is read or drawn after it. */
export function roomListSection(call: Call): { el: HTMLElement; stop: () => void } {
  let rooms: OwnedRoom[] = [];
  let quota: number | null = null;
  let loaded = false;
  /** Each reason the list, or one server's part of it, couldn't be read. */
  let problems: string[] = [];
  /** Some rows are from an earlier read. */
  let stale = false;
  let status = "";
  /** The project whose last Stop sharing `status` says didn't go through. */
  let refused: OwnedRoom | null = null;
  /** The room whose Delete is waiting for a second press. */
  let confirming: string | null = null;
  let deleting: string | null = null;
  /** Each Stop sharing that got no clear answer, by room, until a read of every server tells. */
  const unsure = new Map<string, OwnedRoom>();
  /** The ones the last read listed. The server may still finish such a stop, so they stay unsure. */
  let still = new Set<string>();
  /** What the last such read told. */
  let outcomes: string[] = [];

  let closed = false;
  let reading = false;
  /** The read under way began before a change here, so its answer isn't used and another follows. */
  let overtaken = false;
  /** How many tries the list has made by itself since the last read a person's action asked for. */
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Try again was pressed: the keyboard goes back to it if it returns. */
  let refocus = false;

  /** Reads the list, one read at a time. */
  const read = async () => {
    clearTimeout(timer);
    timer = undefined;
    if (reading) {
      overtaken = true;
      return;
    }
    reading = true;
    overtaken = false;
    draw();
    let answer: OwnedRooms | null = null;
    let failure = "";
    try {
      answer = await call<OwnedRooms>("room_owned");
    } catch (e) {
      failure = message(e);
    }
    reading = false;
    // Stop sharing reads the list itself once it has its answer.
    if (closed) return;
    if (deleting) return draw();
    if (overtaken) return void read();
    if (failure) {
      problems = [failure];
      still = new Set();
      stale = loaded;
    } else show(answer);
    if (problems.some((p) => PASSING.test(p)) && retries < RETRY_GAPS_MS.length && connectionsRunning()) {
      timer = setTimeout(() => void read(), RETRY_GAPS_MS[retries++]);
    }
    draw();
    if (timer === undefined) refocus = false;
  };

  /** Reads now, with its own tries after it: a person asked, or something here changed. */
  const load = () => {
    retries = 0;
    return read();
  };

  function show(r: OwnedRooms | null) {
    problems = Array.isArray(r?.unlisted) ? r.unlisted : [];
    // Which room is a moved project's old one is known only from a read of both its servers.
    const wasOld = new Set(rooms.filter((x) => x.old_room).map((x) => x.room));
    const now = (Array.isArray(r?.rooms) ? r.rooms : []).map((x) => (problems.length && wasOld.has(x.room) ? { ...x, old_room: true } : x));
    quota = typeof r?.quota === "number" ? r.quota : null;
    // The rows of a server that wasn't read this time stay.
    // The test server is asked only while a project on this Mac is shared there, so a read with no
    // room from it doesn't tell of one shared from another Mac: that row stays, to press again.
    // One without a row was already missing from an answer of that server's.
    const before = new Set(rooms.map((x) => x.room));
    const untold = (x: OwnedRoom) => x.test_server && x.project === null && unsure.has(x.room) && before.has(x.room) && !now.some((n) => n.test_server);
    const kept = rooms.filter((x) => (unread(x, problems) || untold(x)) && !now.some((n) => n.room === x.room || (sameProject(n, x) && !moved(n) && !moved(x))));
    // Kept on the server, its row says so and has nothing to press again.
    for (const n of now) if (n.on_server) unsure.delete(n.room);
    still = new Set(now.map((x) => x.room).filter((room) => unsure.has(room)));
    // That one is gone takes a read of every server: a moved project has a share on each of two.
    const told = problems.length ? [] : [...unsure.values()].filter((u) => !still.has(u.room) && !untold(u));
    if (told.length) {
      outcomes = [...new Set([...outcomes, ...told.map((u) => outcome(u, now))])];
      // Why a later press was refused still matters while the room is there to press again.
      if (refused && told.some((u) => sameProject(u, refused!)) && !now.some((x) => x.room === refused!.room)) status = "";
      for (const u of told) unsure.delete(u.room);
    }
    rooms = [...now, ...kept];
    stale = kept.length > 0;
    loaded = true;
  }

  /** Sent once for each press, never again by itself: it can't be undone. */
  const remove = async (r: OwnedRoom) => {
    if (deleting) return;
    deleting = r.room;
    confirming = null;
    refused = null;
    still.delete(r.room);
    outcomes = [];
    status = "";
    clearTimeout(timer);
    timer = undefined;
    draw();
    try {
      // Whether only the old room ended, which the list may not have known when it was pressed.
      const stillShared = await call<boolean>("room_delete", { room: r.room, relay: r.relay });
      // Still shared after a press on the room the server keeps: the one it moved from ended.
      rooms = stillShared && !r.old_room && !r.test_server
        ? rooms.map((x) => (x.room === r.room ? { ...x, on_server: true } : x))
        : rooms.filter((x) => x.room !== r.room);
      unsure.delete(r.room);
      status = stillShared
        ? oldEnded(nameOf(r))
        : `Stopped sharing ${nameOf(r)}. Everyone who joined was disconnected, and its links no longer work.`;
    } catch (e) {
      const why = message(e);
      if (REFUSED.test(why)) {
        refused = r;
        status = refusal(r, why, [...unsure.values()].some((u) => sameProject(u, r)));
      } else unsure.set(r.room, r);
    }
    deleting = null;
    if (closed) return;
    draw();
    await load();
  };

  function row(r: OwnedRoom) {
    const when = new Date(r.created).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
    const label = h(
      "span",
      { class: "room-name" },
      roomLabel(r),
      h(
        "span",
        { class: "help" },
        ` · shared ${when}${r.test_server ? " on Yoke's test server" : ""}${r.old_room ? ", before it moved" : ""}`,
      ),
    );
    if (r.on_server) {
      return h(
        "li",
        {},
        label,
        h(
          "span",
          { class: "help" },
          "This project is kept on Yoke's server, so sharing can't be stopped here. Open it at app.yoke.is to choose who is in it.",
        ),
      );
    }
    if (confirming === r.room) {
      return h(
        "li",
        {},
        label,
        h(
          "span",
          { class: "row" },
          h(
            "span",
            { class: "help" },
            r.old_room
              ? "End the old sharing for good? Its old links stop working, and anyone who hasn't moved over yet needs a new invite. The project stays shared from Yoke's server."
              : r.test_server && r.project !== null && problems.length
              ? "Stop sharing for good? Everyone who joined may be disconnected, and its links stop working. If the project is kept on Yoke's server, it stays shared from there."
              : "Stop sharing for good? Everyone who joined is disconnected, and its links stop working.",
          ),
          button(r.old_room ? "End old sharing" : "Stop sharing", () => void remove(r), "danger"),
          button("Cancel", () => {
            confirming = null;
            draw();
          }),
        ),
      );
    }
    const b = button(deleting === r.room ? "Stopping…" : r.old_room ? "End old sharing…" : "Stop sharing…", () => {
      confirming = r.room;
      draw();
    });
    b.disabled = deleting !== null;
    return h("li", {}, label, b);
  }

  const intro = [
    h("h2", {}, "Shared projects"),
    h("p", { class: "help" }, "Stopping disconnects everyone."),
    settingsHelp("Each project you invite people to is shared through Yoke's server. Stop sharing one you no longer use: everyone in it is disconnected, and you can share it again later."),
  ];
  const notes = h("div", { class: "room-notes", role: "status" });
  const retry = h("div", {});
  const list = h("div", {});
  const el = h("section", { class: "room-list" }, ...intro, notes, retry, list);
  let said = "";
  let drawn = "";

  function draw() {
    const trying = timer !== undefined || (reading && (problems.length > 0 || !loaded));
    const again = problems.length && !trying && !deleting ? button("Try again", () => {
      refocus = true;
      void load();
    }) : null;
    const lines = [...new Set(problems.map((p) => listProblem(p, stale)))];
    const kids: [string, string][] = [];
    const unsureNow = [...unsure.values()].map((u) => unconfirmed(u, still.has(u.room), problems.length > 0 || reading));
    for (const l of new Set([...unsureNow, ...outcomes, ...(status ? [status] : [])])) kids.push(["notice", l]);
    for (const l of lines) kids.push(["notice", l]);
    if (problems.length && stale && rooms.length) kids.push(["help", "This list may be out of date."]);
    if (trying) kids.push(["help", problems.length ? "Trying again…" : "Loading…"]);
    // Read out only when it changes.
    if (JSON.stringify(kids) !== said) {
      said = JSON.stringify(kids);
      notes.replaceChildren(...kids.map(([c, text]) => h("p", { class: c }, text)));
    }
    retry.hidden = !again;
    retry.replaceChildren(...(again ? [h("div", { class: "row" }, again)] : []));
    if (again && refocus) {
      if (document.activeElement === document.body) again.focus();
      refocus = false;
    }
    // Left alone when nothing in it changed, so a try in the background never takes a button from
    // under a press.
    const next = JSON.stringify([rooms, quota, loaded, confirming, deleting, problems.length > 0]);
    if (next === drawn) return;
    drawn = next;
    const rows: (HTMLElement | null)[] = [
      loaded && quota !== null
        ? h("p", { class: "help" }, roomCount(rooms.filter((r) => !r.test_server).length, quota))
        : null,
      loaded && rooms.length
        ? h("ul", { class: "room-rows" }, ...rooms.map(row))
        : null,
      loaded && !rooms.length && !problems.length
        ? h("p", { class: "help" }, "You haven't shared any projects.")
        : null,
    ];
    list.replaceChildren(...rows.filter((k): k is HTMLElement => k !== null));
  }

  // The global Stop ends the tries it makes by itself; Try again takes their place.
  const unsubscribe = onStop(() => {
    clearTimeout(timer);
    timer = undefined;
    draw();
  });

  draw();
  void load();
  return {
    el,
    stop: () => {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      unsubscribe();
    },
  };
}
