import type { StreamEnded, StreamView } from "../src/liveStreamLogic";

const streams = new Map<string, StreamView[]>();
const asked = new Set<string>();
const ended = new Map<string, StreamEnded>();
/** The server ends a project's streams by itself, as after 7 days (`reachedEnd`) or when its room
 *  is deleted: the Mac drops them, and its top bar says the stream ended. For dev checks. */
export function endStreamsByServer(project: string, reachedEnd: boolean): void {
  streams.delete(project);
  ended.set(project, { project, reached_end: reachedEnd });
}
const randomHex = () => crypto.randomUUID().replaceAll("-", "");
let elsewhere = false;
/** From now on each stream is on a server this Yoke doesn't use, so a stop only forgets it. */
export function putStreamsElsewhere(): void { elsewhere = true; }
/** With `hang`, the relay never confirms a stop, as when it can't be reached; with `lost`, the answer
 *  to each stream's first change of who can watch never arrives; with `held`, each new stream is
 *  paused by something newer than this Mac's last Stop, until Set live. */
export function streamMock(command: string, raw: unknown, hang = false, lost = false, held = false): StreamView | StreamView[] | StreamEnded | null {
  const args = raw as { id: string; stream?: string; visibility?: unknown; hide?: unknown };
  if (!args.id) throw new Error("mock: no project");
  const list = streams.get(args.id) ?? [];
  const find = () => {
    const s = list.find((s) => s.id === args.stream);
    if (!s) throw new Error("That live stream has ended.");
    return s;
  };
  switch (command) {
    case "stream_state":
      return list.map((s) => ({ ...s }));
    case "stream_ended":
      return ended.get(args.id) ?? null;
    case "stream_dismiss_ended":
      ended.delete(args.id);
      return null;
    case "stream_create": {
      const visibility = args.visibility === "members" ? "members" : "anyone";
      if (visibility === "anyone" && args.hide === false) throw new Error("A live stream anyone with the link can watch always hides sensitive data.");
      if (list.filter((s) => s.state !== "stopping").length >= 3) throw new Error("This project already has 3 live streams. Stop one to start another.");
      const id = randomHex();
      const s: StreamView = {
        id, project: args.id, url: `https://app.yoke.is/live/${randomHex()}/${id}#t=${randomHex()}${randomHex()}`,
        visibility, visibility_unconfirmed: false, hide: visibility === "anyone", state: held ? "paused" : "live", ...(held && { held: true }), ends_at: Date.now() + 7 * 24 * 3600_000, viewers: 0, other_server: elsewhere,
      };
      streams.set(args.id, [...list, s]);
      ended.delete(args.id);
      return { ...s };
    }
    case "stream_set_visibility": {
      const s = find();
      const visibility = args.visibility === "members" ? "members" : "anyone";
      if (visibility === "anyone" && !s.hide) throw new Error("This live stream was made for project members. To open it to anyone, start a new one.");
      if (lost && !asked.has(s.id)) {
        asked.add(s.id);
        s.visibility_unconfirmed = true;
        throw new Error("Sharing didn't go through. Try again.");
      }
      s.visibility = visibility;
      s.visibility_unconfirmed = false;
      return { ...s };
    }
    case "stream_set_live": {
      const s = find();
      if (s.state === "paused" && s.held) {
        s.state = "live";
        s.held = false;
      }
      return { ...s };
    }
    case "stream_stop": {
      const s = find();
      if (hang) {
        s.state = "stopping";
        s.url = null;
        return { ...s };
      }
      streams.set(args.id, list.filter((x) => x !== s));
      return null;
    }
    default:
      throw new Error(`mock: unknown stream command ${command}`);
  }
}
