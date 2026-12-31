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
  /** Whose sign-in it was read with; null when signed out. */
  account?: string | null;
  /** Null when this app's own server couldn't be read. */
  quota: number | null;
  /** Each server that was asked. */
  asked: string[];
  /** Those of them that couldn't be read. */
  unlisted: Unlisted[];
}

/** What a failure means (RoomErrorKind in src-tauri/src/relay.rs); one of any other kind may have
 *  come after the server acted, and doesn't tell. */
type Kind = "signed_out" | "sign_in_unreachable" | "refused" | "old_room_kept" | "passing" | "unclear" | (string & {});

/** A server whose rooms couldn't be read, and why. */
export interface Unlisted {
  relay: string;
  /** What a person calls it. */
  server: string;
  kind: Kind;
  message: string;
}

interface Failure { kind: Kind; message: string }
const failure = (e: unknown): Failure => {
  const { kind, message } = (e ?? {}) as Partial<Failure>;
  return { kind: kind ?? "unclear", message: message ?? String(e) };
};

/** How long to wait before each try the list makes by itself, after one that couldn't be read. */
export const RETRY_GAPS_MS = [2_000, 5_000, 15_000];

/** Failures that may pass within seconds. */
const PASSING: Kind[] = ["passing", "sign_in_unreachable"];
/** This press of Stop sharing did nothing. It says nothing of an earlier press, so never that the
 *  project is still shared. */
const REFUSED: Kind[] = ["signed_out", "sign_in_unreachable", "refused", "old_room_kept"];

const sameServer = (a: string, b: string) => {
  const plain = (s: string) => s.replace(/\/+$/, "").toLowerCase();
  return plain(a) === plain(b);
};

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
function listProblem(p: Failure | Unlisted, kept: boolean): string {
  if (p.kind === "signed_out") return "You're signed out. Log in to see your shared projects.";
  if ("server" in p) return `Projects shared on ${p.server} ${kept ? "couldn't be refreshed" : "aren't listed"}: ${p.message}`;
  return `Can't list your shared projects: ${p.message}`;
}

/** Why a press of Stop sharing didn't go through; `again` when an earlier one got no clear answer. */
function refusal(r: OwnedRoom, why: Failure, again: boolean): string {
  const time = again ? " this time" : "";
  const name = nameOf(r);
  const press = r.old_room ? "Ending the old sharing" : "Stop sharing";
  if (why.kind === "old_room_kept") {
    return `${press} didn't finish for ${name}${time}: Yoke couldn't confirm that its share on Yoke's test server was deleted. Try again in a minute.`;
  }
  return `${press} didn't go through for ${name}${time}: ${why.kind === "signed_out" ? "you're signed out. Log in, then try again." : why.message}`;
}

const sharedOn = (r: OwnedRoom) =>
  new Date(r.created).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
/** One with no name here goes by its date, as its row does, so two of them are told apart. */
const nameOf = (r: OwnedRoom) => r.name ?? `the project you shared on ${sharedOn(r)}`;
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
  /** Whose rows, stops and outcomes these are: the last account a read was made with. */
  let account: string | null = null;
  let loaded = false;
  /** Each reason the list, or one server's part of it, couldn't be read. */
  let problems: (Failure | Unlisted)[] = [];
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
    let failed: Failure[] = [];
    try {
      answer = await call<OwnedRooms>("room_owned");
      if (answer?.unlisted.length && answer.unlisted.length === answer.asked.length) failed = answer.unlisted;
    } catch (e) {
      failed = [failure(e)];
    }
    reading = false;
    // Stop sharing reads the list itself once it has its answer.
    if (closed) return;
    if (deleting) return draw();
    if (overtaken) return void read();
    if (answer?.account) {
      if (account && answer.account !== account) forget();
      account = answer.account;
    }
    if (failed.length) {
      problems = failed;
      still = new Set();
      stale = loaded;
    } else show(answer);
    // A server that still lists a project may be finishing its stop.
    if ((problems.some((p) => PASSING.includes(p.kind)) || still.size) && retries < RETRY_GAPS_MS.length && connectionsRunning()) {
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

  /** Another account signed in: its lists say nothing of the last one's projects or stops. */
  function forget() {
    rooms = [];
    quota = null;
    loaded = false;
    confirming = null;
    refused = null;
    status = "";
    outcomes = [];
    unsure.clear();
  }

  function show(r: OwnedRooms | null) {
    const unlisted = r?.unlisted ?? [];
    const asked = r?.asked ?? [];
    problems = unlisted;
    // Which room is a moved project's old one is known only from a read of both its servers.
    const wasOld = new Set(rooms.filter((x) => x.old_room).map((x) => x.room));
    const now = (Array.isArray(r?.rooms) ? r.rooms : []).map((x) => (problems.length && wasOld.has(x.room) ? { ...x, old_room: true } : x));
    quota = typeof r?.quota === "number" ? r.quota : null;
    // The rows of a server that wasn't read this time stay: it couldn't be, or it wasn't asked, as
    // the test server isn't once no project on this Mac is shared there. A room without a row was
    // already missing from an answer of its server's.
    const before = new Set(rooms.map((x) => x.room));
    const on = (servers: string[], x: OwnedRoom) => servers.some((s) => sameServer(s, x.relay));
    const unasked = (x: OwnedRoom) => before.has(x.room) && !on(asked, x);
    const kept = rooms.filter((x) => (on(unlisted.map((u) => u.relay), x) || unasked(x)) && !now.some((n) => n.room === x.room || (sameProject(n, x) && !moved(n) && !moved(x))));
    // Kept on the server, its row says so and has nothing to press again.
    for (const n of now) if (n.on_server) unsure.delete(n.room);
    still = new Set(now.map((x) => x.room).filter((room) => unsure.has(room)));
    // That one is gone takes a read of every server: a moved project has a share on each of two.
    const told = problems.length ? [] : [...unsure.values()].filter((u) => !still.has(u.room) && !unasked(u));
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
      const why = failure(e);
      if (REFUSED.includes(why.kind)) {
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
    const label = h(
      "span",
      { class: "room-name" },
      roomLabel(r),
      h(
        "span",
        { class: "help" },
        ` · shared ${sharedOn(r)}${r.test_server ? " on Yoke's test server" : ""}${r.old_room ? ", before it moved" : ""}`,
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
  // One button for as long as it shows, so a redraw never takes the keyboard from it.
  const tryAgain = h("div", { class: "row" }, button("Try again", () => {
    refocus = true;
    void load();
  }));
  let said = "";
  let drawn = "";

  function draw() {
    const trying = problems.length > 0 ? timer !== undefined || reading : reading && !loaded;
    const again = problems.length > 0 && !trying && !deleting;
    const lines = [...new Set(problems.map((p) => listProblem(p, stale)))];
    const kids: [string, string][] = [];
    // The one being stopped again waits for that press's answer.
    const unsureNow = [...unsure.values()].filter((u) => u.room !== deleting).map((u) => unconfirmed(u, still.has(u.room), problems.length > 0 || reading));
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
    if (again !== (tryAgain.parentElement === retry)) retry.replaceChildren(...(again ? [tryAgain] : []));
    if (again && refocus) {
      if (document.activeElement === document.body) tryAgain.querySelector("button")!.focus();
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
