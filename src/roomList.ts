// Settings > Your rooms: the project rooms you opened on Yoke's relay, against the limit on how
// many you may have, each with a Delete that ends it for everyone.
import { settingsHelp } from "./settingsDetails";
import { button, h } from "./dom";
import type { Call } from "./settings";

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

/** What a room is called in the list: its project here, if this Mac has it open. */
export function roomLabel(r: OwnedRoom): string {
  if (r.name) return r.name;
  return r.project ? "A project no longer on this Mac" : "Not open on this Mac";
}

/** "3 of 50 rooms", so the limit is plain before it is reached. */
export function roomCount(rooms: number, quota: number): string {
  return `${rooms} of ${quota} shared project${quota === 1 ? "" : "s"}`;
}

const oldEnded = (what: string) =>
  `Ended the old sharing for ${what}. Its old links no longer work. The project is still shared from Yoke's server.`;

export function roomListSection(call: Call): HTMLElement {
  const el = h("section", { class: "room-list" });
  let rooms: OwnedRoom[] = [];
  let quota: number | null = null;
  let unlisted: string[] = [];
  let loaded = false;
  let listError = "";
  let status = "";
  /** The room whose Delete is waiting for a second press. */
  let confirming: string | null = null;
  let deleting: string | null = null;

  const load = async () => {
    try {
      const r = await call<OwnedRooms>("room_owned");
      rooms = Array.isArray(r?.rooms) ? r.rooms : [];
      quota = typeof r?.quota === "number" ? r.quota : null;
      unlisted = Array.isArray(r?.unlisted) ? r.unlisted : [];
      listError = "";
      loaded = true;
    } catch (e) {
      listError = `Can't list your shared projects: ${message(e)}`;
    }
    draw();
  };

  const remove = async (r: OwnedRoom) => {
    if (deleting) return;
    deleting = r.room;
    confirming = null;
    let ended = "";
    draw();
    try {
      await call("room_delete", { room: r.room, relay: r.relay });
      rooms = rooms.filter((x) => x.room !== r.room);
      const what = r.name ? r.name : "that project";
      status = r.old_room
        ? oldEnded(what)
        : `Stopped sharing ${what}. Everyone who joined was disconnected, and its links no longer work.`;
      ended = what;
    } catch (e) {
      status = `Couldn't stop sharing: ${message(e)}`;
    }
    deleting = null;
    draw();
    await load();
    // The list may not have known, when it was pressed, that the server keeps the project.
    if (ended && r.project && rooms.some((x) => x.on_server && x.project === r.project)) {
      status = oldEnded(ended);
      draw();
    }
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

  function draw() {
    const kids: (HTMLElement | null)[] = [
      h("h2", {}, "Shared projects"),
      h("p", { class: "help" }, "Stopping disconnects everyone."),
      settingsHelp("Each project you invite people to is shared through Yoke's relay. Stop sharing one you no longer use: everyone in it is disconnected, and you can share it again later."),
      status ? h("p", { class: "notice" }, status) : null,
      listError ? h("p", { class: "notice" }, listError) : null,
      ...unlisted.map((u) => h("p", { class: "notice" }, u)),
      loaded && quota !== null
        ? h(
            "p",
            { class: "help" },
            roomCount(rooms.filter((r) => !r.test_server).length, quota),
          )
        : null,
      loaded && rooms.length
        ? h("ul", { class: "room-rows" }, ...rooms.map(row))
        : null,
      loaded && !rooms.length && !unlisted.length
        ? h("p", { class: "help" }, "You haven't shared any projects.")
        : null,
    ];
    el.replaceChildren(...kids.filter((k): k is HTMLElement => k !== null));
  }

  draw();
  void load();
  return el;
}
