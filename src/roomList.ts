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
  name: string | null;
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
/** Stop sharing was refused, so the project is certainly still shared. Any other failure can come
 *  after the server acted, and doesn't tell. */
const REFUSED = /signed out; sign in again|sign-in failed: |didn't accept your sign-in|Sharing is busy right now|Sharing didn't stop: |Only the person who shared|doesn't recognize your signed-in account|on a server Yoke doesn't know/;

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

function refusal(name: string, why: string): string {
  if (why.startsWith("Sharing didn't stop: ")) return why;
  return `Couldn't stop sharing ${name}, so it's still shared: ${SIGNED_OUT.test(why) ? "you're signed out. Log in, then try again." : why}`;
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
  /** The room whose Delete is waiting for a second press. */
  let confirming: string | null = null;
  let deleting: string | null = null;
  /** A Stop sharing that got no clear answer, until a read of its server tells. */
  let unsure: OwnedRoom | null = null;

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
    if (closed || deleting) return;
    if (overtaken) return void read();
    if (failure) {
      problems = [failure];
      stale = loaded;
    } else show(answer);
    if (problems.some((p) => PASSING.test(p)) && retries < RETRY_GAPS_MS.length && connectionsRunning()) {
      timer = setTimeout(() => void read(), RETRY_GAPS_MS[retries++]);
    }
    draw();
  };

  /** Reads now, with its own tries after it: a person asked, or something here changed. */
  const load = () => {
    retries = 0;
    return read();
  };

  function show(r: OwnedRooms | null) {
    const now = Array.isArray(r?.rooms) ? r.rooms : [];
    quota = typeof r?.quota === "number" ? r.quota : null;
    problems = Array.isArray(r?.unlisted) ? r.unlisted : [];
    // The rows of a server that wasn't read this time stay.
    const names = (server: string) => problems.some((p) => p.includes(server));
    const unread = (x: OwnedRoom) =>
      x.test_server
        ? names("Yoke's test server")
        : problems.length > 0 && (quota === null || (names("another of Yoke's servers") && !now.some((n) => n.relay === x.relay)));
    const kept = rooms.filter((x) => unread(x) && !now.some((n) => n.room === x.room || (n.project !== null && n.project === x.project)));
    // Only a read of every server tells: a moved project has a room on each of two, and either one
    // means it is still shared.
    if (unsure && !problems.length) {
      const u = unsure;
      const still = now.some((x) => x.room === u.room || (u.project !== null && x.project === u.project));
      status = still
        ? `${nameOf(u)} is still listed as shared, so Stop sharing hasn't gone through. Press it again to stop.`
        : `${nameOf(u)} is no longer shared.`;
      unsure = null;
    }
    rooms = [...now, ...kept];
    stale = kept.length > 0;
    loaded = true;
  }

  const nameOf = (r: OwnedRoom) => r.name ?? "That project";

  /** Sent once for each press, never again by itself: it can't be undone. */
  const remove = async (r: OwnedRoom) => {
    if (deleting) return;
    deleting = r.room;
    confirming = null;
    unsure = null;
    status = "";
    clearTimeout(timer);
    timer = undefined;
    draw();
    try {
      await call("room_delete", { room: r.room, relay: r.relay });
      rooms = rooms.filter((x) => x.room !== r.room);
      const what = r.name ? r.name : "that project";
      status = `Stopped sharing ${what}. Everyone who joined was disconnected, and its links no longer work.`;
    } catch (e) {
      const why = message(e);
      if (REFUSED.test(why)) status = refusal(r.name ?? "that project", why);
      else {
        unsure = r;
        status = `Yoke couldn't confirm whether ${r.name ?? "that project"} stopped being shared. The list shows what is still shared once Yoke can read it again.`;
      }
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
        ` · shared ${when}${r.test_server ? " on Yoke's test server" : ""}`,
      ),
    );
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
            "Stop sharing for good? Everyone who joined is disconnected, and its links stop working.",
          ),
          button("Stop sharing", () => void remove(r), "danger"),
          button("Cancel", () => {
            confirming = null;
            draw();
          }),
        ),
      );
    }
    const b = button(deleting === r.room ? "Stopping…" : "Stop sharing…", () => {
      confirming = r.room;
      draw();
    });
    b.disabled = deleting !== null;
    return h("li", {}, label, b);
  }

  const intro = [
    h("h2", {}, "Shared projects"),
    h("p", { class: "help" }, "Stopping disconnects everyone."),
    settingsHelp("Each project you invite people to is shared through Yoke's relay. Stop sharing one you no longer use: everyone in it is disconnected, and you can share it again later."),
  ];
  const notes = h("div", { class: "room-notes", role: "status" });
  const retry = h("div", {});
  const list = h("div", {});
  const el = h("section", { class: "room-list" }, ...intro, notes, retry, list);
  let said = "";
  let drawn = "";

  function draw() {
    const trying = timer !== undefined || (reading && (problems.length > 0 || !loaded));
    const again = problems.length && !trying ? button("Try again", () => {
      refocus = true;
      void load();
    }) : null;
    const lines = [...new Set(problems.map((p) => listProblem(p, stale)))];
    const kids: [string, string][] = [];
    if (status) kids.push(["notice", status]);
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
