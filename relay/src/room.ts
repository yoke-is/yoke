import { DurableObject } from "cloudflare:workers";
import { askedOf, ClerkUnavailable, countsForDomains, domainsSetUp, inviteAddress, knownAddresses, membership, NotItsWord, profile, verifiedAt, verifyPreviewSession, verifyToken, type ClerkEnv, type Person, type Verified } from "./clerk";
import type { Directory } from "./mail";
import { pushAll, type Device, type PushEnv } from "./push";
import { bytesExactly, jsonWithin, pastSignIn } from "./body";
import {
  DEVICE_CHAIN_TABLE, EPOCHS_TABLE, ROOM_KEYS_TABLE, announcement, chainRows, declineRevocation, forgetDomainChains, forgetMemberKeys, hasChain, isDevice, isEpoch, isMember, keyRows, noteChainDomain, putEpoch,
  readChainRows, readEpochs, readKeyRows, writeChainRows, writeKeyRows,
} from "./roomKeys";
import { ProjectLog, eraseLog, Refused, authored, type Answer, type Author, type Event, type LogEnv, type NodeWork, type Page } from "./projectLog";
import type { Lease } from "./leases";
import type { NodeHub } from "./nodes";
import { cleanName, hostsName, personName } from "./text";
import { domainAt, invitedAt } from "./projects";
import { DOMAINS_MAX, sharingDomain } from "./emailDomain";
import { countRoom, countsHours, type HourEnv } from "./hourCounts";
import { webAppForRelay } from "./join";
import { anyStream, changeStream, createStream, endAllStreams, endStream, listStreams, type StreamAnswer } from "./streams";
import { CLOSE, PING, PONG, StreamSockets, type Viewer } from "./streamSocket";
import { senderAddress } from "./senderAddress";
import { readCallAsk } from "../../src/callFormats";
import { CallServer, type CallServerEnv } from "./callServer";
import { Calls, canOf } from "./calls";
import { VIDEO_LINKS_TABLE, VIDEO_MAX, VideoLinks, chunkCount, chunkSize } from "./videoLinks";
import { COMMENT_ID, PAGE_COMMENTS_TABLES, PageComments } from "./pageComments";
export { cleanName };
import {
  LINK_ORIGINS,
  PERSON_SENDS_PER_DAY,
  ROOM_SENDS_PER_DAY,
  ROOM_SENDS_PER_HOUR,
  addressInviteMail,
  inviteMail,
  isEmail,
  linkSecret,
  sendInviteEmail,
  underLimits,
  type InviteEmailEnv,
} from "./inviteEmail";

const LIBRARY_REPLY = "library-reply";
/** One person's sealed message to one other admitted person in the project, the host included. */
const DM = "dm";
/** The host's signed announcement of the room's current key epoch, to one member still sealing under an older one. */
const EPOCH = "epoch";
/** A thread event in a private channel, sealed with that channel's own key, which only its members hold.
 *  Stored and broadcast like `event`: everyone admitted receives it, and the relay can't tell which channel. */
const CHANNEL = "channel";
/** A reply someone posted on a shared item's page, sealed with that link's key, for the host's app to
 *  open and post in the project's chat as theirs. Only the relay writes one, after checking who sent it. */
const SHARE_REPLY = "share-reply";
/** A shared item page's reply id, and the most of its sealed text the relay takes. */
const SHARE_REPLY_ID = /^[A-Za-z0-9_-]{16,32}$/;
const SHARE_REPLY_MAX = 12 * 1024;
// The Library part ID prefix in src-tauri/src/library_room.rs.
const LIBRARY_PREFIX = "lib-";
/** The project API's answer once the log went with its creator's account: gone for everyone, unlike
 *  `not_member` (the log is there, without this caller) or `no_room` (the whole room was deleted). */
export const ERASED = "project_erased";
export const FRAME_TYPES = ["send", "event", "beads", "agents", "registry", "presence", "ack", "yjs", "control", "ask", "notify", LIBRARY_REPLY, DM, EPOCH, CHANNEL, SHARE_REPLY] as const;
export type FrameType = (typeof FRAME_TYPES)[number];
// Everything else (event, beads, agents, ack, ask, notify) is the host's to say.
const GUEST_TYPES: ReadonlySet<string> = new Set(["send", "presence", "yjs", DM]);
// The owner's phone asks the host to act; it never speaks for the host.
const REMOTE_TYPES: ReadonlySet<string> = new Set(["control", "presence"]);
// What only the owner's own devices may see.
const OWNER_TYPES: ReadonlySet<string> = new Set(["send", "member", "control", "ask", "notify", SHARE_REPLY]);

/** What a guest may do in a project room: Owner everything, Team lead (`lead`) a part of that which the
 *  host's app decides, Collaborator add but not delete, Viewer only look. Here a Team lead writes as a
 *  Collaborator does: the Owner-only routes stay the Owner's. */
export const ROOM_ROLES = ["owner", "lead", "collaborator", "viewer"] as const;
export type RoomRole = (typeof ROOM_ROLES)[number];
/** The role of an invite made without one, and of every guest admitted before roles existed. */
export const DEFAULT_ROLE: RoomRole = "collaborator";

/** Owner 4, Team lead 3, Collaborator 2, Viewer 1; a role this relay doesn't know is below them all. */
function power(role: string): number {
  const i = ROOM_ROLES.indexOf(role as RoomRole);
  return i < 0 ? 0 : ROOM_ROLES.length - i;
}

/** A project room is shared with guests; a control room is its creator's alone, for their phone. */
export type RoomKind = "project" | "control";

export const AUTH_TIMEOUT_MS = 5_000;
export const BACKLOG_MAX = 500;
/** `yjs` updates keep their own budget, so a burst of them can't push a guest's `send` out before the host replays it. */
export const YJS_BACKLOG_MAX = 500;
/** Direct messages keep their own budget too, so many of them can't push the host's frames out. */
export const DM_BACKLOG_MAX = 500;
/** A control room's `beads` snapshots: one per project, sealed, so the relay can't tell whose is newer.
 *  The projects share it: 500 changes to one board in a day push a quiet project's out. */
export const BOARDS_BACKLOG_MAX = 500;
/** A frame's backlog class, kept in the `frames.yjs` column: 0 most frames, 1 `yjs`, 2 `dm`, 3 `beads`, 4 `agents`. */
function backlogClass(type: string): number {
  return Math.max(0, ["", "yjs", DM, "beads", "agents"].indexOf(type));
}
/** How many frames each class keeps. A snapshot replaces the one before it, so only the newest is kept,
 *  except a control room's boards. */
const CLASS_CAPS = [BACKLOG_MAX, YJS_BACKLOG_MAX, DM_BACKLOG_MAX, 1, 1];
export const BACKLOG_MS = 24 * 60 * 60 * 1000;
export const INVITE_MS = 7 * 24 * 60 * 60 * 1000;
/** A reusable link never expires; its stored `expires` is this far out so that a relay from before
 *  reusable links, if one is ever redeployed, treats it as a live invite and schedules no impossible alarm. */
export const REUSABLE_EXPIRES_MS = 100 * 365 * 24 * 60 * 60 * 1000;
/** How long the host can make a reusable link last, from now; null keeps it until revoked. */
export const LINK_LASTS_MS: readonly number[] = [60_000, 3_600_000, 86_400_000, 7 * 86_400_000, 30 * 86_400_000, 365 * 86_400_000];
/** A reusable link's stored expiry, `lasts` from `now`, or its far-off one for a link kept until revoked. */
function linkExpires(now: number, lasts: number | null): number {
  return now + (lasts ?? REUSABLE_EXPIRES_MS);
}
/** What the host is told of a reusable link's expiry: null for one kept until revoked. Every chosen
 *  length is under a year, so anything past half the far-off length is such a link. */
function linkExpiry(expires: number, now: number): number | null {
  return expires - now > REUSABLE_EXPIRES_MS / 2 ? null : expires;
}
/** A `lasts` from a request body: undefined when absent, else one of LINK_LASTS_MS or null. */
function readLasts(v: unknown): number | null | undefined | false {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return typeof v === "number" && LINK_LASTS_MS.includes(v) ? v : false;
}
/** An `until` from a request body, the exact time a link made again stops, as this relay gave it for
 *  the link it replaces: undefined when absent, else a time no further off than the longest length. */
function readUntil(v: unknown, now: number): number | undefined | false {
  if (v === undefined) return undefined;
  return Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= now + Math.max(...LINK_LASTS_MS) ? (v as number) : false;
}
/** How long an expired invite is kept, so redeeming it still answers "expired" rather than "unknown". */
export const INVITE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Cleanup waits this long past the first item due, so one wake-up removes a batch rather than one row. */
export const CLEANUP_SLACK_MS = 60 * 60 * 1000;
export const MAX_BODY = 256 * 1024;
/** One batch of an import. */
const IMPORT_BODY = 2 * 1024 * 1024;
/** How long a Clerk membership lookup is trusted before it is asked again. */
export const MEMBER_TTL_MS = 5 * 60 * 1000;
/** When Clerk can't be reached, how soon an open socket's membership is asked again. */
export const RETRY_MS = 30 * 1000;
/** Stored `send` frames a member may have waiting before the host admits them, and key asks at any time. */
export const HELD_MAX = 20;
/** Requests to join that a room holds open at once: more wait until the host answers some. */
export const JOIN_REQUESTS_MAX = 50;
/** How many people who aren't in the project a room remembers Clerk's answer for, in memory. */
const PASSING_MAX = 200;
/** A guest's ask for the room key (src-tauri/src/keywrap.rs): its public key and a MAC, unsealed. The
 *  exact shape, so a Viewer, who may send nothing else this way, has nowhere to put words. */
const KEY_ASK = /^keyask\.k1\.[\w-]{43}\.[\w-]{43}$/;
/** The `from` of frames the relay itself writes. No client can send these. */
export const RELAY = "relay";
/** Push devices a control room keeps. */
export const DEVICES_MAX = 10;
/** The close code every socket gets when the host deletes the room. */
export const CLOSE_DELETED = 4005;

/** Whose frame it counts as when a full backlog gives one up: its `from`, except that one the relay
 *  writes about a member (a join, a leave, a new name or photo) is that member's. */
function senderOf(frame: Frame): string {
  return frame.from === RELAY && frame.member ? frame.member : frame.from ?? "";
}

export interface Frame {
  v: 1;
  seq?: number;
  from: string;
  type: FrameType | "member";
  body: string;
  /** Relay-only destination of the host's ephemeral Library reply, or of a direct message. */
  to?: string;
  /** Which of the owner's devices sent it; stamped by the relay, absent on a guest's frame. */
  device?: "host" | "remote";
  // A `member` frame's plaintext: the relay has no room key, so it can't seal them.
  member?: string;
  name?: string;
  email?: string;
  /** Where their photo is; absent when they have none. */
  photo?: string;
  role?: RoomRole;
  /** On a `member` frame for someone who just redeemed one: the invite they came through. */
  invite?: string;
  /** On a `member` frame: they are already admitted, so the host has no Admit to offer. */
  admitted?: true;
  /** On a `member` frame: they left while waiting for Admit, or were taken out, and are no longer a member. */
  left?: true;
  /** On a `member` frame with `left`: the domain that let them in, where they no longer hold a verified mailbox. */
  left_domain?: string;
  /** On a `member` frame with `left`: the creator closed the domain that let them in, which takes them out as
   *  Remove does, so the host's app changes the room's key as after one. */
  taken_out?: true;
  /** On a `member` frame for someone who just redeemed one: how they came in, so the host's app
   *  needn't guess which kind of invite it was. */
  by?: "link" | "reusable" | "address" | "domain";
  /** On a `member` frame for someone with no name: how they came in, so the host has something to
   *  know them by. */
  joined?: Joined;
}

/** How and when someone first came in. `by` is absent for someone who came in before the room kept it. */
interface Joined { by?: Frame["by"]; domain?: string; at: number }

/** `remote` is the room creator on their phone: same person as the host, but not the host's app. */
type Role = "host" | "remote" | "guest";

// Kept on each socket so it survives hibernation.
interface Attachment {
  deadline: number;
  member?: string;
  role?: Role;
  admitted?: boolean;
  /** A guest's role in the room, from the invite they redeemed. */
  access?: RoomRole;
  since?: number;
  /** When the socket's access token expires (ms). */
  exp?: number;
  /** The Clerk instance the socket signed in with; its rechecks go there. Absent on sockets
   *  opened before it was kept: the first instance. */
  issuer?: string;
  /** The relay closed this socket: whatever its client sends from now on is ignored. */
  closed?: true;
  /** On a socket the relay closed: it was let in until then. Only `countInUse` asks; it gives no access. */
  wasIn?: true;
  /** This guest had HELD_MAX key asks, or HELD_MAX other frames, in the backlog: the seq of the one
   *  whose leaving puts them under the cap. While it is still there, another is refused without
   *  counting the backlog again. */
  heldFull?: { ask?: number; other?: number };
  /** A client of the project's log, which gets its events and none of the room's frames: still being
   *  sent what it missed, up to `since`, or up to date and sent each event as it happens. */
  log?: "behind" | "live";
  /** Someone watching a live stream (./streamSocket.ts). They are no member, so this socket never has
   *  a `member`, and nothing meant for one reaches it. */
  stream?: Viewer;
}

interface RoomEnv extends ClerkEnv, PushEnv, InviteEmailEnv, LogEnv, HourEnv, CallServerEnv {
  AUTH_TIMEOUT_MS?: string;
  NODES?: DurableObjectNamespace<NodeHub>;
  DEPLOY_LOGIN_ORIGIN?: string;
  DIRECTORY: DurableObjectNamespace<Directory>;
  ROOMS: DurableObjectNamespace<Room>;
  /** Where video links' sealed chunks are kept. Without it no video link can be made. */
  VIDEOS?: R2Bucket;
}

/** Invites to an address, one each, until someone Clerk says owns it joins. No link lets anyone use one. */
const ADDRESS_INVITES_TABLE =
  "CREATE TABLE IF NOT EXISTS address_invites (address TEXT PRIMARY KEY, id TEXT NOT NULL, role TEXT NOT NULL, created INTEGER NOT NULL)";
/** Invites to addresses one project may have waiting. */
const ADDRESS_INVITES_MAX = 200;
type AddressInvite = { address: string; id: string; role: RoomRole; created: number };

/** The domains the creator opened the project to: anyone Clerk says holds a mailbox there may join,
 *  at the domain's role. A member let in this way has it in `members.domain`. */
const DOMAINS_TABLE = "CREATE TABLE IF NOT EXISTS domains (domain TEXT PRIMARY KEY, role TEXT NOT NULL, created INTEGER NOT NULL, by TEXT NOT NULL)";
type SharingDomain = { domain: string; role: RoomRole; created: number };

/** Why a project can't get a new Owner. `domain`: the first it is open to. */
export type CantTransfer = { error: "not_browser_made" | "has_links" } | { error: "open_domain"; domain: string };

/** A project as someone in it, or waiting for Admit, sees it in their list. `onServer: false`: the
 *  project is still kept on its creator's Mac, so it can't open from the server yet. */
export interface ListedProject { project: string; name: string | null; role: RoomRole; admitted: boolean; host: string; onServer?: false; membership?: string }

export function randomToken(bytes = 32): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const error = (code: string, status: number) => json({ error: code }, status);
/** The person whose links these are has none of the day's bucket requests left (VIDEO_OPS). */
const videoDayUsed = () => error("video_day_limit", 429);
const streamResponse = (a: StreamAnswer) => a.body ? json(a.body, a.status) : new Response(null, { status: a.status });

type ShareVisibility = "anyone" | "members";
type ItemShare = { visibility: ShareVisibility | null; sealed: string | null; level: ShareLevel | null };
const ITEM_SHARES_TABLE = "CREATE TABLE IF NOT EXISTS item_shares (id TEXT PRIMARY KEY, visibility TEXT, sealed TEXT, preview TEXT, level TEXT, full_sealed TEXT, half TEXT)";
/** The relay's half of a full copy's key: 32 random bytes, base64url. */
const fullHalf = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const shareVisibility = (value: unknown): value is ShareVisibility => value === "anyone" || value === "members";
/** How much the host's Mac hid from an item before sealing it, as it says: the relay never sees the
 *  text, so it takes the Mac's word, and refuses to show a link to anyone with nothing hidden. */
type ShareLevel = "none" | "floor" | "full";
const shareLevel = (value: unknown): value is ShareLevel => value === "none" || value === "floor" || value === "full";
const hidden = (level: ShareLevel | null | undefined) => level === "floor" || level === "full";

/** What a message link's card shows: unlike the item, it is stored in plain text, so the host's Mac
 *  sends only a name and an excerpt, both already cut and redacted. */
export type SharePreview = { name: string; text: string };
export const PREVIEW_NAME_MAX = 80;
export const PREVIEW_TEXT_MAX = 140;
const previewField = (value: unknown, min: number, max: number): value is string => {
  if (typeof value !== "string" || value !== value.trim()) return false;
  const chars = [...value].length;
  // Control and format characters could hide text from the person reading the card.
  return chars >= min && chars <= max && !/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\u2028\u2029]/u.test(value);
};
function sharePreview(body: Record<string, unknown>): SharePreview | null {
  if (Object.keys(body).length !== 2) return null;
  const { name, text } = body;
  return previewField(name, 1, PREVIEW_NAME_MAX) && previewField(text, 1, PREVIEW_TEXT_MAX) ? { name, text } : null;
}

/** A signed-in visitor's ask to join, from a shared item. `invited`: the host sent them an invite
 *  for it; `dismissed`: the host said no, and asking again changes nothing. Neither admits anyone. */
const JOIN_STATUSES = ["open", "dismissed", "invited"] as const;
type JoinStatus = (typeof JOIN_STATUSES)[number];
const JOIN_REQUESTS_TABLE =
  "CREATE TABLE IF NOT EXISTS join_requests (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, photo TEXT, share TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created INTEGER NOT NULL)";

/** People whose own directory may not note this room yet, each with when to try again. Until it does,
 *  deleting their account wouldn't reach what the room keeps of them, which after they are out is
 *  their name in the project log. */
const UNLISTED_TABLE = "CREATE TABLE IF NOT EXISTS unlisted (id TEXT PRIMARY KEY, due INTEGER NOT NULL)";

/** `people.addresses` for someone Clerk says has no verified address. `[]` there says only that the room
 *  never learned which are: an older relay kept that for both. `json_each` reads neither as an address. */
const NONE_VERIFIED = "{}";

/** Always empty: a room that has it keeps nobody's details in `people` but its creator's and members'.
 *  A table, since looking for one on each wake reads no row. */
const UNJOINED_DROPPED_TABLE = "CREATE TABLE IF NOT EXISTS unjoined_dropped (id TEXT PRIMARY KEY)";
/** A relay from before joins had ids, back after a rollback, writes a join of someone already in and
 *  leaves their old id. This runs in storage whichever relay is on, and drops an id the join didn't replace. */
const MEMBERSHIP_TRIGGER = `CREATE TRIGGER IF NOT EXISTS membership_per_join AFTER UPDATE OF invite ON members
  WHEN NEW.membership IS OLD.membership BEGIN UPDATE members SET membership = NULL WHERE id = NEW.id; END`;

/** The unpadded base64url envelope holds a 12-byte nonce, ciphertext and a 16-byte tag. */
function sealedItem(value: unknown): value is string {
  return typeof value === "string" && value.length >= 38 && value.length % 4 !== 1 && !/[^A-Za-z0-9_-]/.test(value);
}

/** A project erased with its creator's account. */
export interface ErasedProject { project: string; name: string | null; people: number }

export class Room extends DurableObject<RoomEnv> {
  private sql: SqlStorage;
  private seq: number;
  /** The room's tables are known to exist: only destroy() removes them. */
  private made = false;
  private pageComments = new PageComments(this.ctx.storage.sql);
  /** Invalidates requests that authenticated before an account erasure started. */
  private commentGeneration = 0;
  private projectLog?: ProjectLog;
  /** Clerk's answers about people on the team who aren't in the project, for MEMBER_TTL_MS. Never stored:
   *  nothing would delete them. Oldest first. */
  private passing = new Map<string, { person: Person; asked: string | undefined; checked: number }>();
  /** Who a domain let in and Clerk's word took out in the last minute, by which instance: `goneSince`
   *  reads it, as nothing of them is stored any more. A question to Clerk is over well before that. */
  private lapsed = new Map<string, { asked: string | undefined; at: number }>();
  /** Whose request to join is being noted (`noteAsked`): another of theirs waits, as it may be dropped. */
  private noting = new Map<string, Promise<boolean>>();
  /** The hour this room last counted itself as in use (`countInUse`). */
  private countedHour = "";
  /** A poke to the members' nodes is due once the write under way is done. */
  private poking = false;
  /** The deletion under way, if any: no project may finish moving here meanwhile. */
  private deleting?: Promise<void>;
  /** How many deletions have started, failed ones too. */
  private deletions = 0;
  private videos = new VideoLinks(
    this.ctx.storage.sql,
    this.env.VIDEOS,
    () => this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(this.meta("owner")!)),
    () => this.meta("kind") === "project",
    this.ctx.id.toString(),
  );
  private calls = new Calls(this.ctx.storage.kv, () => CallServer.from(this.env), {
    tell: (text) => {
      for (const ws of this.ctx.getWebSockets()) if (hearsCalls(ws.deserializeAttachment() as Attachment)) post(ws, text);
    },
    later: (work) => this.ctx.waitUntil(work),
    schedule: () => this.schedule(),
    relayKeys: () => !!this.meta("tasks_on_server"),
  });
  private streams = new StreamSockets({
    sql: this.ctx.storage.sql,
    env: this.env,
    sockets: () => this.ctx.getWebSockets(),
    log: () => (this.meta("kind") === "project" && this.meta("tasks_on_server") && !this.meta("shares_closed") ? this.log : null),
    people: () => this.streamPeople(),
    admitted: (user) => !!this.access(user),
    person: (user, issuer) => this.person(user, issuer),
    gone: () => this.ownerDeleted(),
    schedule: () => this.schedule(),
    checkAgain: (user, now) => this.checkAgain(user, now),
    shut,
    post,
  });

  constructor(ctx: DurableObjectState, env: RoomEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.seq = Number(this.meta("seq") ?? 0);
    this.upgrade();
    this.logMembersOnce();
    this.openBrowserMade();
  }

  /** Brings a room made by an older relay up to this schema: the invite expiry index, the
   *  invites' and members' `role` columns, the invites' `reusable` and `created` columns, the
   *  members' `invite`, `domain`, `came` and `membership` columns and the invite index, the people's `photo`, `issuer` and
   *  `addresses` columns, the `removed` and `domains` tables, the frame backlog, and the key rows and epoch announcements.
   *  Drops the details an older relay kept of people who never joined. */
  private upgrade() {
    // Runs on every wake from hibernation, so each check reads at most one row: a column or table is
    // asked of itself, never of pragma_table_info or sqlite_master, which are read whole.
    if (!this.exists()) return;
    this.sql.exec("CREATE INDEX IF NOT EXISTS invites_by_expiry ON invites (expires)");
    const added: [string, string, string][] = [
      ["invites", "role", `TEXT NOT NULL DEFAULT '${DEFAULT_ROLE}'`],
      ["members", "role", `TEXT NOT NULL DEFAULT '${DEFAULT_ROLE}'`],
      ["invites", "reusable", "INTEGER NOT NULL DEFAULT 0"],
      ["invites", "created", "INTEGER NOT NULL DEFAULT 0"],
      ["members", "invite", "TEXT"],
      ["people", "photo", "TEXT"],
      ["people", "issuer", "TEXT NOT NULL DEFAULT ''"],
      ["people", "addresses", "TEXT NOT NULL DEFAULT '[]'"],
      ["members", "domain", "TEXT"],
      ["members", "came", "TEXT"],
      ["members", "membership", "TEXT"],
    ];
    for (const [t, col, type] of added) {
      if (!this.has(`SELECT ${col} FROM ${t} LIMIT 0`)) this.sql.exec(`ALTER TABLE ${t} ADD COLUMN ${col} ${type}`);
    }
    this.sql.exec("CREATE INDEX IF NOT EXISTS members_by_invite ON members (invite)");
    this.sql.exec(MEMBERSHIP_TRIGGER);
    this.sql.exec("CREATE TABLE IF NOT EXISTS removed (id TEXT PRIMARY KEY)");
    this.sql.exec(ITEM_SHARES_TABLE);
    this.sql.exec(PAGE_COMMENTS_TABLES);
    if (!this.has("SELECT preview FROM item_shares LIMIT 0")) this.sql.exec("ALTER TABLE item_shares ADD COLUMN preview TEXT");
    if (!this.has("SELECT level FROM item_shares LIMIT 0")) this.sql.exec("ALTER TABLE item_shares ADD COLUMN level TEXT");
    if (!this.has("SELECT full_sealed FROM item_shares LIMIT 0")) this.sql.exec("ALTER TABLE item_shares ADD COLUMN full_sealed TEXT");
    if (!this.has("SELECT half FROM item_shares LIMIT 0")) this.sql.exec("ALTER TABLE item_shares ADD COLUMN half TEXT");
    this.sql.exec(VIDEO_LINKS_TABLE);
    this.sql.exec(JOIN_REQUESTS_TABLE);
    this.sql.exec(ROOM_KEYS_TABLE);
    this.sql.exec(EPOCHS_TABLE);
    this.sql.exec(DEVICE_CHAIN_TABLE);
    this.sql.exec(ADDRESS_INVITES_TABLE);
    this.sql.exec(DOMAINS_TABLE);
    this.sql.exec(UNLISTED_TABLE);
    // An older relay kept the details of whoever it asked Clerk about, in the project or not. Once: it
    // reads every person.
    if (!this.has("SELECT 1 FROM unjoined_dropped LIMIT 0")) {
      this.sql.exec("DELETE FROM people WHERE id != (SELECT v FROM meta WHERE k = 'owner') AND id NOT IN (SELECT id FROM members)");
      this.sql.exec(UNJOINED_DROPPED_TABLE);
    }
    const table = this.has("SELECT 1 FROM frames LIMIT 0");
    if (table && !this.has("SELECT yjs FROM frames LIMIT 0")) {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("ALTER TABLE frames ADD COLUMN yjs INTEGER NOT NULL DEFAULT 0");
        this.sql.exec("UPDATE frames SET yjs = 1 WHERE CASE WHEN json_valid(frame) THEN json_extract(frame, '$.type') END = 'yjs'");
        this.sql.exec("CREATE INDEX IF NOT EXISTS frames_by_class ON frames (yjs, seq)");
      });
    }
    if (table) {
      this.initBacklog();
      this.initSenders();
      // Rooms whose counts began before the later classes existed. Counted only then: the count reads
      // every stored frame of those classes.
      if (!this.sql.exec("SELECT 1 FROM frame_counts WHERE yjs = 4").toArray().length) {
        for (const cls of [2, 3, 4]) this.sql.exec("INSERT OR IGNORE INTO frame_counts SELECT ?1, count(*) FROM frames WHERE yjs = ?1", cls);
      }
    }
  }

  /** Whether a statement that names a table or column runs: false when either is missing. */
  private has(query: string): boolean {
    try {
      this.sql.exec(query);
      return true;
    } catch (e) {
      if (e instanceof Error && /no such (?:table|column)/i.test(e.message)) return false;
      throw e;
    }
  }

  /** Keep each class's count through hibernation, expiry, revocations and older workers' writes. */
  private initBacklog() {
    // The counts table and its triggers are made together.
    if (this.has("SELECT 1 FROM frame_counts LIMIT 0")) return;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`
        CREATE INDEX IF NOT EXISTS frames_by_time ON frames (ts);
        CREATE TABLE IF NOT EXISTS frame_counts (yjs INTEGER PRIMARY KEY, n INTEGER NOT NULL);
        INSERT OR REPLACE INTO frame_counts SELECT 0, count(*) FROM frames WHERE yjs = 0;
        INSERT OR REPLACE INTO frame_counts SELECT 1, count(*) FROM frames WHERE yjs = 1;
        INSERT OR REPLACE INTO frame_counts SELECT 2, count(*) FROM frames WHERE yjs = 2;
        INSERT OR REPLACE INTO frame_counts SELECT 3, count(*) FROM frames WHERE yjs = 3;
        INSERT OR REPLACE INTO frame_counts SELECT 4, count(*) FROM frames WHERE yjs = 4;
        CREATE TRIGGER frames_count_insert AFTER INSERT ON frames BEGIN
          UPDATE frame_counts SET n = n + 1 WHERE yjs = new.yjs;
        END;
        CREATE TRIGGER frames_count_delete AFTER DELETE ON frames BEGIN
          UPDATE frame_counts SET n = n - 1 WHERE yjs = old.yjs;
        END;
      `);
    });
  }

  /** Counts each member's frames in each class, so a full class gives up a frame of whoever holds the
   *  most of it. `sender` is [`senderOf`] the frame, readable without parsing it. */
  private initSenders() {
    if (this.has("SELECT sender FROM frames LIMIT 0") && this.has("SELECT 1 FROM sender_counts LIMIT 0")) return;
    this.ctx.storage.transactionSync(() => {
      if (!this.has("SELECT sender FROM frames LIMIT 0")) {
        this.sql.exec("ALTER TABLE frames ADD COLUMN sender TEXT NOT NULL DEFAULT ''");
        // As `senderOf` reads a frame.
        this.sql.exec(
          `UPDATE frames SET sender = coalesce(CASE WHEN json_valid(frame) THEN CASE WHEN json_extract(frame, '$.from') = '${RELAY}'
             THEN coalesce(json_extract(frame, '$.member'), '${RELAY}') ELSE json_extract(frame, '$.from') END END, '')`,
        );
      }
      this.sql.exec(`
        CREATE INDEX IF NOT EXISTS frames_by_sender ON frames (yjs, sender, seq);
        DROP TABLE IF EXISTS sender_counts;
        CREATE TABLE sender_counts (yjs INTEGER NOT NULL, sender TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (yjs, sender));
        CREATE INDEX IF NOT EXISTS sender_counts_by_n ON sender_counts (yjs, n);
        INSERT INTO sender_counts SELECT yjs, sender, count(*) FROM frames GROUP BY yjs, sender;
        CREATE TRIGGER IF NOT EXISTS frames_sender_insert AFTER INSERT ON frames BEGIN
          INSERT INTO sender_counts VALUES (new.yjs, new.sender, 1) ON CONFLICT DO UPDATE SET n = n + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS frames_sender_delete AFTER DELETE ON frames BEGIN
          UPDATE sender_counts SET n = n - 1 WHERE yjs = old.yjs AND sender = old.sender;
          DELETE FROM sender_counts WHERE yjs = old.yjs AND sender = old.sender AND n = 0;
        END;
        CREATE TRIGGER IF NOT EXISTS frames_sender_update AFTER UPDATE OF yjs, sender ON frames BEGIN
          UPDATE sender_counts SET n = n - 1 WHERE yjs = old.yjs AND sender = old.sender;
          DELETE FROM sender_counts WHERE yjs = old.yjs AND sender = old.sender AND n = 0;
          INSERT INTO sender_counts VALUES (new.yjs, new.sender, 1) ON CONFLICT DO UPDATE SET n = n + 1;
        END;
      `);
    });
  }

  // A probe for a room that doesn't exist must not create storage, so the schema is made only by init().
  private exists(): boolean {
    // Asked of the table itself, which reads no row: sqlite_master is scanned whole, and meta() asks
    // this on every call.
    if (this.made) return true;
    return (this.made = this.has("SELECT 1 FROM meta LIMIT 0"));
  }

  private meta(k: string): string | undefined {
    if (!this.exists()) return undefined;
    return this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v;
  }

  private setMeta(k: string, v: string) {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }

  /** Called once by the Worker when it creates the room for `owner`, a member of `org`. False if the room already exists. */
  async init(org: string, owner: string, person: Person, kind: RoomKind, room: string, projectGuests = false): Promise<boolean> {
    if (this.meta("owner") || (projectGuests && kind !== "project")) return false;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL DEFAULT '${DEFAULT_ROLE}', reusable INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS invites_by_expiry ON invites (expires);
      CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, admitted INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, role TEXT NOT NULL DEFAULT '${DEFAULT_ROLE}', invite TEXT, domain TEXT, came TEXT, membership TEXT);
      CREATE INDEX IF NOT EXISTS members_by_invite ON members (invite);
      ${MEMBERSHIP_TRIGGER};
      CREATE TABLE IF NOT EXISTS removed (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, checked INTEGER NOT NULL, photo TEXT, issuer TEXT NOT NULL DEFAULT '', addresses TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS frames (seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, frame TEXT NOT NULL, yjs INTEGER NOT NULL DEFAULT 0, sender TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS frames_by_class ON frames (yjs, seq);
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL, env TEXT NOT NULL, created INTEGER NOT NULL, seen INTEGER NOT NULL);
      ${ITEM_SHARES_TABLE};
      ${PAGE_COMMENTS_TABLES}
      ${VIDEO_LINKS_TABLE};
      ${JOIN_REQUESTS_TABLE};
      ${ROOM_KEYS_TABLE};
      ${EPOCHS_TABLE};
      ${DEVICE_CHAIN_TABLE};
      ${ADDRESS_INVITES_TABLE};
      ${DOMAINS_TABLE};
      ${UNLISTED_TABLE};
      ${UNJOINED_DROPPED_TABLE};
    `);
    this.initBacklog();
    this.initSenders();
    this.setMeta("kind", kind);
    if (projectGuests) this.setMeta("guest_scope", "project");
    this.setMeta("room", room);
    this.setMeta("org", org);
    this.setMeta("owner", owner);
    this.remember(owner, person);
    return true;
  }

  /** Keeps what Clerk says of `user`, and which instance said it (`asked`, for a refusal). True when
   *  the room knew them by another name or photo. */
  private remember(user: string, p: Person | null, asked?: string): boolean {
    const had = this.sql.exec<{ name: string; photo: string | null }>("SELECT name, photo FROM people WHERE id = ?", user).toArray()[0];
    this.sql.exec(
      `INSERT INTO people (id, role, name, email, checked, photo, issuer, addresses) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, coalesce(?8, '[]'))
       ON CONFLICT (id) DO UPDATE SET role = ?2, name = coalesce(nullif(?3, ''), ?9), email = coalesce(nullif(?4, ''), email), checked = ?5,
         photo = CASE WHEN ?2 = '' THEN photo ELSE ?6 END, issuer = ?7, addresses = coalesce(?8, addresses)`,
      user, p?.role ?? "", personName(p?.name ?? ""), p?.email ?? "", Date.now(), p?.photo ?? null, p?.issuer ?? asked ?? "",
      // Only a project on the server invites addresses, so only it needs them.
      p?.addresses && this.meta("tasks_on_server") ? (p.addresses.length ? JSON.stringify(p.addresses) : NONE_VERIFIED) : null,
      personName(had?.name ?? ""),
    );
    const name = personName(p?.name ?? "") || personName(had?.name ?? "");
    // A name stored before addresses were kept out of it differs from its cleaned self, so the host
    // is told once that it changed, as it has.
    return !!p && !!had && (had.name !== name || had.photo !== (p.photo ?? null));
  }

  /** Tells the host a member's name and photo as they are now, at the role they have. */
  private async announce(user: string) {
    const m = this.sql
      .exec<{ name: string; email: string; photo: string | null; role: RoomRole }>(
        "SELECT p.name, p.email, p.photo, m.role FROM members m JOIN people p USING (id) WHERE m.id = ?", user,
      )
      .toArray()[0];
    // No member: the host itself, or someone removed while Clerk was being asked.
    if (!m) return;
    Object.assign(m, this.joinedNameless(user, m.name));
    const { photo, ...rest } = m;
    this.logName(user);
    this.forward({ v: 1, from: RELAY, type: "member", body: "", member: user, ...rest, name: hostsName(m.name), ...(photo && { photo }), ...(this.isRemoved(user) && { returning: true }) });
    await this.schedule();
  }

  /** For the host alone, about a member with no name: how and when they came in. Empty for anyone
   *  with a name, and never an address. */
  private joinedNameless(member: string, name: string): { joined?: Joined } {
    if (personName(name)) return {};
    const m = this.sql.exec<{ at: number; came: string | null }>("SELECT created AS at, came FROM members WHERE id = ?", member).toArray()[0];
    if (!m) return {};
    const [by, domain] = (m.came ?? "").split(":") as [Frame["by"] | "", string?];
    return { joined: { ...(by && { by }), ...(domain && { domain }), at: m.at } };
  }

  /** Whether someone coming in must first give a name: Clerk has none for them, they aren't in the
   *  project already, and their app said it can ask (`asks_name`). An app that can't would show them
   *  some other reason, so it lets them in as before. */
  private nameNeeded(user: string, person: Person, asks: unknown): boolean {
    return asks === true && !person.name && !this.sql.exec("SELECT 1 FROM members WHERE id = ?", user).toArray().length;
  }

  /** Deploy membership is project-scoped even for legacy organization rooms. `adminsOnly` refuses
   *  every member whose stored role isn't `owner`, which people read as Admin. */
  async canViewDeploy(owner: string, user: string, adminsOnly = false): Promise<boolean> {
    if (this.meta("owner") !== owner || this.meta("kind") !== "project") return false;
    if (user === owner) return true;
    const member = this.sql
      .exec<{ admitted: number; role: RoomRole; issuer: string | null }>("SELECT m.admitted, m.role, p.issuer FROM members m LEFT JOIN people p USING (id) WHERE m.id = ?", user)
      .toArray()[0];
    // A preview session keeps no issuer of its own: the instance that last answered for them here, else the first.
    if (member?.admitted !== 1 || (adminsOnly && member.role !== "owner")) return false;
    try {
      return !!await this.person(user, member.issuer || undefined);
    } catch (e) {
      if (e instanceof NotItsWord) return false;
      throw e;
    }
  }

  /** This project as deleting its creator's account would erase it, or null when the server's log
   *  holds nothing but who joined. `people`: how many others are let in. */
  async erasedWith(owner: string, room: string): Promise<ErasedProject | null> {
    if (!this.exists() || this.meta("owner") !== owner || this.meta("kind") !== "project" || this.meta("shares_closed")) return null;
    // The project's name doesn't count: the creator's app names a project still on a Mac, too.
    if (!this.has("SELECT 1 FROM events LIMIT 0") || !this.sql.exec("SELECT 1 FROM events WHERE kind != 'member' AND NOT (kind = 'project' AND ref = 'name') LIMIT 1").toArray().length) return null;
    const { n } = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM members WHERE admitted = 1 AND id != ?", owner).one();
    return { project: room, name: this.meta("name") ?? null, people: n };
  }

  /** Account deletion of `user`, whose list holds a place for this project. "owner" when it is theirs
   *  already, and their list says so before this answers: the deletion must count it. */
  async endOfferTo(user: string): Promise<"ended" | "owner" | "none"> {
    if (!this.exists() || this.meta("owner") !== user) return "none";
    await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(user)).placeOwned(this.meta("room")!, this.meta("org")!);
    return "owner";
  }

  /** Account deletion of `user`, who joined this room: they are taken out as a removal takes someone
   *  out, and their name leaves the log's member events. What they wrote stays, as the project's
   *  record. Never its creator: their own rooms go by `closeItemShares`. Throws ClerkUnavailable. */
  async forgetJoined(user: string, issuer?: string): Promise<void> {
    this.commentGeneration++;
    await this.forget(user, await this.addressesOf(user, issuer), issuer);
  }

  /** `forgetJoined`, with the addresses the room may not know are theirs. */
  private async forget(user: string, theirs: string[], issuer?: string): Promise<void> {
    // A room with an owner always has its other tables: `init` makes them all in the statement that
    // makes `meta` and sets the owner after, nothing drops `members`, and deleting a room forgets
    // `made`. So a throw from here is a storage failure, which the Worker answers with a retry.
    if (!this.exists() || !this.meta("owner") || this.meta("owner") === user) return;
    this.commentGeneration++;
    this.pageComments.forget(user, askedOf(this.env, issuer) ?? "");
    // Invites waiting for their addresses go even with no membership left, read before the person
    // row that holds those addresses. That row goes before `takeOut`, which would take an account
    // email Clerk never verified for theirs.
    const waiting = this.endInvitesAt([...this.keptAddresses(user), ...theirs]);
    this.sql.exec("DELETE FROM people WHERE id = ?", user);
    const ended = this.takeOut(user, 4003, "revoked");
    // The host's app keeps its own list of who is in: it hears they left, by id, as from `/leave`.
    if (ended) this.forward({ v: 1, from: RELAY, type: "member", body: "", member: user, left: true });
    this.passing.delete(user);
    this.sql.exec("DELETE FROM join_requests WHERE id = ?", user);
    this.sql.exec("DELETE FROM unlisted WHERE id = ?", user);
    if (this.has("SELECT 1 FROM events LIMIT 0")) {
      this.sql.exec("UPDATE events SET data = json_remove(data, '$.name') WHERE kind = 'member' AND ref = ?", user);
    }
    await this.unnote([...waiting, ...(ended ?? [])]);
    if (ended) await this.schedule();
  }

  /** The addresses Clerk verified for someone the room keeps none of, for the invites waiting for them: they aren't in it,
   *  or it knows of no verified one, as Clerk's team list gives none. That email when Clerk no
   *  longer knows them. Clerk is asked only when an invite waits here. Throws ClerkUnavailable. */
  private async addressesOf(user: string, issuer: string | undefined): Promise<string[]> {
    if (!this.exists() || this.sql.exec("SELECT 1 FROM people WHERE id = ? AND addresses NOT IN ('[]', ?)", user, NONE_VERIFIED).toArray().length) return [];
    if (!this.sql.exec("SELECT 1 FROM address_invites LIMIT 1").toArray().length) return [];
    return await knownAddresses(this.env, user, issuer) ?? this.accountEmail(user);
  }

  private eraseRoomKeyData(): void {
    for (const table of ["room_keys", "epochs", "device_chain", "chain_revocations"]) this.sql.exec(`DELETE FROM ${table}`);
    if (this.has("SELECT 1 FROM chain_domains LIMIT 0")) this.sql.exec("DELETE FROM chain_domains");
  }

  /** Account deletion: every item and video `owner` shared from this room stops being readable, and none
   *  can be shared again, as their access token may outlive the account. Throws while a video's chunks
   *  are still to delete, so the deletion is tried again; the alarm keeps at it meanwhile. */
  async closeItemShares(owner: string): Promise<void> {
    if (this.meta("owner") !== owner) return;
    this.commentGeneration++;
    this.ctx.storage.transactionSync(() => {
      this.pageComments.clear();
      this.sql.exec("UPDATE item_shares SET visibility = NULL, sealed = NULL, preview = NULL, level = NULL, full_sealed = NULL, half = NULL");
      this.videos.end(null);
      this.setMeta("shares_closed", "1");
      this.eraseRoomKeyData();
      endAllStreams(this.sql);
      // The project's log goes too: its tasks, chat and requests are plain text, and with its creator
      // gone no one could delete them. Nothing makes it again: every project route refuses from here.
      eraseLog(this.sql);
      // Its name, which the creator's app keeps here for a project still on a Mac too.
      this.sql.exec("DELETE FROM meta WHERE k = 'name'");
    });
    this.projectLog = undefined;
    this.calls.end();
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() as Attachment).log) shut(ws, CLOSE_DELETED, "room deleted");
    }
    this.streams.end();
    if (!await this.endVideos()) throw new Error("some videos are still to delete");
  }

  /** Deletes the chunks of the video links ended here; false when some are left, for the alarm. */
  private async endVideos(): Promise<boolean> {
    const done = await this.videos.sweep(true);
    if (!done) await this.schedule();
    return done;
  }

  /** Whether the owner deleted their account; the first time this room sees it, its shared items close. */
  private async ownerDeleted(): Promise<boolean> {
    const owner = this.meta("owner");
    if (!owner) return false;
    if (this.meta("shares_closed")) {
      // A room closed by older code can still hold its name and key data.
      this.ctx.storage.transactionSync(() => {
        this.eraseRoomKeyData();
        if (this.meta("name") !== undefined) this.sql.exec("DELETE FROM meta WHERE k = 'name'");
      });
      return true;
    }
    if (!await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(owner)).accountDeleted()) {
      // Read again: a deletion that landed while the directory answered counts.
      return !!this.meta("shares_closed");
    }
    await this.closeItemShares(owner);
    return true;
  }

  async deployOrganization(owner: string): Promise<string | null> {
    return this.meta("owner") === owner && this.meta("kind") === "project" ? this.meta("org") ?? null : null;
  }

  /** The user's membership of the room's org: cached for MEMBER_TTL_MS, else asked of Clerk. Every file
   *  of a Permissioned preview is checked here, too often to ask each time. Cached per Clerk instance,
   *  whose user ids are its own. `fresh` asks Clerk whatever the cache holds. Throws ClerkUnavailable.
   *  Only the creator and members are stored: account deletion visits the rooms a person joined, so
   *  nothing would delete what was stored of anyone else. */
  private async person(user: string, issuer: string | undefined, fresh = false): Promise<Person | null> {
    const guest = user !== this.meta("owner") && this.meta("guest_scope") === "project";
    const gone = () => guest && !this.sql.exec("SELECT id FROM members WHERE id = ?", user).toArray().length;
    if (gone()) return null;
    const row = this.sql
      .exec<{ role: string; name: string; email: string; photo: string | null; checked: number; issuer: string }>("SELECT role, name, email, photo, checked, issuer FROM people WHERE id = ?", user)
      .toArray()[0];
    const asked = askedOf(this.env, issuer);
    if (!fresh && row?.role && row.issuer === asked && row.checked > Date.now() - MEMBER_TTL_MS) return { ...row, name: personName(row.name) };
    const passed = this.passing.get(user);
    if (!fresh && !row && passed && passed.asked === asked && passed.checked > Date.now() - MEMBER_TTL_MS) return passed.person;
    const began = Date.now();
    const p = guest ? await profile(this.env, user, issuer) : await membership(this.env, this.meta("org")!, user, issuer);
    // Read again: a guest who left or was removed while Clerk answered must not be written back.
    if (gone()) return null;
    // Let in by a domain: only while they still hold a mailbox there. Clerk unreachable throws, and they
    // stay. So they do when the instance asked can't say: one that doesn't count for domains, or not the
    // one that knew them here.
    const via = this.sql.exec<{ domain: string | null }>("SELECT domain FROM members WHERE id = ?", user).toArray()[0]?.domain;
    if (via && !(guest ? p?.domains?.includes(via) : await verifiedAt(this.env, user, issuer, via))) {
      if (gone()) return null;
      if (!countsForDomains(this.env, issuer) || row?.issuer !== asked) throw new NotItsWord("another instance's word on a domain");
      const now = Date.now();
      for (const [id, { at }] of this.lapsed) if (at < now - 60_000) this.lapsed.delete(id);
      this.lapsed.set(user, { asked, at: now });
      await this.leftDomain(user, via);
      return null;
    }
    if (this.goneSince(user, asked, began)) return null;
    // Read after Clerk, so someone who left meanwhile isn't written back.
    this.passing.delete(user);
    if (user !== this.meta("owner") && !this.sql.exec("SELECT 1 FROM members WHERE id = ?", user).toArray().length) {
      // Not without a name: they may be giving one now, to try again.
      if (p?.name) this.passing.set(user, { person: p, asked, checked: Date.now() });
      if (this.passing.size > PASSING_MAX) this.passing.delete(this.passing.keys().next().value!);
      return p;
    }
    // A refusal keeps its instance too, so the next preview check asks the same one.
    if (this.remember(user, p, asked)) await this.announce(user);
    // Out of the team, or gone from Clerk: their membership here stays, but a pass they hold must not.
    // Only the instance that knew them here can say so.
    if (!p && row?.issuer === asked) this.calls.role(user, null);
    return p;
  }

  /** Whether the instance `asked` said after `began` that `user` is gone, or out of the domain that let them in. Two questions about one person can
   *  overlap, and the one asked first can be answered last: its yes must not bring them back. */
  private goneSince(user: string, asked: string | undefined, began: number): boolean {
    const lapsed = this.lapsed.get(user);
    if (lapsed && lapsed.asked === asked && lapsed.at > began) return true;
    return this.sql.exec("SELECT 1 FROM people WHERE id = ? AND role = '' AND issuer = ? AND checked > ?", user, asked ?? "", began).toArray().length > 0;
  }

  /** The verified user behind a request's bearer token, if they are a current member of the room's org. */
  private async caller(request: Request, fresh = false): Promise<{ user: string; person: Person } | Response> {
    const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const token = await verifyToken(bearer, this.env);
    if (!token) return error("unauthorized", 401);
    try {
      const person = await this.person(token.user, token.issuer, fresh);
      return person ? { user: token.user, person } : error("not_member", 403);
    } catch (e) {
      if (e instanceof ClerkUnavailable) return error("identity_unavailable", 503);
      throw e;
    }
  }

  /** `caller`, for someone coming in to an older team's room. Clerk's team list says neither whether
   *  an account may be used nor its username, so until they are let in their account is looked up too:
   *  one Clerk doesn't vouch for is refused, as in a newer project, and one the list has no name for
   *  goes by its username. When it can't be looked up they are told to try again. */
  private async teamCaller(request: Request): Promise<{ user: string; person: Person } | Response> {
    // Coming in asks Clerk now, not the last answer.
    const caller = await this.caller(request, true);
    if (caller instanceof Response || this.admitted(caller.user)) return caller;
    try {
      const found = await profile(this.env, caller.user, caller.person.issuer);
      if (!found) return error("not_member", 403);
      // `addresses` too, so `endInvitesOnceIn` needn't ask for the same account again.
      return { ...caller, person: { ...caller.person, name: caller.person.name || found.name, addresses: found.addresses } };
    } catch (e) {
      if (e instanceof ClerkUnavailable) return error("identity_unavailable", 503);
      throw e;
    }
  }

  private shareMember({ user, issuer }: Verified): boolean {
    const person = this.sql.exec<{ issuer: string }>("SELECT issuer FROM people WHERE id = ?", user).toArray()[0];
    if (!person || (person.issuer || askedOf(this.env, undefined)) !== issuer) return false;
    return this.meta("owner") === user ||
      this.sql.exec("SELECT 1 FROM members WHERE id = ? AND admitted = 1", user).toArray().length > 0;
  }

  /** Who is asking about a shared item, Clerk-checked. A same-origin browser session (the shared
   *  item page's) will do for a read and for a member's reply (`anyMember`), never for the host's
   *  changes to the link. */
  private async shareActor(request: Request, read: boolean, anyMember = false): Promise<Verified | Response> {
    const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const origin = this.env.DEPLOY_LOGIN_ORIGIN;
    const session = (read || anyMember) && origin && new URL(request.url).origin === origin
      ? await verifyPreviewSession(bearer, this.env, origin)
      : null;
    const actor = session ?? await verifyToken(bearer, this.env);
    if (!actor) return error("unauthorized", 401);
    if (this.meta("kind") !== "project") return error("not_found", 404);
    if (!read && !anyMember && actor.user !== this.meta("owner")) return error("host_only", 403);
    if (!this.shareMember(actor)) return error("not_member", 403);
    try {
      if (!await this.person(actor.user, actor.issuer)) return error("not_member", 403);
    } catch (e) {
      if (this.meta("kind") !== "project") return error("not_found", 404);
      if (e instanceof ClerkUnavailable) return error("identity_unavailable", 503);
      throw e;
    }
    return actor;
  }

  private itemShare(id: string): ItemShare | undefined {
    return this.sql.exec<ItemShare>(
      "SELECT visibility, sealed, level FROM item_shares WHERE id = ?", id,
    ).toArray()[0];
  }

  /** Whether this request may read a link that `visibility` says who can open now, null when it is
   *  gone: anyone, or the host and admitted members, checked on every read. `still` asks again, for
   *  a read that waits on something more before it answers. */
  private async linkReader(request: Request, visibility: () => ShareVisibility | null | undefined): Promise<{ member: boolean; still: () => boolean } | Response> {
    const anyone = { member: false, still: () => visibility() === "anyone" };
    const before = visibility();
    if (!before) return error("not_found", 404);
    if (before === "anyone" && !request.headers.has("authorization")) return anyone;
    const actor = await this.shareActor(request, true);
    // A host may revoke the link or remove this member while Clerk answers.
    if (this.meta("kind") !== "project") return error("not_found", 404);
    const current = visibility();
    if (!current) return error("not_found", 404);
    if (!(actor instanceof Response) && this.shareMember(actor)) {
      return { member: true, still: () => anyone.still() || (!!visibility() && this.shareMember(actor)) };
    }
    if (current === "anyone") return anyone;
    return actor instanceof Response ? actor : error("not_member", 403);
  }

  /** Comment authors may be outside the project. Their profile is transient: only the name on a
   *  kept comment is saved, and a Directory reference makes it reachable by account deletion. */
  private async commentAuthor(request: Request): Promise<{ actor: Verified; name: string; member: boolean } | Response> {
    const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const origin = this.env.DEPLOY_LOGIN_ORIGIN;
    const session = origin && new URL(request.url).origin === origin ? await verifyPreviewSession(bearer, this.env, origin) : null;
    const actor = session || await verifyToken(bearer, this.env);
    if (!actor) return error("unauthorized", 401);
    try {
      const person = await profile(this.env, actor.user, actor.issuer);
      if (!person) return error("unauthorized", 401);
      const member = this.meta("kind") === "project" && this.shareMember(actor) && !!await this.person(actor.user, actor.issuer, true);
      return { actor, name: personName(person.name).slice(0, 256), member };
    } catch (e) {
      if (e instanceof ClerkUnavailable) return error("identity_unavailable", 503);
      throw e;
    }
  }

  private commentPage(id: string): boolean {
    return this.meta("kind") === "project" && !this.meta("shares_closed") && !!this.itemShare(id)?.sealed;
  }

  private async sharedComments(request: Request, share: string, sub: string): Promise<Response> {
    const generation = this.commentGeneration;
    if (this.meta("kind") !== "project" || await this.ownerDeleted() || !this.commentPage(share)) return error("not_found", 404);
    if (new URL(request.url).search) return error("bad_comment", 400);
    const method = request.method;
    const block = /^\/blocked\/([A-Za-z0-9_-]{1,256})$/.exec(sub)?.[1];
    const removing = /^\/([A-Za-z0-9_-]{16,32})$/.exec(sub)?.[1];
    const host = sub === "/open" || sub === "/blocked" || !!block;
    if (host) {
      if (!(sub === "/open" && method === "PUT" || sub === "/blocked" && method === "GET" || block && (method === "PUT" || method === "DELETE"))) return error("method_not_allowed", 405);
      const actor = await this.shareActor(request, false);
      if (actor instanceof Response) return actor;
      let open: boolean | undefined;
      if (sub === "/open") {
        const read = await jsonWithin<{ open?: unknown }>(request, 1024);
        if (read instanceof Response) return read;
        const body = read.body;
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.open !== "boolean") return error("bad_comment", 400);
        open = body.open;
      }
      if (block && method === "PUT") {
        // A blocked id is personal data too; erasing that account must reach this room.
        if (!await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(block)).noteAsked(this.meta("room")!)) return error("account_deleted", 409);
      }
      if (!this.commentPage(share) || actor.user !== this.meta("owner")) return error("not_found", 404);
      if (actor.exp <= Date.now()) return error("unauthorized", 401);
      if (generation !== this.commentGeneration) return error("retry", 503);
      if (open !== undefined) {
        this.pageComments.setOpen(share, open);
        return json({ open });
      }
      if (!block) return json({ blocked: this.pageComments.blocks(share) });
      if (!this.pageComments.block(share, block, method === "PUT")) return error("too_many", 429);
      return new Response(null, { status: 204 });
    }
    if (sub && !removing) return error("not_found", 404);
    if (!(sub === "" && (method === "GET" || method === "POST") || removing && method === "DELETE")) return error("method_not_allowed", 405);
    const author = await this.commentAuthor(request);
    if (author instanceof Response) return author;
    const { actor, name, member } = author;
    let body: { id: string; sealed: string } | undefined;
    if (method === "POST") {
      const read = await jsonWithin<{ id?: unknown; sealed?: unknown }>(request, 24 * 1024);
      if (read instanceof Response) return read;
      const b = read.body;
      // The envelope holds ciphertext only. The page client enforces the decrypted comment shape
      // and word limit; this cap also fits 2,000 escaped Unicode characters plus sealing overhead.
      if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).length !== 2 || typeof b.id !== "string" || !COMMENT_ID.test(b.id) || !sealedItem(b.sealed) || b.sealed.length > 16 * 1024 + 64) return error("bad_comment", 400);
      body = { id: b.id, sealed: b.sealed };
      if (!await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(actor.user)).noteAsked(this.meta("room")!)) return error("account_deleted", 409);
    }
    // Every permission used below is read again after the last await. Deletion remains available
    // when the author has been blocked, removed, or the host has closed comments.
    if (!this.commentPage(share)) return error("not_found", 404);
    if (actor.exp <= Date.now()) return error("unauthorized", 401);
    if (generation !== this.commentGeneration) return error("retry", 503);
    this.pageComments.expire(Date.now());
    if (removing) {
      return this.pageComments.remove(share, removing, actor.user, actor.issuer) ? new Response(null, { status: 204 }) : error("not_found", 404);
    }
    const currentMember = member && this.shareMember(actor);
    if (this.itemShare(share)?.visibility !== "anyone" && !currentMember) return error("not_listed", 403);
    const open = this.pageComments.isOpen(share);
    const blocked = this.pageComments.blocked(share, actor.user);
    if (!body) return json({ open, blocked, comments: this.pageComments.own(share, actor.user, actor.issuer) });
    if (!open) return error("comments_off", 409);
    if (blocked) return error("blocked", 403);
    const result = this.ctx.storage.transactionSync(() => this.pageComments.put(share, body.id, actor.user, actor.issuer, name, currentMember ? "viewer" : "link", body.sealed, Date.now()));
    if (result === "id_used") return error(result, 409);
    if (result === "too_many") return error(result, 429);
    await this.schedule();
    return json({ status: "kept" }, result === "new" ? 201 : 200);
  }

  private async hostComments(request: Request, path: string): Promise<Response> {
    if (this.meta("kind") !== "project" || await this.ownerDeleted()) return error("not_found", 404);
    if (path !== "/comments" && path !== "/comments/taken") return error("not_found", 404);
    if (new URL(request.url).search) return error("bad_comment", 400);
    if (!(path === "/comments" && request.method === "GET" || path === "/comments/taken" && request.method === "POST")) return error("method_not_allowed", 405);
    const generation = this.commentGeneration;
    const actor = await this.shareActor(request, false);
    if (actor instanceof Response) return actor;
    let body: { ids: string[]; deleted: string[] } | undefined;
    if (path === "/comments/taken") {
      const read = await jsonWithin<{ ids?: unknown; deleted?: unknown }>(request, 20 * 1024);
      if (read instanceof Response) return read;
      const b = read.body;
      const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 200 && v.every((s) => typeof s === "string" && COMMENT_ID.test(s));
      if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).length !== 2 || !ids(b.ids) || !ids(b.deleted)) return error("bad_comment", 400);
      body = { ids: b.ids, deleted: b.deleted };
    }
    if (this.meta("kind") !== "project" || this.meta("shares_closed") || this.meta("owner") !== actor.user) return error("not_found", 404);
    if (!this.shareMember(actor) || actor.exp <= Date.now()) return error("unauthorized", 401);
    if (generation !== this.commentGeneration) return error("retry", 503);
    this.pageComments.expire(Date.now());
    if (!body) return json(this.pageComments.pending());
    this.ctx.storage.transactionSync(() => this.pageComments.take(body.ids, body.deleted));
    return new Response(null, { status: 204 });
  }

  private async readItemShare(request: Request, id: string): Promise<Response> {
    const live = () => {
      const share = this.itemShare(id);
      return share?.sealed ? share : null;
    };
    const reader = await this.linkReader(request, () => live()?.visibility);
    if (reader instanceof Response) return reader;
    const share = live();
    return share ? json({ sealed: share.sealed, ...(reader.member && { member: true }), ...(this.pageComments.isOpen(id) && { comments: true }) }) : error("not_found", 404);
  }

  private async sharedItem(request: Request, id: string): Promise<Response> {
    if (this.meta("kind") !== "project") return error("not_found", 404);
    const method = request.method;
    if ((method === "GET" || method === "POST") && await this.ownerDeleted()) return error("not_found", 404);
    if (method === "GET") return this.readItemShare(request, id);
    if (method !== "POST" && method !== "PUT" && method !== "PATCH" && method !== "DELETE") return error("method_not_allowed", 405);
    const actor = await this.shareActor(request, false);
    if (actor instanceof Response) return actor;
    const read = method === "DELETE" ? null : await jsonWithin<{ visibility?: unknown; sealed?: unknown; preview?: unknown; level?: unknown }>(request, MAX_BODY);
    if (read instanceof Response) return read;
    // Do all writes without an await. In particular, a late create cannot overwrite a revocation.
    if (this.meta("kind") !== "project" || this.meta("owner") !== actor.user) return error("not_found", 404);
    if (method === "DELETE") {
      this.ctx.storage.transactionSync(() => {
        this.pageComments.revoke(id);
        this.sql.exec(
          "INSERT INTO item_shares (id) VALUES (?) ON CONFLICT (id) DO UPDATE SET visibility = NULL, sealed = NULL, preview = NULL, level = NULL, full_sealed = NULL, half = NULL", id,
        );
      });
      return new Response(null, { status: 204 });
    }
    const body = read?.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) return error("bad_share", 400);
    const { visibility, sealed } = body;
    // An older Mac names no level: it may still share with members, never with anyone.
    const level = body.level ?? null;
    if (level !== null && !shareLevel(level)) return error("bad_share", 400);
    const fields = Object.keys(body).length - (body.level === undefined ? 0 : 1);
    if (method === "PATCH") {
      if (fields !== 1 || body.level !== undefined || !shareVisibility(visibility)) return error("bad_share", 400);
      const current = this.itemShare(id);
      if (!current?.sealed) return error("not_found", 404);
      // The Mac publishes the hidden snapshot first: the members' text never reaches anyone.
      if (visibility === "anyone" && !hidden(current.level)) return error("needs_redaction", 409);
      this.sql.exec("UPDATE item_shares SET visibility = ?, full_sealed = NULL WHERE id = ?", visibility, id);
      return new Response(null, { status: 204 });
    }
    if (!sealedItem(sealed)) return error("bad_share", 400);
    if (method === "PUT") {
      if (fields !== 1) return error("bad_share", 400);
      const current = this.itemShare(id);
      if (!current?.sealed) return error("not_found", 404);
      if (current.visibility === "anyone" && !hidden(level)) return error("needs_redaction", 409);
      // The full copy opens only beside the hidden copy it was sealed with, so it goes with it.
      this.sql.exec("UPDATE item_shares SET sealed = ?, level = ?, full_sealed = NULL WHERE id = ?", sealed, level, id);
      return new Response(null, { status: 204 });
    }
    // A message's link comes with its card preview, in the same request, so it is never live without it.
    const raw = body.preview;
    const preview = raw === undefined ? null
      : raw && typeof raw === "object" && !Array.isArray(raw) ? sharePreview(raw as Record<string, unknown>) : null;
    if (fields !== (raw === undefined ? 2 : 3) || !shareVisibility(visibility) || (raw !== undefined && !preview)) {
      return error("bad_share", 400);
    }
    if (visibility === "anyone" && !hidden(level)) return error("needs_redaction", 409);
    if (this.meta("shares_closed")) return error("not_found", 404);
    const created = this.sql.exec(
      "INSERT OR IGNORE INTO item_shares (id, visibility, sealed, preview, level) VALUES (?, ?, ?, ?, ?)",
      id, visibility, sealed, preview && JSON.stringify(preview), level,
    ).rowsWritten;
    return created ? new Response(null, { status: 201 }) : error("share_id_used", 409);
  }

  /** A video link: the host makes it, uploads its sealed chunks, changes who can open it and revokes
   *  it; whoever may open it reads it once every chunk is here. The relay holds no key to any of it.
   *  `part`: the chunk asked for, or `upload` for the chunks still missing. */
  private async videoLink(request: Request, id: string, part: number | "upload" | null): Promise<Response> {
    if (this.meta("kind") !== "project" || await this.ownerDeleted()) return error("not_found", 404);
    const method = request.method;
    const allowed = part === null ? ["GET", "POST", "PATCH", "DELETE"] : part === "upload" ? ["GET"] : ["GET", "PUT"];
    if (!allowed.includes(method)) return error("method_not_allowed", 405);
    // Without the bucket none can be made or read; one made before can still be revoked.
    if (!this.env.VIDEOS && method !== "DELETE") return error("videos_unavailable", 503);
    if (method === "GET" && part !== "upload") return this.readVideo(request, id, part);
    const actor = await this.shareActor(request, false);
    if (actor instanceof Response) return actor;
    // Asked again after each await: the room may be deleted, or its host's account, meanwhile.
    const closed = () => this.meta("kind") !== "project" || !!this.meta("shares_closed") || !!this.deleting;
    if (method === "DELETE") {
      if (closed()) return error("not_found", 404);
      this.videos.end(id);
      // It can't be read from here. A chunk the bucket won't delete now is tried again by the alarm.
      await this.endVideos();
      return new Response(null, { status: 204 });
    }
    if (typeof part === "number") {
      const taking = () => {
        const video = closed() ? undefined : this.videos.get(id);
        return video && (video.state === "uploading" || video.state === "live") && part < chunkCount(video.bytes) ? video : null;
      };
      let video = taking();
      // A chunk is written once: one sent again after a lost answer is already here.
      if (video && video.have[part] !== "1") {
        // Counted before the chunk is read, so nothing is waited on between `taking` and the bucket.
        if (!await this.videos.count("write")) return videoDayUsed();
        const sealed = await bytesExactly(request, chunkSize(video.bytes, part));
        if (!sealed) return error("bad_chunk", 400);
        video = taking();
        if (video && video.have[part] !== "1") {
          if (!await this.videos.put(id, part, sealed)) return error("not_found", 404);
          await this.schedule();
        }
      }
      return video ? new Response(null, { status: 204 }) : error("not_found", 404);
    }
    if (part === "upload") {
      const video = closed() ? undefined : this.videos.get(id);
      if (!video || (video.state !== "uploading" && video.state !== "live")) return error("not_found", 404);
      return json({ missing: [...video.have].flatMap((held, n) => held === "1" ? [] : [n]) });
    }
    const read = await jsonWithin<{ visibility?: unknown; sealed?: unknown; bytes?: unknown }>(request);
    if (read instanceof Response) return read;
    if (closed()) return error("not_found", 404);
    const body = read.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) return error("bad_video", 400);
    const { visibility, sealed, bytes } = body;
    const fields = Object.keys(body).length;
    if (!shareVisibility(visibility)) return error("bad_video", 400);
    if (method === "PATCH") {
      if (fields !== 1) return error("bad_video", 400);
      const state = this.videos.get(id)?.state;
      if (state !== "uploading" && state !== "live") return error("not_found", 404);
      this.videos.setVisibility(id, visibility);
      return new Response(null, { status: 204 });
    }
    if (fields !== 3 || !sealedItem(sealed) || !Number.isSafeInteger(bytes) || (bytes as number) < 1) return error("bad_video", 400);
    if ((bytes as number) > VIDEO_MAX) return error("video_too_large", 413);
    // Scheduled even when the directory doesn't answer: the alarm gives back what it may have claimed.
    const made = await this.videos.create(id, visibility, sealed, bytes as number).finally(() => this.schedule());
    if (made === "used") return error("share_id_used", 409);
    if (made === "full") return error("video_quota", 403);
    if (made === "day") return videoDayUsed();
    if (made === "ended") return error("not_found", 404);
    return new Response(null, { status: 201 });
  }

  /** What the link's page shows (`part` null) or one sealed chunk, access checked on each. */
  private async readVideo(request: Request, id: string, part: number | null): Promise<Response> {
    const live = () => {
      const video = this.videos.get(id);
      return video?.state === "live" ? video : null;
    };
    const ask = () => this.linkReader(request, () => live()?.visibility);
    const reader = await ask();
    if (reader instanceof Response) return reader;
    const video = live();
    if (!video) return error("not_found", 404);
    if (part === null) {
      this.videos.opened(id);
      return json({ sealed: video.sealed, bytes: video.bytes });
    }
    if (part >= chunkCount(video.bytes)) return error("not_found", 404);
    if (!await this.videos.count(reader.member ? "member" : "anyone")) return videoDayUsed();
    const chunk = await this.videos.read(id, part);
    if (!chunk) return error("not_found", 404);
    // The link may have been narrowed or revoked, or this member removed, while the bucket answered:
    // asked again, the page hears which, and offers a sign-in where one would help.
    const now = reader.still() ? reader : await ask();
    if (now instanceof Response) {
      void chunk.body.cancel().catch(() => {});
      return now;
    }
    return new Response(chunk.body, { headers: { "content-type": "application/octet-stream", "content-length": String(chunk.size) } });
  }

  /** The full copy of a link for anyone that hides sensitive data. Its key is made from the link's
   *  key, which never reaches the relay, and `half`, which only this read gives out: to the host or
   *  an admitted member, checked against the room's members on every read. Only the host writes it,
   *  and a link keeps one half for good. */
  private async fullCopy(request: Request, id: string): Promise<Response> {
    if (this.meta("kind") !== "project" || await this.ownerDeleted()) return error("not_found", 404);
    const method = request.method;
    if (method !== "GET" && method !== "PUT") return error("method_not_allowed", 405);
    const actor = await this.shareActor(request, method === "GET");
    if (actor instanceof Response) return actor;
    const read = method === "PUT" ? await jsonWithin<{ sealed?: unknown; half?: unknown }>(request, MAX_BODY) : null;
    if (read instanceof Response) return read;
    // No await from here: a revoke or a removal made while Clerk answered is seen.
    if (this.meta("kind") !== "project" || !this.shareMember(actor)) return error("not_member", 403);
    const row = this.sql.exec<{ visibility: string | null; sealed: string | null; level: string | null; full_sealed: string | null; half: string | null }>(
      "SELECT visibility, sealed, level, full_sealed, half FROM item_shares WHERE id = ?", id,
    ).toArray()[0];
    if (!row?.sealed || row.visibility !== "anyone" || row.level !== "full") return error("not_found", 404);
    // A PUT got here from the host alone: shareActor answers anyone else host_only.
    if (method === "GET") return row.full_sealed && row.half ? json({ sealed: row.full_sealed, half: row.half }) : error("not_found", 404);
    const body = read?.body;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 2 ||
        !sealedItem(body.sealed) || !fullHalf(body.half)) return error("bad_share", 400);
    if (row.half && row.half !== body.half) return error("half_used", 409);
    this.sql.exec("UPDATE item_shares SET full_sealed = ?, half = ? WHERE id = ?", body.sealed, body.half, id);
    return new Response(null, { status: 204 });
  }

  /** The card preview of live link `id`, for its page; null when it has none or isn't live. */
  async itemSharePreview(id: string): Promise<SharePreview | null> {
    if (this.meta("kind") !== "project") return null;
    const row = this.sql.exec<{ preview: string | null }>(
      "SELECT preview FROM item_shares WHERE id = ? AND sealed IS NOT NULL", id,
    ).toArray()[0];
    if (!row?.preview || await this.ownerDeleted()) return null;
    try {
      const stored: unknown = JSON.parse(row.preview);
      return stored && typeof stored === "object" && !Array.isArray(stored) ? sharePreview(stored as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  /** The host or an admitted member posts a reply from a live share's page. The text is sealed with
   *  the link's key, which the relay never holds; the relay checks who sent it and passes it to the
   *  host's app as a stored frame from them, which the app opens and posts in the project's chat. A
   *  moved project's chat is here instead, so its page sends the words, posted there as theirs. A
   *  Viewer may not post, here as in the room. */
  private async shareReply(request: Request, id: string): Promise<Response> {
    if (request.method !== "POST") return error("method_not_allowed", 405);
    if (this.meta("kind") !== "project" || await this.ownerDeleted() || !this.itemShare(id)?.sealed) return error("not_found", 404);
    const read = await jsonWithin<{ id?: unknown; sealed?: unknown; text?: unknown }>(request);
    if (read instanceof Response) return read;
    const body = read.body;
    const fields = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).length : 0;
    const reply = body?.id, sealed = body?.sealed, words = body?.text;
    const within = (v: unknown): v is string => typeof v === "string" && v.length <= SHARE_REPLY_MAX;
    if (fields !== 2 || typeof reply !== "string" || !SHARE_REPLY_ID.test(reply) ||
        !(within(sealed) ? sealedItem(sealed) : within(words) && words.trim())) {
      return error("bad_reply", 400);
    }
    const actor = await this.shareActor(request, false, true);
    if (actor instanceof Response) return actor;
    // Read again after Clerk: the host may have revoked the link, removed them or made them a Viewer.
    if (this.meta("kind") !== "project" || await this.ownerDeleted() || !this.itemShare(id)?.sealed) return error("not_found", 404);
    if (!this.shareMember(actor)) return error("not_member", 403);
    if (actor.user !== this.meta("owner")) {
      const role = this.sql.exec<{ role: RoomRole }>("SELECT role FROM members WHERE id = ?", actor.user).one().role;
      if (role === "viewer") return error("viewer", 403);
    }
    if (this.meta("tasks_on_server")) {
      if (!within(words)) return error("tasks_on_server", 409);
      const author = { user: actor.user };
      try {
        this.log.once(author, reply, () => this.log.post(author, reply, { text: words }, () => false));
      } catch (e) {
        if (e instanceof Refused) return error(e.code, e.status);
        throw e;
      }
      await this.schedule();
      return json({ status: "posted" }, 201);
    }
    if (!within(sealed)) return error("tasks_not_here", 409);
    // A room only for a project's links, which the host's app never opens, would keep it unread.
    if (!this.meta("host_app")) return error("no_host_app", 409);
    this.forward({ v: 1, from: actor.user, type: SHARE_REPLY, body: JSON.stringify({ share: id, id: reply, sealed }) });
    return json({ status: "sent" }, 202);
  }

  /** A signed-in visitor holding a live share's link asks the host to let them in (POST), or reads
   *  where they stand (GET). It records who asked and nothing else: no member row, no socket, no
   *  item. The host answers by inviting them, so the link itself never lets anyone in. */
  private async askToJoin(request: Request, id: string): Promise<Response> {
    const method = request.method;
    if (method !== "GET" && method !== "POST") return error("method_not_allowed", 405);
    const sent = method === "POST" ? await jsonWithin<{ asks_name?: unknown }>(request) : null;
    if (sent instanceof Response) return sent;
    if (this.meta("kind") !== "project" || await this.ownerDeleted() || !this.itemShare(id)?.sealed) return error("not_found", 404);
    let caller: { user: string; person: Person | null } | Response;
    if (this.meta("guest_scope") === "project") {
      const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
      // The shared item's own page asks with the reader's browser session, pinned to this relay's
      // sign-in origin as on its reads; the app asks with its own sign-in.
      const origin = this.env.DEPLOY_LOGIN_ORIGIN;
      const session = origin && new URL(request.url).origin === origin
        ? await verifyPreviewSession(bearer, this.env, origin)
        : null;
      const token = session ?? await verifyToken(bearer, this.env);
      if (!token) return error("unauthorized", 401);
      try {
        // Reading where they stand needs only who they are: Clerk is asked only to record an ask.
        const person = method === "GET" ? null : await profile(this.env, token.user, token.issuer);
        if (method === "POST" && !person) return error("not_member", 403);
        caller = { user: token.user, person };
      } catch (e) {
        if (e instanceof ClerkUnavailable) return error("identity_unavailable", 503);
        throw e;
      }
    } else caller = await (method === "GET" ? this.caller(request) : this.teamCaller(request));
    if (caller instanceof Response) return caller;
    // Read again after Clerk: the host may have revoked the share or deleted the room meanwhile.
    const { user, person } = caller;
    for (;;) {
      if (this.meta("kind") !== "project" || await this.ownerDeleted() || !this.itemShare(id)?.sealed) return error("not_found", 404);
      const noting = this.noting.get(user);
      if (!noting) break;
      await noting;
    }
    if (user === this.meta("owner")) return error("is_host", 409);
    const member = this.sql.exec<{ admitted: number }>("SELECT admitted FROM members WHERE id = ?", user).toArray()[0];
    if (member) return method === "GET" ? json({ status: member.admitted === 1 ? "member" : "waiting" }) : error("already_member", 409);
    const asked = this.sql.exec("SELECT 1 FROM join_requests WHERE id = ?", user).toArray().length > 0;
    // A dismissed request reads as still asked, so the visitor isn't told the host said no.
    if (method === "GET" || !person) return json({ status: asked ? "requested" : "none" });
    if (!asked) {
      const open = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM join_requests WHERE status = 'open'").one().n;
      if (open >= JOIN_REQUESTS_MAX) return error("requests_full", 429);
    }
    if (this.nameNeeded(user, person, sent?.body?.asks_name)) return error("name_needed", 409);
    // Asking again keeps the request's status and age, so it can't climb back up a dismissed list.
    this.sql.exec(
      `INSERT INTO join_requests (id, name, email, photo, share, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (id) DO UPDATE SET name = ?2, email = ?3, photo = ?4, share = ?5`,
      user, person.name, person.email, person.photo ?? null, id, Date.now(),
    );
    // Without that note, deleting their account would leave the request here. The alarm that runs it
    // out is set in the same step as the row, so a restart while the note is made can't lose it.
    const noting = Promise.all([this.schedule(), this.noteAsked(user)]).then(([, noted]) => noted, () => false);
    this.noting.set(user, noting);
    const noted = await noting;
    // In one step with dropping the request below: another ask of theirs waits for both.
    this.noting.delete(user);
    if (!noted) {
      if (!asked && this.exists()) this.sql.exec("DELETE FROM join_requests WHERE id = ?", user);
      return error("not_recorded", 503);
    }
    return json({ status: "requested" }, asked ? 200 : 201);
  }

  /** The project creator's live streams: list them, make one, change who can watch it, pause or
   *  resume it, or end it. Each change is a `stream` event in the project's log, so its members see it. */
  private async stream(request: Request, id: string | null): Promise<Response> {
    const method = request.method;
    const allowed = id ? ["PUT", "PATCH", "DELETE"] : ["GET"];
    if (!allowed.includes(method)) return error("method_not_allowed", 405);
    if (this.meta("kind") !== "project") return error("not_found", 404);
    if (method !== "DELETE" && await this.ownerDeleted()) return error("not_found", 404);
    const actor = await this.shareActor(request, false);
    if (actor instanceof Response) return actor;
    const read = method === "PUT" || method === "PATCH" ? await jsonWithin<Record<string, unknown>>(request, MAX_BODY) : null;
    if (read instanceof Response) return read;
    // Nothing awaited from here until the write: a stop can't be undone by a late create.
    if (this.meta("kind") !== "project" || this.meta("owner") !== actor.user) return error("not_found", 404);
    const now = Date.now();
    if (!id) return streamResponse(listStreams(this.sql, now, (id) => this.streams.count(id)));
    const author = { user: actor.user };
    // A room erased with its creator's account has no log, and its streams ended with it.
    const logged = (run: () => StreamAnswer) =>
      this.meta("tasks_on_server") && !this.meta("shares_closed") ? this.log.streamChange(author, run) : run();
    if (method === "DELETE") return streamResponse(logged(() => endStream(this.sql, id, now)));
    const body = read?.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) return error("bad_stream", 400);
    if (method === "PUT") {
      if (this.meta("shares_closed")) return error("not_found", 404);
      // A stream is a view the server serves from the project's log: one that hasn't moved has none.
      if (!this.meta("tasks_on_server")) return error("tasks_not_here", 409);
      return streamResponse(logged(() => createStream(this.sql, id, body, now)));
    }
    const answer = logged(() => changeStream(this.sql, id, body, now));
    // A members' stream asks again about who watches it.
    await this.schedule();
    return streamResponse(answer);
  }

  /** Keeps the room's own id, which one made by an early relay didn't: the notes in people's directories
   *  need it. The header could be anyone's; only this room's own name gives its object's id. */
  private keepId(room: string | null) {
    if (room && this.meta("owner") && !this.meta("room") && this.env.ROOMS.idFromName(room).equals(this.ctx.id)) this.setMeta("room", room);
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    this.keepId(request.headers.get("x-yoke-room"));
    const streamPath = /^\/streams\/([0-9a-f]{32})$/.exec(pathname);
    if (streamPath || pathname === "/streams" || pathname.startsWith("/streams/")) {
      const response = streamPath || pathname === "/streams" ? await this.stream(request, streamPath?.[1] ?? null) : error("not_found", 404);
      response.headers.set("cache-control", "no-store");
      return response;
    }
    if (pathname === "/shares" || pathname.startsWith("/shares/")) {
      const comment = /^\/shares\/([0-9a-f]{32})\/comments(\/.*)?$/.exec(pathname);
      if (comment) {
        const response = await this.sharedComments(request, comment[1], comment[2] ?? "");
        response.headers.set("cache-control", "no-store");
        return response;
      }
      const [, id, sub] = /^\/shares\/([0-9a-f]{32})(\/join|\/reply|\/full)?$/.exec(pathname) ?? [];
      const response = !id
        ? error("not_found", 404)
        : sub === "/join" ? await this.askToJoin(request, id)
        : sub === "/full" ? await this.fullCopy(request, id)
        : sub === "/reply" ? await this.shareReply(request, id)
        : await this.sharedItem(request, id);
      response.headers.set("cache-control", "no-store");
      return response;
    }
    if (pathname === "/comments" || pathname.startsWith("/comments/")) {
      const response = await this.hostComments(request, pathname);
      response.headers.set("cache-control", "no-store");
      return response;
    }
    if (pathname.startsWith("/videos/")) {
      const [, id, sub, chunk] = /^\/videos\/([0-9a-f]{32})(\/upload|\/chunks\/(\d{1,3}))?$/.exec(pathname) ?? [];
      const response = id
        ? await this.videoLink(request, id, chunk ? Number(chunk) : sub ? "upload" : null)
        : error("not_found", 404);
      response.headers.set("cache-control", "no-store");
      return response;
    }
    if (!this.meta("owner")) {
      // A client that was away when the room was deleted reconnects here: close its socket the
      // way a delete closes open ones, so it stops retrying. Nothing is stored for the socket.
      if ((pathname === "/ws" || pathname === "/project/ws") && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return refusedSocket(CLOSE_DELETED, "room deleted");
      }
      if (STREAM_WS.test(pathname) && request.headers.get("upgrade")?.toLowerCase() === "websocket") return refusedSocket(CLOSE.ended, "ended");
      return error("no_room", 404);
    }
    const method = request.method;

    if (pathname === "/ws") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return error("upgrade_required", 426);
      return this.accept();
    }
    if (pathname.startsWith("/project/")) {
      const response = await this.project(request, pathname.slice("/project".length));
      if (response.status !== 101) response.headers.set("cache-control", "no-store");
      return response;
    }
    if (pathname === "/redeem" && method === "POST") return this.redeem(request);
    if (pathname === "/leave" && method === "POST") return this.leave(request);
    if (pathname === "/call") {
      const response = method === "POST" ? await this.call(request) : error("method_not_allowed", 405);
      response.headers.set("cache-control", "no-store");
      return response;
    }
    if (pathname === "/profile-changed" && method === "POST") return this.profileChanged(request);
    if (pathname === "/keys" || pathname === "/chain" || pathname === "/epochs" || pathname.startsWith("/epochs/")) return this.keys(request, pathname);

    // Everything below is the host's alone: the room's creator, not any org admin.
    const caller = await this.caller(request);
    if (caller instanceof Response) return caller;
    if (caller.user !== this.meta("owner")) return error("host_only", 403);

    if (pathname === "/" && method === "DELETE") {
      // This room holds the only live copy of a project that moved here, so a Mac that doesn't know
      // that can't erase it.
      if (this.holdsProject() && new URL(request.url).searchParams.get("erase") !== "project") return error("tasks_on_server", 409);
      return this.destroy();
    }
    const control = this.meta("kind") === "control";
    if (pathname === "/devices" || pathname.startsWith("/devices/")) {
      return control ? this.devices(request, pathname) : error("not_control_room", 409);
    }
    if (pathname === "/invites" && method === "POST") {
      if (control) return error("control_room", 409);
      const readBody = await jsonWithin<{ role?: unknown; reusable?: unknown; lasts?: unknown; until?: unknown }>(request);
      if (readBody instanceof Response) return readBody;
      const body = readBody.body;
      const role = body?.role === undefined ? DEFAULT_ROLE : body.role;
      if (!ROOM_ROLES.includes(role as RoomRole)) return error("bad_role", 400);
      const reusable = body?.reusable === undefined ? false : body.reusable;
      if (typeof reusable !== "boolean") return error("bad_reusable", 400);
      // Only a reusable link's length is chosen; a single-use invite lasts a week.
      const lasts = readLasts(body?.lasts);
      if (lasts === false || (!reusable && lasts !== undefined)) return error("bad_lasts", 400);
      const created = Date.now();
      const until = readUntil(body?.until, created);
      if (until === false || (until !== undefined && (!reusable || lasts !== undefined))) return error("bad_until", 400);
      // The link it replaces has run out, so there is nothing to make again.
      if (until !== undefined && until <= created) return error("ended", 409);
      const id = randomHex(8);
      const secret = randomToken();
      const expires = reusable ? (until ?? linkExpires(created, lasts ?? null)) : created + INVITE_MS;
      this.sql.exec(
        "INSERT INTO invites (id, hash, expires, role, reusable, created) VALUES (?, ?, ?, ?, ?, ?)",
        id, await sha256(secret), expires, role, reusable ? 1 : 0, created,
      );
      await this.schedule();
      // So the app knows whether to ask for an email before it has handed over anyone's address.
      const email = !reusable && !!this.env.RESEND_API_KEY;
      return json({ id, secret, expires: reusable ? linkExpiry(expires, created) : expires, role, reusable, created, email }, 201);
    }
    if (pathname === "/invites" && method === "GET") {
      const now = Date.now();
      const invites = this.sql
        .exec<{ id: string; role: RoomRole; created: number; reusable: number; expires: number; used: number; joined: number }>(
          `SELECT i.id, i.role, i.created, i.reusable, i.expires, i.used, (SELECT count(*) FROM members m WHERE m.invite = i.id) joined
           FROM invites i ORDER BY i.created, i.rowid`,
        )
        .toArray()
        .map((r) => ({
          id: r.id,
          role: r.role,
          created: r.created || null,
          reusable: r.reusable === 1,
          expires: r.reusable ? linkExpiry(r.expires, now) : r.expires,
          used: r.used === 1,
          joined: r.joined,
        }));
      // Which invite each current member last joined through, for the host's invite history. Ids
      // only: the host names them from its own member list. Someone who left or was removed is
      // no longer a member, so no longer listed.
      const people = this.sql
        .exec<{ id: string; invite: string }>("SELECT id, invite FROM members WHERE invite IS NOT NULL ORDER BY created")
        .toArray();
      return json({ invites, people });
    }
    if (pathname === "/invite-email" && method === "POST") {
      if (control) return error("control_room", 409);
      return this.inviteEmail(request, caller.user, caller.person);
    }
    let m = pathname.match(/^\/invites\/([0-9a-f]{16})$/);
    if (m && method === "PATCH") {
      // How long a reusable link lasts from now: shorter, longer, until revoked, or again after it ran out.
      const readBody = await jsonWithin<{ lasts?: unknown }>(request);
      if (readBody instanceof Response) return readBody;
      const lasts = readLasts(readBody.body?.lasts);
      if (lasts === false || lasts === undefined) return error("bad_lasts", 400);
      const link = this.sql.exec<{ reusable: number }>("SELECT reusable FROM invites WHERE id = ?", m[1]).toArray()[0];
      if (!link) return error("no_invite", 404);
      if (link.reusable !== 1) return error("not_reusable", 409);
      const now = Date.now();
      const expires = linkExpires(now, lasts);
      this.sql.exec("UPDATE invites SET expires = ? WHERE id = ?", expires, m[1]);
      return json({ id: m[1], expires: linkExpiry(expires, now) });
    }
    if (m && method === "DELETE") {
      const n = this.sql.exec("DELETE FROM invites WHERE id = ?", m[1]).rowsWritten;
      return n ? new Response(null, { status: 204 }) : error("no_invite", 404);
    }
    if (pathname === "/members" && method === "GET") {
      const members = this.sql
        .exec<{ id: string; name: string; email: string; photo: string | null; admitted: number; created: number; role: RoomRole; back: number }>(
          "SELECT m.id, p.name, p.email, p.photo, m.admitted, m.created, m.role, EXISTS (SELECT 1 FROM removed r WHERE r.id = m.id) AS back FROM members m LEFT JOIN people p USING (id) ORDER BY m.created",
        )
        .toArray()
        .map(({ back, ...r }) => ({ ...r, name: hostsName(r.name ?? ""), ...this.joinedNameless(r.id, r.name ?? ""), admitted: r.admitted === 1, returning: back === 1, online: this.sockets(r.id).length > 0 }));
      return json({ members });
    }
    m = pathname.match(/^\/members\/(user_\w+)\/admit$/);
    if (m && method === "POST") return this.admitWaiting(m[1]);
    if (pathname === "/join-requests" && method === "GET") {
      const requests = this.sql
        .exec<{ member: string; name: string; email: string; photo: string | null; share: string; status: JoinStatus; created: number }>(
          "SELECT id AS member, name, email, photo, share, status, created FROM join_requests ORDER BY created, rowid",
        )
        .toArray()
        .map((r) => ({ ...r, name: hostsName(r.name), returning: this.isRemoved(r.member) }));
      return json({ requests });
    }
    m = pathname.match(/^\/join-requests\/(user_\w+)$/);
    if (m && method === "PATCH") {
      const readBody = await jsonWithin<{ status?: unknown }>(request);
      if (readBody instanceof Response) return readBody;
      const status = readBody.body?.status;
      if (!JOIN_STATUSES.includes(status as JoinStatus)) return error("bad_status", 400);
      // Reopening one counts against the cap like a new ask.
      if (status === "open") {
        const { open, was } = this.sql.exec<{ open: number; was: string | null }>(
          "SELECT (SELECT count(*) FROM join_requests WHERE status = 'open') AS open, (SELECT status FROM join_requests WHERE id = ?) AS was", m[1],
        ).one();
        if (was !== null && was !== "open" && open >= JOIN_REQUESTS_MAX) return error("requests_full", 429);
      }
      const n = this.sql.exec("UPDATE join_requests SET status = ? WHERE id = ?", status as string, m[1]).rowsWritten;
      return n ? new Response(null, { status: 204 }) : error("no_request", 404);
    }
    m = pathname.match(/^\/members\/(user_\w+)$/);
    if (m && method === "DELETE") {
      return this.remove(m[1]);
    }
    return error("not_found", 404);
  }

  /** The host removes someone: out until the host admits them again. A reusable link they still hold
   *  lets them back in marked `returning`, and a new invite only lets them wait for that Admit.
   *  Recorded even when they just left, so a leave that lands first doesn't undo the Remove. */
  private async remove(member: string): Promise<Response> {
    this.sql.exec("INSERT OR IGNORE INTO removed (id) VALUES (?)", member);
    // `removed` tells the host's Mac the removal is recorded: a relay from before it wasn't.
    const ended = this.takeOut(member, 4003, "revoked");
    if (!ended) return json({ error: "no_member", removed: true }, 404);
    await this.unnote(ended);
    return new Response(null, { status: 204 });
  }

  /** Ends someone's membership and everything the room held of it, their device chain too unless
   *  `chain` keeps it (a leave). The addresses whose invites it ended, for `unnote`, or null when
   *  they had no membership. */
  private takeOut(member: string, code: number, reason: string, chain: "keep" | "forget" = "forget"): string[] | null {
    const had = this.access(member);
    // The chain here, before the membership check: one kept from a leave still ends at a removal
    // that comes after it.
    if (chain === "forget") forgetMemberKeys(this.sql, member, "forget");
    else noteChainDomain(this.sql, member);
    if (!this.sql.exec("DELETE FROM members WHERE id = ?", member).rowsWritten) return null;
    // An invite still waiting for an address of theirs would let them straight back in from another account.
    const ended = this.endInvitesTo(member);
    this.sql.exec("DELETE FROM people WHERE id = ?", member);
    forgetMemberKeys(this.sql, member);
    // The host's app may not have read yet how they went before.
    this.sql.exec(
      "DELETE FROM frames WHERE json_extract(frame, '$.left') IS NULL AND (json_extract(frame, '$.from') = ?1 OR json_extract(frame, '$.member') = ?1 OR json_extract(frame, '$.to') = ?1)",
      member,
    );
    // Every socket of theirs, including one already closing whose client withholds the close reply.
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() as Attachment).member === member) shut(ws, code, reason);
    }
    this.streams.removed(member);
    this.openLog()?.forget(member);
    this.callRole(member, had);
    this.noteRole(member, had);
    return ended;
  }

  /** Ends every invite waiting for an address of `member`'s: the verified ones the room keeps or, where
   *  it never learned which are, their account email. The addresses whose invites it ended, for `unnote`. */
  private endInvitesTo(member: string): string[] {
    return this.endInvitesAt([...this.keptAddresses(member), ...this.accountEmail(member)]);
  }

  /** The account email the room keeps for `member`, which Clerk may not have verified: only while the
   *  room never learned which addresses are theirs, so none once Clerk said none is verified. */
  private accountEmail(member: string): string[] {
    return this.sql.exec<{ email: string }>("SELECT lower(email) AS email FROM people WHERE id = ? AND addresses = '[]'", member).toArray().map((r) => r.email);
  }

  /** The addresses the room keeps for `member`, each verified when Clerk was asked. */
  private keptAddresses(member: string): string[] {
    return this.sql.exec<{ value: string }>("SELECT value FROM people, json_each(people.addresses) WHERE people.id = ?", member).toArray().map((r) => r.value);
  }

  /** Ends the invites waiting for each of `addresses`, written as `inviteAddress` writes them. The
   *  addresses whose invites it ended, for `unnote`. */
  private endInvitesAt(addresses: readonly string[]): string[] {
    return addresses.filter((address) => this.sql.exec("DELETE FROM address_invites WHERE address = ?", address).rowsWritten);
  }

  /** The creator lets in someone waiting for Admit, whose invites to their addresses then end. */
  private async admitWaiting(member: string): Promise<Response> {
    const waited = this.sql.exec<{ admitted: number }>("SELECT admitted FROM members WHERE id = ?", member).toArray()[0]?.admitted === 0;
    const answer = this.admit(member);
    if (answer.status === 204 && waited) await this.endInvitesOnceIn(member);
    return answer;
  }

  /** Someone just let in: the invites still waiting for any address Clerk calls verified as theirs
   *  end (`profile`'s `addresses`), as when they take one, leave or are removed: also at an address
   *  that couldn't let them in, or the creator would see someone already here as invited. Only a
   *  project on the server invites addresses. Read from Clerk when the request that let them in
   *  didn't: when Clerk can't answer, the invites stay, for the creator to withdraw or for them to
   *  take. */
  private async endInvitesOnceIn(member: string, known?: readonly string[]): Promise<void> {
    if (!this.meta("tasks_on_server")) return;
    let addresses = known;
    if (!addresses) {
      const issuer = this.sql.exec<{ issuer: string }>("SELECT issuer FROM people WHERE id = ?", member).toArray()[0]?.issuer;
      try {
        addresses = (await profile(this.env, member, issuer || undefined))?.addresses ?? [];
      } catch (e) {
        if (e instanceof ClerkUnavailable) return;
        throw e;
      }
    }
    // Taken out while their join was finishing: that ended the invites from before, so one waiting
    // now was sent since.
    if (!this.sql.exec("SELECT 1 FROM members WHERE id = ? AND admitted = 1", member).toArray().length) return;
    await this.unnote(this.endInvitesAt(addresses));
  }

  /** The project's log, made when the project first uses it. */
  private get log(): ProjectLog {
    // Erased with its creator's account, it is never made again, even by a request already under way.
    if (this.meta("shares_closed")) throw new Refused(ERASED, 404);
    return (this.projectLog ??= new ProjectLog(this.ctx.storage, this.env, this.meta("owner")!, (event) => this.tell(event)));
  }

  /** The log of a project that has used it, or undefined: asking must not make one in every room. */
  private openLog(): ProjectLog | undefined {
    return this.projectLog ?? (this.exists() && this.has("SELECT 1 FROM events LIMIT 0") ? this.log : undefined);
  }

  /** What `user` may do in the project now: the creator and invited Owners everything, undefined for
   *  anyone not let in. */
  private access(user: string): RoomRole | undefined {
    const owner = this.meta("owner");
    if (!owner) return undefined;
    if (user === owner) return "owner";
    return this.sql.exec<{ role: RoomRole }>("SELECT role FROM members WHERE id = ? AND admitted = 1", user).toArray()[0]?.role;
  }

  /** A member's request about the project's call. Who asks and as what come from their sign-in and
   *  this room's records alone, checked again after each wait. */
  private async call(request: Request): Promise<Response> {
    if (this.meta("kind") !== "project" || !CallServer.from(this.env)) return error("calls_off", 404);
    const actor = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], this.env);
    if (!actor) return error("unauthorized", 401);
    // Their sign-in may run out during any wait below.
    const over = () => actor.exp <= Date.now();
    // The project may be deleted during one too, its tables with it.
    const member = () => !!this.meta("owner") && !this.deleting && !this.meta("shares_closed") && this.shareMember(actor);
    // An emptied role is Clerk's word that they are gone, though their membership here stays.
    const access = () =>
      !over() && member() && this.sql.exec("SELECT 1 FROM people WHERE id = ? AND role != ''", actor.user).toArray().length ? this.access(actor.user) : undefined;
    const read = await jsonWithin<unknown>(request);
    if (read instanceof Response) return read;
    if (!member()) return error("not_member", 403);
    try {
      if (!await this.person(actor.user, actor.issuer)) return error("not_member", 403);
    } catch (e) {
      if (!member()) return error("not_member", 403);
      if (e instanceof ClerkUnavailable) return error("identity_unavailable", 503);
      throw e;
    }
    const ask = readCallAsk(read.body);
    if (!ask) return error("bad_request", 400);
    // The creator's account may be deleted without this room having been closed yet.
    if (await this.ownerDeleted()) return error("not_member", 403);
    const { status, body } = await this.calls.ask(actor.user, ask, access);
    if (over() && body && "error" in body && body.error === "not_member") return error("unauthorized", 401);
    return body ? json(body, status) : new Response(null, { status });
  }

  /** Tells the log's clients when what `user` may do is no longer what it `was`. */
  private noteRole(user: string, was: RoomRole | undefined) {
    if (this.access(user) !== was) this.logMember(user);
  }

  /** The log keeps each name someone let in has had, for what a live stream must go on hiding. */
  private logName(user: string) {
    if (this.access(user)) this.logMember(user);
  }

  /** Writes what `user` may do and their name to the log, which skips what it already says. The name of
   *  someone who isn't let in is left out: everyone in the project reads the log. */
  private logMember(user: string) {
    const role = this.access(user);
    const person = this.sql.exec<{ name: string }>("SELECT name FROM people WHERE id = ?", user).toArray()[0];
    this.openLog()?.member(user, role ?? null, role && personName(person?.name ?? ""));
  }

  /** Everyone let in but the creator, as the log names them. */
  private letInMembers(): { id: string; role: string; name: string }[] {
    return this.sql.exec<{ id: string; role: string; name: string | null }>("SELECT m.id, m.role, p.name FROM members m LEFT JOIN people p USING (id) WHERE m.admitted = 1 ORDER BY m.created").toArray()
      .map((m) => ({ ...m, name: personName(m.name ?? "") }));
  }

  /** An older relay moved projects here without logging who was let in already. Done as the room wakes,
   *  before anything can change a name the log doesn't have yet. */
  private logMembersOnce() {
    if (this.meta("members_logged") || !this.meta("tasks_on_server") || this.meta("shares_closed")) return;
    this.log.members(this.letInMembers());
    this.setMeta("members_logged", "1");
  }

  /** A project made in the browser lets in whoever its creator invites, as one shared from a Mac does.
   *  Older web apps didn't ask for that, so the room judged everyone invited by the creator's own team.
   *  An older team's project looks the same but for what its Mac left here, and keeps its rule: the app
   *  marks the room whenever it connects (every version that can move a project does), and the tasks it
   *  brings keep their tracker's ids, never this log's `t-` and ten hex digits. */
  private openBrowserMade() {
    if (!this.meta("guest_scope") && this.browserMade()) this.setMeta("guest_scope", "project");
  }

  /** Whether the project is on the server and no Mac ever hosted it, by what a Mac would have left here. */
  private browserMade(): boolean {
    if (!this.meta("tasks_on_server") || this.meta("kind") !== "project" || this.meta("shares_closed")) return false;
    if (this.meta("host_app") || this.meta("registry")) return false;
    return !this.any("tasks WHERE substr(id, 1, 2) != 't-' OR length(id) != 12 OR substr(id, 3) GLOB '*[^0-9a-f]*'");
  }

  private any(from: string, ...args: SqlStorageValue[]): boolean {
    return this.sql.exec(`SELECT 1 FROM ${from} LIMIT 1`, ...args).toArray().length > 0;
  }

  /** Why the project can't get a new Owner, or null when it can. Never waits, so it can be asked in the
   *  step that changes the Owner. Not who may ask for that, nor whether it is being deleted. */
  cantTransfer(): CantTransfer | null {
    // Guests must be judged by their own accounts: `org` then says only where the Owner is looked up.
    if (!this.browserMade() || this.meta("guest_scope") !== "project") return { error: "not_browser_made" };
    // Only Macs write these, and each other member's Mac trusts them by the Owner's own.
    if (["room_keys", "epochs", "device_chain"].some((table) => this.any(table))) return { error: "not_browser_made" };
    const now = Date.now();
    if (
      this.any("invites WHERE expires > ? AND used = 0", now) ||
      this.any("item_shares WHERE visibility IS NOT NULL") || this.videos.any() || anyStream(this.sql, now)
    ) return { error: "has_links" };
    const open = this.sql.exec<{ domain: string }>("SELECT domain FROM domains ORDER BY created, rowid LIMIT 1").toArray()[0];
    return open ? { error: "open_domain", domain: open.domain } : null;
  }

  /** Everyone let in, the creator first. An Owner also sees who waits for Admit, and everyone's email;
   *  the creator alone, how someone with no name came in. */
  private members(user: string, role: RoomRole): unknown[] {
    const host = this.meta("owner")!;
    const owner = role === "owner";
    return this.sql
      .exec<{ id: string; name: string; email: string; photo: string | null; role: RoomRole | null; admitted: number | null }>(
        `SELECT p.id, p.name, p.email, p.photo, m.role, m.admitted FROM people p LEFT JOIN members m USING (id)
         WHERE p.id = ?1 OR m.admitted = 1 OR (?2 AND m.id IS NOT NULL) ORDER BY p.id != ?1, m.created`, host, owner ? 1 : 0,
      )
      .toArray()
      .map((p) => ({
        id: p.id, name: personName(p.name), photo: p.photo, role: p.role ?? "owner", admitted: p.id === host || p.admitted === 1,
        online: this.sockets(p.id).length > 0, ...(owner && { email: p.email }), ...(user === host && this.joinedNameless(p.id, p.name)),
      }));
  }

  /** Everyone let in, for a live stream to show or hide. */
  private streamPeople() {
    const host = this.meta("owner")!;
    const online = new Set(this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN).map((ws) => (ws.deserializeAttachment() as Attachment).member));
    const people = this.sql
      .exec<{ id: string; name: string; photo: string | null; role: RoomRole | null }>(
        "SELECT p.id, p.name, p.photo, m.role FROM people p LEFT JOIN members m USING (id) WHERE p.id = ?1 OR m.admitted = 1 ORDER BY p.id != ?1, m.created", host,
      )
      .toArray()
      .map((p) => ({ id: p.id, name: personName(p.name), photo: p.photo, role: p.role ?? ("owner" as const), online: online.has(p.id) }));
    return { host: people.find((p) => p.id === host) ?? { id: host, name: "" }, members: people, project: this.meta("name") ?? "" };
  }

  /** A live stream's viewer (`/streams/<id>/…`): its socket, or one of its reads. */
  private async watch(request: Request, id: string, path: string): Promise<Response> {
    if (path !== "ws") return this.streams.read(request, id, path);
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return error("upgrade_required", 426);
    const address = senderAddress(request);
    if (!this.streams.hasRoom(address)) return refusedSocket(CLOSE.busy, "busy");
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    return this.accept({ stream: { id, at: "waiting", address, since: 0 } });
  }

  /** The project API (`/api/projects/<id>/…`): every client reads and writes the log here. */
  private async project(request: Request, path: string): Promise<Response> {
    const stream = /^\/streams\/([0-9a-f]{32})\/(.+)$/.exec(path);
    if (stream) return this.watch(request, stream[1], stream[2]);
    if (this.meta("kind") !== "project") return error("not_found", 404);
    // Said apart from a room that is gone or a caller who isn't in it, before any sign-in: a Mac whose
    // account went with this log can't sign in as it, and opens the project's bd again only on this.
    if (await this.ownerDeleted()) return error(ERASED, 404);
    const method = request.method;
    if (path === "/ws") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return error("upgrade_required", 426);
      return this.accept({ log: "behind" });
    }
    if (path === "/join" && method === "POST") return this.join(request);
    const caller = await this.caller(request);
    if (caller instanceof Response) return caller;
    const read = method === "GET" ? null : await jsonWithin<unknown>(request, path === "/import" ? IMPORT_BODY : MAX_BODY);
    if (read instanceof Response) return read;
    const room = request.headers.get("x-yoke-room");
    // The header could be anyone's; only this room's own name gives its id.
    if (room && !this.deleting && !this.meta("listed") && !this.meta("shares_closed") && this.access(caller.user) && this.env.ROOMS.idFromName(room).equals(this.ctx.id)) {
      // Its creator is told what deleting their account erases from their list of rooms, which a
      // room older than that list isn't in. Nothing is written if it can't be listed; a read still
      // goes ahead, unlisted, and the next call tries the list again.
      const deletions = this.deletions;
      try {
        await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(this.meta("owner")!)).noteRoom(room, this.meta("org")!);
        // A deletion that started meanwhile may have taken it off the list again.
        if (deletions === this.deletions) this.setMeta("listed", "1");
      } catch (e) {
        if (method !== "GET") throw e;
        console.error("listing a room failed; its read went ahead unlisted:", e);
      }
    }
    // No await from here on, so a Remove, a new role or the creator's account deletion that landed meanwhile counts.
    if (this.meta("shares_closed")) return error(ERASED, 404);
    const role = this.access(caller.user);
    if (!role) return error("not_member", 403);
    const people = /^\/(invites)(?:\/([0-9a-f]{16}))?$|^\/(members)\/(user_\w+)(\/admit)?$/.exec(path);
    if (people) {
      if (caller.user !== this.meta("owner")) return error("host_only", 403);
      const [, invites, invite, , member, admit] = people;
      if (method === "GET" && invites && !invite) return json({ invites: this.addressInvites().map(({ address, ...i }) => ({ ...i, email: address })) });
      if (method === "POST" && invites && !invite) return this.inviteAddress(caller, read?.body, new URL(request.url).origin);
      if (method === "DELETE" && invite) {
        const ended = this.sql.exec<{ address: string }>("DELETE FROM address_invites WHERE id = ? RETURNING address", invite).toArray();
        if (!ended.length) return error("no_invite", 404);
        await this.unnote(ended.map((r) => r.address));
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && admit) return this.admitWaiting(member);
      if (method === "DELETE" && member && !admit) return this.remove(member);
      return error("not_found", 404);
    }
    const domains = /^\/domains(?:\/([^/]+))?$/.exec(path);
    if (domains) {
      if (caller.user !== this.meta("owner")) return error("host_only", 403);
      const [, named] = domains;
      if (method === "GET" && !named) return json({ domains: this.sharingDomains(), ...(!domainsSetUp(this.env) && { not_set_up: true }) });
      if (method === "POST" && !named) return this.addDomain(caller.user, read?.body);
      if (method === "DELETE" && named) return this.removeDomain(caller.user, decodeURIComponent(named));
      return error("not_found", 404);
    }
    if (path === "/leave" && method === "POST") {
      const refused = this.leaveRefused(caller.user, read?.body);
      if (refused) return refused;
      if (caller.user === this.meta("owner")) return error("is_host", 409);
      // Their chain stays (K7) until a removal, or until they delete their account (`keepsAnyOf`).
      const ended = this.takeOut(caller.user, 4001, "unauthorized", "keep");
      this.forward({ v: 1, from: RELAY, type: "member", body: "", member: caller.user, left: true });
      await this.unnote(ended ?? []);
      await this.schedule();
      return new Response(null, { status: 204 });
    }
    try {
      this.log.expire(Date.now());
      const { status, body } = method === "GET"
        ? this.withFormer(path, this.readProject(path, caller.user, role, new URL(request.url).searchParams))
        : this.writeProject(method, path, caller.user, role, read?.body);
      if (method !== "GET") {
        this.countInUse();
        await this.schedule();
      }
      return json(body, status);
    } catch (e) {
      if (e instanceof Refused) return json({ error: e.code, ...(e.task && { task: e.task }) }, e.status);
      throw e;
    }
  }

  /** Moving a project's tasks here from bd is its creator's alone, and happens once. */
  private mayImport(user: string) {
    if (user !== this.meta("owner")) throw new Refused("host_only", 403);
    if (this.meta("tasks_on_server")) throw new Refused("tasks_on_server", 409);
  }

  /** `GET /members` with who else the log has a name for, so what they wrote can say who wrote it. */
  private withFormer(path: string, answer: Answer): Answer {
    if (path !== "/members") return answer;
    const body = answer.body as { members: { id: string }[] };
    const here = new Set(body.members.map((m) => m.id));
    // The log's oldest events can have an email address for a name.
    const former = this.log.recorded().map((p) => ({ ...p, name: personName(p.name) })).filter((p) => p.name && !here.has(p.id));
    return { ...answer, body: { ...body, former } };
  }

  private readProject(path: string, user: string, role: RoomRole, query: URLSearchParams): Answer {
    const seq = (name: string, fallback: number) => {
      const n = Number(query.get(name) ?? fallback);
      if (!Number.isSafeInteger(n) || n < 0) throw new Refused(`bad_${name}`, 400);
      return n;
    };
    if (path === "/events") return { status: 200, body: this.log.since(user, seq("since", 0)) };
    if (path === "/channels") return { status: 200, body: { channels: this.log.channels(user), seq: this.log.head() } };
    if (path === "/members") return { status: 200, body: { host: this.meta("owner"), members: this.members(user, role), membership: this.membershipOf(user), seq: this.log.head() } };
    if (path === "/requests") return { status: 200, body: { requests: this.log.requests(user), seq: this.log.head() } };
    const channel = /^\/channels\/([\w-]+)\/messages$/.exec(path);
    if (channel) return { status: 200, body: this.log.messages(user, channel[1], seq("before", Number.MAX_SAFE_INTEGER)) };
    if (path === "/import") {
      this.mayImport(user);
      return { status: 200, body: this.log.readImport(seq("after", 0)) };
    }
    if (path === "/tasks") return { status: 200, body: { tasks: this.log.tasks(), comments: this.log.commentCounts(), seq: this.log.head() } };
    if (path === "/memories") return { status: 200, body: { memories: this.log.memories(), seq: this.log.head() } };
    if (path === "/leases") return { status: 200, body: { leases: this.log.leases(), seq: this.log.head() } };
    const task = /^\/tasks\/([\w.-]+)$/.exec(path);
    if (task) return { status: 200, body: this.log.task(task[1]) };
    throw new Refused("not_found", 404);
  }

  private writeProject(method: string, path: string, user: string, role: RoomRole, body: unknown): Answer {
    if (role === "viewer") throw new Refused("viewer", 403);
    const { author, id, fields } = authored(user, body);
    const canWrite = (member: string) => (this.access(member) ?? "viewer") !== "viewer";
    const route = `${method} ${path}`;
    if (route === "POST /import") {
      this.mayImport(user);
      return this.log.once(author, id, () => this.log.stageImport(fields));
    }
    if (route === "POST /import/finish") return this.finishImport(author, id, fields);
    if (route === "POST /messages") return this.log.once(author, id, () => this.log.post(author, id as string, fields, canWrite));
    const message = /^DELETE \/messages\/([\w-]+)$/.exec(route);
    if (message) return this.log.once(author, id, () => this.log.deleteMessage(author, message[1], fields));
    if (route === "POST /requests/stop") return this.log.once(author, id, () => this.log.stopRequests(author, fields));
    const request = /^PATCH \/requests\/([\w-]+)$/.exec(route);
    if (request) return this.log.once(author, id, () => this.log.setRequest(author, request[1], fields));
    if (route === "PATCH /name") {
      if (role !== "owner") throw new Refused("owner_only", 403);
      const name = typeof fields.name === "string" ? cleanName(fields.name) : "";
      if (!name) throw new Refused("bad_name", 400);
      return this.log.once(author, id, () => {
        this.setMeta("name", name);
        return this.log.rename(author, name);
      });
    }
    const channel = /^POST \/channels$|^(?:PATCH|DELETE) \/channels\/([\w-]+)$/.exec(route);
    if (channel) {
      if (role !== "owner") throw new Refused("owner_only", 403);
      const members = this.sql.exec<{ id: string }>("SELECT id FROM members").toArray().map((m) => m.id);
      return this.log.once(author, id, () => method === "DELETE"
        ? this.log.deleteChannel(author, channel[1], fields, members)
        : this.log.setChannel(author, channel[1] ?? null, fields, members));
    }
    const task = /^(POST|PATCH) \/tasks(?:\/([\w.-]+?)(?:\/(comments|stop|allow))?)?$/.exec(route);
    const [, verb, ref, about] = task ?? [];
    const run = route === "POST /memories" ? () => this.log.remember(author, fields)
      : verb === "POST" && !ref ? () => this.log.createTask(author, fields)
      : verb === "POST" && about === "comments" ? () => this.log.comment(author, ref, fields)
      : verb === "POST" && about === "stop" ? () => this.log.stopTask(author, ref, fields)
      : verb === "POST" && about === "allow" ? () => this.log.allowTask(author, ref, fields, canWrite)
      : verb === "PATCH" && ref && !about ? () => this.log.changeTask(author, ref, fields)
      : null;
    if (!run) throw new Refused("not_found", 404);
    if (!this.meta("tasks_on_server")) throw new Refused("tasks_not_here", 409);
    return this.log.once(author, id, run);
  }

  /** The project's tasks are the log's from here. Only now, with the import compared, does the sealed
   *  copy the host's app sent go, and no other is taken. */
  private finishImport(author: Author, id: unknown, fields: Record<string, unknown>): Answer {
    const head = this.log.head();
    const answer = this.log.once(author, id, () => {
      this.mayImport(author.user);
      if (this.deleting) throw new Refused("room_deleting", 409);
      // Those let in before the log was made aren't in it yet, and a name they change is gone from here.
      const done = this.log.finishImport(author, fields, this.letInMembers());
      this.setMeta("tasks_on_server", "1");
      this.openBrowserMade();
      this.sql.exec("DELETE FROM frames WHERE json_extract(frame, '$.type') = 'beads'");
      return done;
    });
    if (this.log.head() === head) return answer;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.log === "live" && att.admitted) this.catchUp(ws, { ...att, since: head });
    }
    // The import's events go out as one batch, so nodes are told once here rather than by tell().
    this.pokeNodes();
    return answer;
  }

  /** The invites to addresses still waiting, newest first. */
  private addressInvites(): AddressInvite[] {
    return this.sql.exec<AddressInvite>("SELECT * FROM address_invites WHERE created > ? ORDER BY created DESC, rowid DESC", Date.now() - INVITE_KEEP_MS).toArray();
  }

  /** Invites whoever owns an address, at a role, replacing an earlier invite to it, and emails them
   *  when the relay can. */
  private async inviteAddress(caller: { user: string; person: Person }, body: unknown, origin: string): Promise<Response> {
    // A member of a project that isn't here would be let in to sealed frames with no key to open them.
    if (!this.meta("tasks_on_server")) return error("tasks_not_here", 409);
    const { email, role = DEFAULT_ROLE } = (body ?? {}) as { email?: unknown; role?: unknown };
    const address = inviteAddress(email);
    if (!address) return error("bad_email", 400);
    if (!ROOM_ROLES.includes(role as RoomRole)) return error("bad_role", 400);
    const invite = { id: randomHex(8), role: role as RoomRole, created: Date.now() };
    let answer: Answer;
    try {
      const { author, id } = authored(caller.user, body);
      // The kept answer leaves the address out, so the project holds it only while the invite waits.
      answer = this.log.once(author, id, () => {
        const waiting = this.addressInvites();
        if (waiting.length >= ADDRESS_INVITES_MAX && !waiting.some((i) => i.address === address)) throw new Refused("too_many_invites", 409);
        this.sql.exec("INSERT OR REPLACE INTO address_invites (address, id, role, created) VALUES (?, ?, ?, ?)", address, invite.id, invite.role, invite.created);
        return { status: 201, body: invite };
      });
    } catch (e) {
      if (e instanceof Refused) return error(e.code, e.status);
      throw e;
    }
    const kept = answer.body as typeof invite;
    // Noted again when sent again: the first time may have failed between keeping the invite and here.
    const waiting = this.addressInvites().find((i) => i.id === kept.id);
    if (waiting) {
      await this.schedule();
      await this.settleNote(waiting.address);
    }
    // What was kept, with no word on the address or the email, which this request can't vouch for.
    if (kept.id !== invite.id) return json(kept, 201);
    const app = webAppForRelay(origin);
    let emailed = false;
    if (app && this.env.RESEND_API_KEY && (await this.countSend(caller.user, invite.created))) {
      const mail = addressInviteMail({ inviter: caller.person.name, project: this.meta("name") ?? "", role: invite.role, to: address, app });
      emailed = (await sendInviteEmail(this.env, { to: address, replyTo: caller.person.email, ...mail })).ok;
    }
    return json({ ...invite, email: address, emailed }, 201);
  }

  /** Someone takes the invite to an address of theirs. Clerk's word that the address is verified is
   *  what lets them in, so there is no Admit to wait for, unless the host removed them before. */
  private async join(request: Request): Promise<Response> {
    const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], this.env);
    if (!token) return error("unauthorized", 401);
    if (token.user === this.meta("owner")) return error("is_host", 409);
    // Who is asking, and which addresses are theirs, is Clerk's word, never the body's.
    const asked = await jsonWithin<{ domain?: unknown; asks_name?: unknown }>(request);
    if (asked instanceof Response) return asked;
    const wanted = asked.body?.domain;
    if (wanted !== undefined && typeof wanted !== "string") return error("bad_domain", 400);
    let person: Person | null;
    let addresses: string[];
    let every: string[];
    let domains: string[];
    const began = Date.now();
    try {
      person = await profile(this.env, token.user, token.issuer);
      addresses = person?.verified ?? [];
      every = person?.addresses ?? [];
      domains = person?.domains ?? [];
      const name = person?.name;
      if (person && this.meta("guest_scope") !== "project") person = await membership(this.env, this.meta("org")!, token.user, token.issuer);
      // A team's list leaves out the username, which may be the only name they have.
      if (person) person = { ...person, name: person.name || name || "", verified: addresses, addresses: every, domains };
    } catch (e) {
      if (e instanceof ClerkUnavailable) return error("identity_unavailable", 503);
      throw e;
    }
    if (!person) return error(wanted !== undefined ? "not_at_domain" : "not_member", 403);
    if (await this.ownerDeleted()) return error("not_invited", 403);
    if (this.goneSince(token.user, askedOf(this.env, token.issuer), began)) return error("not_member", 403);
    // No await from here until they are let in, so a withdrawn invite or a Remove that landed meanwhile counts.
    if (wanted !== undefined) return this.joinDomain(token.user, person, wanted, domains, asked.body?.asks_name);
    const invite = this.addressInvites().find((i) => addresses.includes(i.address));
    if (!invite) return error("not_invited", 403);
    if (this.nameNeeded(token.user, person, asked.body?.asks_name)) return error("name_needed", 409);
    // Every invite to them ends here: an older one left waiting could raise their role later.
    const ended = every.filter((address) => this.sql.exec("DELETE FROM address_invites WHERE address = ?", address).rowsWritten);
    try {
      return await this.letIn(token.user, person, invite, "address");
    } finally {
      await this.unnote(ended);
    }
  }

  /** The domains the project is open to, oldest first, with how many members each let in. */
  private sharingDomains(): (SharingDomain & { joined: number })[] {
    return this.sql.exec<SharingDomain & { joined: number }>(
      "SELECT d.domain, d.role, d.created, (SELECT count(*) FROM members m WHERE m.domain = d.domain) AS joined FROM domains d ORDER BY d.created, d.rowid",
    ).toArray();
  }

  /** The creator opens the project to everyone with a verified mailbox at a domain, at one role. A
   *  domain's role is fixed: changing it is removing the domain and adding it again. */
  private async addDomain(user: string, body: unknown): Promise<Response> {
    // Only a project on the server lets in people without a key; a domain gives none.
    if (!this.meta("tasks_on_server")) return error("tasks_not_here", 409);
    // No one could join through it, and the creator would wait for people who can't come.
    if (!domainsSetUp(this.env)) return error("domains_not_set_up", 409);
    const { domain: typed, role = DEFAULT_ROLE } = (body ?? {}) as { domain?: unknown; role?: unknown };
    if (typeof typed !== "string") return error("bad_domain", 400);
    const checked = sharingDomain(typed);
    if ("error" in checked) return error(checked.error, 400);
    if (!ROOM_ROLES.includes(role as RoomRole)) return error("bad_role", 400);
    const { domain } = checked;
    const had = this.sql.exec<SharingDomain>("SELECT domain, role, created FROM domains WHERE domain = ?", domain).toArray()[0];
    if (had) return had.role === role ? json(had) : error("domain_exists", 409);
    if (this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM domains").one().n >= DOMAINS_MAX) return error("too_many_domains", 409);
    const added: SharingDomain = { domain, role: role as RoomRole, created: Date.now() };
    this.sql.exec("INSERT INTO domains (domain, role, created, by) VALUES (?, ?, ?, ?)", domain, added.role, added.created, user);
    this.log.domain({ user }, domain, added.role);
    await this.settleDomainNote(domain);
    await this.schedule();
    return json(added, 201);
  }

  /** Closes a domain: no one new joins through it, and everyone it let in is taken out as Remove does:
   *  they come back only through the creator's Admit. Those who came another way stay. */
  private async removeDomain(user: string, typed: string): Promise<Response> {
    const checked = sharingDomain(typed);
    const domain = "domain" in checked ? checked.domain : typed;
    if (!this.sql.exec("DELETE FROM domains WHERE domain = ?", domain).rowsWritten) return error("no_domain", 404);
    const through = this.sql.exec<{ id: string }>("SELECT id FROM members WHERE domain = ?", domain).toArray().map((r) => r.id);
    const ended = through.flatMap((member) => {
      this.sql.exec("INSERT OR IGNORE INTO removed (id) VALUES (?)", member);
      const gone = this.takeOut(member, 4003, "revoked");
      // The host's People list drops them, as a leave tells it.
      this.forward({ v: 1, from: RELAY, type: "member", body: "", member, left: true, taken_out: true });
      return gone ?? [];
    });
    forgetDomainChains(this.sql, domain);
    this.log.domain({ user }, domain, null, through.length);
    await this.unnote(ended);
    await this.settleDomainNote(domain);
    await this.schedule();
    return json({ domain, removed: through });
  }

  /** Someone at a domain the project is open to joins: let in at its role with no Admit, unless the
   *  creator removed them before, who waits for it. A member already in keeps their role and how they joined. */
  private async joinDomain(member: string, person: Person, typed: string, domains: string[], asks: unknown): Promise<Response> {
    const checked = sharingDomain(typed);
    const open = "domain" in checked
      ? this.sql.exec<{ role: RoomRole }>("SELECT role FROM domains WHERE domain = ?", checked.domain).toArray()[0]
      : undefined;
    if (!open || !("domain" in checked)) return error("not_invited", 403);
    if (!domains.includes(checked.domain)) return error("not_at_domain", 403);
    const was = this.sql.exec<{ role: RoomRole; admitted: number }>("SELECT role, admitted FROM members WHERE id = ?", member).toArray()[0];
    if (was) {
      const membership = randomHex(16);
      this.sql.exec("UPDATE members SET membership = ? WHERE id = ?", membership, member);
      return json({ member, name: person.name, email: person.email, role: was.role, admitted: was.admitted === 1, membership, already: true });
    }
    if (this.nameNeeded(member, person, asks)) return error("name_needed", 409);
    return this.letIn(member, person, { id: `domain:${checked.domain}`, role: open.role }, "domain", checked.domain);
  }

  /** A member let in by a domain no longer holds a verified mailbox there: out, as a leave takes them,
   *  and the host is told why. */
  private async leftDomain(member: string, domain: string): Promise<void> {
    // Not a removal: they come back with no Admit once the address is verified again, so their
    // chain stays as a leave's does (K7).
    const ended = this.takeOut(member, 4003, "revoked", "keep");
    this.forward({ v: 1, from: RELAY, type: "member", body: "", member, left: true, left_domain: domain });
    await this.unnote(ended ?? []);
    await this.schedule();
  }

  /** The project open to `domain`, as someone with a mailbox there sees it in their list. */
  async domainFor(domain: string): Promise<{ project: string; name: string | null; role: RoomRole; host: string; domain: string } | null> {
    if (!this.exists() || this.meta("kind") !== "project" || !this.meta("tasks_on_server") || (await this.ownerDeleted())) return null;
    const open = this.sql.exec<{ role: RoomRole }>("SELECT role FROM domains WHERE domain = ?", domain).toArray()[0];
    return open ? { project: this.meta("room")!, name: this.meta("name") ?? null, role: open.role, host: this.hostName(), domain } : null;
  }

  /** Makes the domain's note (`domainAt`) say whether the project is open to it, as `settleNote` does for addresses. */
  private async settleDomainNote(domain: string): Promise<void> {
    const box = domainAt(this.env, domain);
    const open = () => this.sql.exec("SELECT 1 FROM domains WHERE domain = ?", domain).toArray().length > 0;
    try {
      let want = open();
      for (let tries = 0; tries < 3; tries++) {
        await (want ? box.noteProject(this.meta("room")!) : box.forgetProject(this.meta("room")!));
        if (open() === want) return;
        want = !want;
      }
    } catch (e) {
      // A note left behind grants nothing, and one missing costs a line in a list, never access.
      console.error("noting a domain's project failed:", e);
    }
  }

  /** This room as its creator's list of rooms shows it: its name and `on_server` while it holds the
   *  only live copy of its project, which a plain delete refuses. Null for any other room. */
  keptOnServer(user: string): { name: string | null; on_server: true } | null {
    return this.meta("owner") === user && this.holdsProject() ? { name: this.meta("name") ?? null, on_server: true } : null;
  }

  /** Once account deletion has erased the log, there is nothing to keep. */
  private holdsProject(): boolean {
    return !!this.meta("tasks_on_server") && !this.meta("shares_closed");
  }

  /** Whether this room holds anything `forgetJoined` would delete for `user`: a device chain, as it does
   *  for someone who left (K7), their membership and details, as it does once its creator's account is gone, or
   *  their name in the log's member events, as it does for anyone who left or was removed. */
  keepsAnyOf(user: string): boolean {
    return this.exists() && (hasChain(this.sql, user)
      || this.pageComments.holds(user)
      || this.sql.exec("SELECT 1 FROM members WHERE id = ?1 UNION ALL SELECT 1 FROM people WHERE id = ?1 LIMIT 1", user).toArray().length > 0
      || (this.has("SELECT 1 FROM events LIMIT 0")
        && this.sql.exec("SELECT 1 FROM events WHERE kind = 'member' AND ref = ? AND json_extract(data, '$.name') IS NOT NULL LIMIT 1", user).toArray().length > 0));
  }

  /** This project in `user`'s list. Why not, when it isn't: they aren't in it, it isn't on the server,
   *  or Clerk couldn't be asked (said in words, as an error's class doesn't outlive the call here). */
  async projectFor(user: string, issuer: string): Promise<ListedProject | "not_member" | "not_here" | "unknown"> {
    const place = () => user === this.meta("owner") ? { role: "owner" as RoomRole, admitted: 1 }
      : this.exists() ? this.sql.exec<{ role: RoomRole; admitted: number }>("SELECT role, admitted FROM members WHERE id = ?", user).toArray()[0] : undefined;
    if (!place() || (await this.ownerDeleted())) return "not_member";
    if (this.meta("kind") !== "project") return "not_here";
    // A room still on a Mac counts once its creator's app has used it or someone is in it: one kept for
    // a project's shared links alone is never connected to and lets no one in. `host_app` and `registry`
    // also mark rooms the host's app used before `host_seen` was recorded.
    if (!this.meta("tasks_on_server") && !this.meta("host_seen") && !this.meta("host_app") && !this.meta("registry") && !this.sql.exec("SELECT 1 FROM members LIMIT 1").toArray().length) return "not_here";
    try {
      if (!(await this.person(user, issuer))) return "not_here";
    } catch (e) {
      if (e instanceof ClerkUnavailable) return "unknown";
      throw e;
    }
    const now = place();
    if (!now) return "not_member";
    return { project: this.meta("room")!, name: this.meta("name") ?? null, role: now.role, admitted: now.admitted === 1, host: this.hostName(), membership: this.membershipOf(user), ...(!this.meta("tasks_on_server") && { onServer: false as const }) };
  }

  /** The invite to `address` waiting here, as whoever owns it sees it. */
  async inviteFor(address: string): Promise<{ project: string; name: string | null; role: RoomRole; host: string } | null> {
    if (!this.exists() || (await this.ownerDeleted())) return null;
    const invite = this.exists() && this.addressInvites().find((i) => i.address === address);
    return invite ? { project: this.meta("room")!, name: this.meta("name") ?? null, role: invite.role, host: this.hostName() } : null;
  }

  private hostName(): string {
    return personName(this.sql.exec<{ name: string }>("SELECT name FROM people WHERE id = ?", this.meta("owner")!).toArray()[0]?.name ?? "");
  }

  /** Makes the note in an address's object (`invitedAt`) say whether an invite to it waits here. Asked
   *  again after each write, as an invite made or ended meanwhile may have been noted out of order. */
  private async settleNote(address: string): Promise<void> {
    const box = invitedAt(this.env, address);
    const waits = () => this.addressInvites().some((i) => i.address === address);
    let want = waits();
    for (let tries = 0; tries < 3; tries++) {
      await (want ? box.noteProject(this.meta("room")!) : box.forgetProject(this.meta("room")!));
      if (waits() === want) return;
      want = !want;
    }
    // Left out of step, it is set right by the next invite or end here, or by a list of the address's.
    console.warn("an address's invite note kept changing; left as it was");
  }

  /** Settles the notes of addresses whose invites ended. A note left behind grants nothing, so a
   *  failure here never fails what ended them. */
  private async unnote(addresses: string[]): Promise<void> {
    await Promise.all(addresses.map(async (address) => {
      try {
        await this.settleNote(address);
      } catch (e) {
        console.error("forgetting an address's invite failed:", e);
      }
    }));
  }

  /** Has the alarm list this room for `member` unless `listFor` does first. Not in a room that doesn't
   *  know its own id: it can't be listed until someone connects. */
  private listLater(member: string) {
    if (this.meta("room")) this.sql.exec("INSERT OR REPLACE INTO unlisted (id, due) VALUES (?, ?)", member, Date.now() + RETRY_MS);
  }

  /** Notes this project in someone's own list. Missing it costs them a line there, never access, and
   *  it is noted again by the alarm, or when they connect if that is sooner. False, taking them out,
   *  when they deleted their account: nothing else would. */
  private async listFor(member: string): Promise<boolean> {
    const room = this.meta("room");
    if (!room) return true;
    // Someone taken out since is only noted for that deletion: it is no longer a project of theirs.
    const isIn = () => this.exists() && this.sql.exec("SELECT 1 FROM members WHERE id = ?", member).toArray().length > 0;
    const wasIn = isIn();
    try {
      const directory = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(member));
      // Only a plain no: a directory still on older code, as a deploy rolls out, answers nothing.
      if (await (wasIn ? directory.noteProject(room) : directory.noteAsked(room)) !== false) {
        // Taken out, or let back in, while it answered: that note is the wrong one. A row in
        // `unlisted` stays until the right one is made.
        if (isIn() !== wasIn) return this.listFor(member);
        // The alarm set for it goes back to what else is due. The room may have been deleted meanwhile.
        if (this.exists() && this.sql.exec("DELETE FROM unlisted WHERE id = ?", member).rowsWritten) await this.schedule();
        return true;
      }
    } catch (e) {
      console.error("listing a project failed:", e);
      this.listLater(member);
      await this.schedule();
      return true;
    }
    // Out even when Clerk can't say what other addresses they have: nothing would try again.
    const issuer = this.sql.exec<{ issuer: string }>("SELECT issuer FROM people WHERE id = ?", member).toArray()[0]?.issuer;
    const theirs = await this.addressesOf(member, issuer || undefined).catch((e) => {
      if (e instanceof ClerkUnavailable) return this.accountEmail(member);
      throw e;
    });
    await this.forget(member, theirs, issuer || undefined);
    return false;
  }

  /** Notes in someone's own directory that this room holds their request to join, for the deletion of
   *  their account. False when it couldn't be noted, or they have deleted it already. */
  private async noteAsked(user: string): Promise<boolean> {
    const room = this.meta("room");
    if (!room) return false;
    try {
      return await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(user)).noteAsked(room);
    } catch (e) {
      console.error("noting a request to join failed:", e);
      return false;
    }
  }

  /** Passes an event to every client of the log that is up to date; the others get it as they catch up. */
  private tell(event: Event) {
    const text = JSON.stringify({ type: "event", ...event });
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.log === "live" && att.admitted && this.log.reader(att.member!)(event)) post(ws, text);
    }
    this.streams.tell(event);
    if (!this.poking) {
      this.poking = true;
      queueMicrotask(() => {
        this.poking = false;
        this.pokeNodes();
      });
    }
  }

  /** The people whose nodes follow this project's log, each with the number of their latest read. */
  private nodeFollowers(): { user: string; gen: number }[] {
    return this.has("SELECT 1 FROM node_subs LIMIT 0") ? this.sql.exec<{ user: string; gen: number }>("SELECT user, gen FROM node_subs").toArray() : [];
  }

  /** Tells each follower's nodes there is something new; they read it with nodeSince. A person
   *  whose nodes no longer follow the project stops being told, unless they read again meanwhile. */
  private pokeNodes(followers = this.nodeFollowers(), room = this.meta("room")) {
    const nodes = this.env.NODES;
    if (!nodes || !room) return;
    for (const { user, gen } of followers) {
      nodes.get(nodes.idFromName(user)).poke(room).then(
        (listening) => void (!listening && this.exists() && this.sql.exec("DELETE FROM node_subs WHERE user = ? AND gen = ?", user, gen)),
        (e) => console.error("node poke failed:", e),
      );
    }
  }

  /** From now on `user`'s nodes are told of changes here, until their hub says none is concerned. */
  private tellNodesOf(user: string) {
    this.sql.exec("CREATE TABLE IF NOT EXISTS node_subs (user TEXT PRIMARY KEY, gen INTEGER NOT NULL)");
    this.sql.exec("INSERT INTO node_subs (user, gen) VALUES (?, 1) ON CONFLICT (user) DO UPDATE SET gen = gen + 1", user);
  }

  /** What `user`, whose node asks, may do here. Refused for anyone no longer let in, or gone from Clerk.
   *  `unread` when the server can't judge them now (the instance that let them in no longer counts
   *  here): the node asks again later, and gets nothing meanwhile. */
  private async nodeRole(user: string): Promise<{ role: RoomRole } | { error: "no_project" | "not_member" | "unread" }> {
    if (this.meta("kind") !== "project" || await this.ownerDeleted()) return { error: "no_project" };
    const last = this.sql.exec<{ role: string; issuer: string }>("SELECT role, issuer FROM people WHERE id = ?", user).toArray()[0];
    let unjudged = false;
    const known = await this.person(user, last?.issuer || undefined).catch((e) => {
      if (e instanceof NotItsWord) return void (unjudged = true);
      // Clerk is unreachable: its last answer stands, so an outage can't keep a Stop from a node.
      if (e instanceof ClerkUnavailable) return last?.role;
      throw e;
    });
    // No await from here on, so a Remove or a deletion that landed meanwhile counts.
    if (this.meta("kind") !== "project" || this.meta("shares_closed")) return { error: "no_project" };
    // Someone removed while Clerk was asked can't be judged either, but is gone all the same.
    if (unjudged) return { error: this.access(user) ? "unread" : "not_member" };
    const role = known ? this.access(user) : undefined;
    return role ? { role } : { error: "not_member" };
  }

  /** A page of the log for `user`'s node, which then follows the project and is poked as it changes,
   *  with the Stops that node hasn't answered. Someone no longer let in is unfollowed. */
  async nodeSince(user: string, since: number, node: string): Promise<{ page: Page; stops: Pick<Lease, "task" | "fence">[] } | { error: string }> {
    const may = await this.nodeRole(user);
    // Someone the server can't judge goes on being told: a node of theirs may have a Stop to answer.
    if ("error" in may && may.error !== "not_member") return may;
    if ("error" in may) {
      if (this.nodeFollowers().length) this.sql.exec("DELETE FROM node_subs WHERE user = ?", user);
      return may;
    }
    this.tellNodesOf(user);
    this.log.expire(Date.now());
    return { page: this.log.since(user, since), stops: this.log.stops({ user, node }) };
  }

  /** What `user`'s `node` says of a task. The hub has checked the node's key. */
  async nodeWork(user: string, node: string, type: NodeWork, id: unknown, fields: Record<string, unknown>): Promise<Answer> {
    const may = await this.nodeRole(user);
    if ("error" in may) return { status: may.error === "no_project" ? 404 : may.error === "unread" ? 503 : 403, body: { error: may.error } };
    try {
      if (!this.meta("tasks_on_server")) throw new Refused("tasks_not_here", 409);
      // How a Stop ended is taken from someone since made a Viewer, or it would show as not stopped for good.
      if (may.role === "viewer" && type !== "stopped") throw new Refused("viewer", 403);
      this.log.expire(Date.now());
      const answer = this.log.nodeWork({ user, node }, type, id, fields);
      if (type === "take" && answer.status === 200) this.tellNodesOf(user);
      await this.schedule();
      return answer;
    } catch (e) {
      if (e instanceof Refused) return { status: e.status, body: { error: e.code } };
      throw e;
    }
  }

  /** Renews what `user`'s `node` holds here. Someone who may no longer work in the project holds nothing. */
  async nodeRenew(user: string, node: string, held: Pick<Lease, "task" | "fence">[]): Promise<{ lost: string[]; stops: Pick<Lease, "task" | "fence">[] }> {
    const may = await this.nodeRole(user);
    const log = "error" in may ? undefined : this.openLog();
    const lost = held.map((h) => h.task);
    if (!log || "error" in may) return { lost, stops: [] };
    return may.role === "viewer" ? { lost, stops: log.stops({ user, node }) } : log.renew({ user, node }, held);
  }

  /** The Stops `user`'s `node`, which doesn't follow the project, hasn't answered, and whether it has
   *  anything left here to be told of. While the server can't judge `user` it may have, so the hub
   *  asks again at the next change. */
  async nodeLeft(user: string, node: string): Promise<{ stops: Pick<Lease, "task" | "fence">[]; holding: boolean }> {
    const may = await this.nodeRole(user);
    if ("error" in may && may.error === "unread") {
      this.tellNodesOf(user);
      return { holding: true, stops: [] };
    }
    const log = "error" in may ? undefined : this.openLog();
    const by = { user, node };
    if (!log?.holding(by)) return { holding: false, stops: [] };
    this.tellNodesOf(user);
    return { holding: true, stops: log.stops(by) };
  }

  /** `user`'s `node` was revoked and will never answer for what it took here. */
  nodeRemoved(user: string, node: string): void {
    if (!this.meta("shares_closed")) this.openLog()?.nodeRemoved({ user, node });
  }

  /** Sends a client of the log a page of what it missed. It asks for the next one when there is more,
   *  so a long history never piles up in memory; after the last it is live. */
  private catchUp(ws: WebSocket, att: Attachment) {
    const { events, seq, more } = this.log.since(att.member!, att.since ?? 0);
    for (const event of events) post(ws, JSON.stringify({ type: "event", ...event }));
    att.since = seq;
    att.log = more ? "behind" : "live";
    ws.serializeAttachment(att);
    post(ws, JSON.stringify({ type: att.log === "live" ? "live" : "more", seq }));
  }

  /** Key rows (`/keys`), device chains (`/chain`) and epoch announcements (`/epochs`, `/epochs/:epoch`)
   *  of a project room, for its host and admitted members. Who may write what is in `roomKeys.ts`. */
  private async keys(request: Request, pathname: string): Promise<Response> {
    if (this.meta("kind") !== "project" || await this.ownerDeleted()) return error("not_found", 404);
    const method = request.method;
    const epochPath = /^\/epochs\/(\d{1,10})$/.exec(pathname);
    const allowed = pathname === "/keys" ? ["GET", "PUT"] : pathname === "/chain" ? ["GET", "PUT", "DELETE"] : pathname === "/epochs" ? ["GET"] : epochPath ? ["PUT"] : null;
    if (!allowed) return error("not_found", 404);
    if (!allowed.includes(method)) return error("method_not_allowed", 405);
    const caller = await this.caller(request);
    if (caller instanceof Response) return caller;
    const read = method === "PUT" || method === "DELETE" ? await jsonWithin<unknown>(request, MAX_BODY) : null;
    if (read instanceof Response) return read;
    if (await this.ownerDeleted()) return error("not_found", 404);
    // Deleted since the caller was checked.
    if (!this.exists()) return error("no_room", 404);
    // No await from here on, so a Remove that landed while Clerk answered or the body was read counts.
    const owner = this.meta("owner");
    const isHost = caller.user === owner;
    const admitted = (id: string) =>
      id === owner || this.sql.exec("SELECT 1 FROM members WHERE id = ? AND admitted = 1", id).toArray().length > 0;
    if (!admitted(caller.user)) return error("not_member", 403);
    const url = new URL(request.url);

    if (pathname === "/epochs") return json({ epochs: readEpochs(this.sql) });
    if (epochPath) {
      if (!isHost) return error("host_only", 403);
      const epoch = Number(epochPath[1]);
      const text = announcement(read?.body);
      if (!isEpoch(epoch) || text === null) return error("bad_epoch", 400);
      const put = putEpoch(this.sql, epoch, text);
      if (put === "created") return new Response(null, { status: 201 });
      if (put === "same") return new Response(null, { status: 204 });
      return error(put === "taken" ? "epoch_taken" : "too_many_epochs", 409);
    }
    if (pathname === "/chain") {
      if (method === "GET") {
        const member = url.searchParams.get("member") ?? undefined;
        if (member !== undefined && !isMember(member)) return error("bad_query", 400);
        // A member reads only their own chain; the host reads any.
        if (!isHost && member !== undefined && member !== caller.user) return error("not_yours", 403);
        return json({ rows: readChainRows(this.sql, isHost ? member : caller.user) });
      }
      if (method === "DELETE") {
        if (!isHost) return error("host_only", 403);
        const declined = declineRevocation(this.sql, read?.body);
        if (declined === null) return error("bad_revocation", 400);
        return declined ? new Response(null, { status: 204 }) : error("no_revocation", 404);
      }
      const rows = chainRows(read?.body);
      if (!rows) return error("bad_rows", 400);
      const written = writeChainRows(this.ctx.storage, caller.user, isHost, rows, admitted);
      if (written === "ok") return new Response(null, { status: 204 });
      if (written === "not_yours") return error("not_yours", 403);
      const why = { not_member: "no_member", no_device: "no_device", row_held: "row_held", revoked: "chain_revoked", too_many: "too_many_rows" } as const;
      return error(why[written], 409);
    }
    if (method === "GET") {
      const member = url.searchParams.get("member") ?? undefined;
      const device = url.searchParams.get("device") ?? undefined;
      if ((member !== undefined && !isMember(member)) || (device !== undefined && !isDevice(device))) return error("bad_query", 400);
      // A member reads only their own devices' rows; the host reads any.
      if (!isHost && member !== undefined && member !== caller.user) return error("not_yours", 403);
      return json({ rows: readKeyRows(this.sql, isHost ? member : caller.user, device) });
    }
    const rows = keyRows(read?.body);
    if (!rows) return error("bad_rows", 400);
    const written = writeKeyRows(this.ctx.storage, caller.user, isHost, rows, admitted);
    if (written === "ok") return new Response(null, { status: 204 });
    if (written === "not_yours") return error("not_yours", 403);
    const why = { not_member: "no_member", no_epoch: "no_epoch", row_held: "row_held", too_many: "too_many_rows" } as const;
    return error(why[written], 409);
  }

  /** Counts an email `user` sends from this room at `now`, unless it is over the room's limits or theirs. */
  private async countSend(user: string, now: number): Promise<boolean> {
    const sends = underLimits(JSON.parse(this.meta("email_sends") ?? "[]") as number[], now, ROOM_SENDS_PER_HOUR, ROOM_SENDS_PER_DAY);
    if (!sends) return false;
    // Counted before the next await, so requests running at once can't all pass the room's limits.
    this.setMeta("email_sends", JSON.stringify([...sends, now]));
    if (await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(user)).countInviteEmail(now, PERSON_SENDS_PER_DAY)) return true;
    const mine = JSON.parse(this.meta("email_sends") ?? "[]") as number[];
    const at = mine.lastIndexOf(now);
    if (at >= 0) mine.splice(at, 1);
    this.setMeta("email_sends", JSON.stringify(mine));
    return false;
  }

  /** Email one of this room's live single-use invite links to one address, through Resend. The
   *  address and the link are used for this send only; the room keeps when it sent, for its limits. */
  private async inviteEmail(request: Request, user: string, person: Person): Promise<Response> {
    if (!this.env.RESEND_API_KEY) return error("email_unavailable", 503);
    const readBody = await jsonWithin<{ to?: unknown; link?: unknown; project?: unknown }>(request);
    if (readBody instanceof Response) return readBody;
    const body = readBody.body;
    const to = typeof body?.to === "string" ? body.to.trim() : "";
    if (!isEmail(to)) return error("bad_email", 400);
    const link = typeof body?.link === "string" ? body.link.trim() : "";
    const origins = [...LINK_ORIGINS, new URL(request.url).origin];
    const secret = linkSecret(link, this.meta("room")!, origins);
    if (!secret) return error("bad_link", 400);
    // Only a live invite of this room goes out: the relay can't be made to email other links. A
    // reusable one needs the room key in its link, so it never goes by email.
    const invite = this.sql
      .exec<{ role: string }>(
        "SELECT role FROM invites WHERE hash = ? AND reusable = 0 AND used = 0 AND expires > ?",
        await sha256(secret),
        Date.now(),
      )
      .toArray()[0];
    if (!invite) return error("invite_used_or_unknown", 403);
    const now = Date.now();
    if (!(await this.countSend(user, now))) return error("rate_limited", 429);
    const mail = inviteMail({
      inviter: person.name,
      project: typeof body?.project === "string" ? body.project : "",
      role: invite.role,
      link,
    });
    const sent = await sendInviteEmail(this.env, { to, replyTo: person.email, ...mail });
    return sent.ok ? json({ sent: true }) : error(sent.error, sent.status);
  }

  /** Deletes the whole room for good. The owner's slot is freed first: if wiping then fails, the
   * room outlives its slot and a retried delete finishes it, rather than the slot outliving the room. */
  private async destroy(): Promise<Response> {
    // A second request shares the first's end: on its own it could outlive a failed first, and erase
    // a project that finished moving here in between.
    if (!this.deleting) this.deletions++;
    this.deleting ??= this.erase().finally(() => { this.deleting = undefined; });
    await this.deleting;
    return new Response(null, { status: 204 });
  }

  private async erase(): Promise<void> {
    const owner = this.meta("owner")!;
    const room = this.meta("room")!;
    const followers = this.nodeFollowers();
    // First, while the room can still say which chunks are its: a failure here leaves it to be deleted again.
    this.videos.end(null);
    if (!await this.endVideos()) throw new Error("some videos are still to delete");
    // If this fails part way, the next call to the project puts the room back on its creator's list.
    this.sql.exec("DELETE FROM meta WHERE k = 'listed'");
    this.calls.end();
    await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(owner)).releaseRoom(room);
    this.streams.end();
    for (const ws of this.ctx.getWebSockets()) {
      shut(ws, CLOSE_DELETED, "room deleted");
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.made = false;
    this.projectLog = undefined;
    this.seq = 0;
    // The call's room on the call server outlives this one until that server confirms it is gone.
    this.calls.forget();
    await this.schedule();
    // Their nodes read again and are told the project is gone.
    this.pokeNodes(followers, room);
  }

  private async redeem(request: Request): Promise<Response> {
    const readBody = await jsonWithin<{ invite?: unknown; asks_name?: unknown }>(request);
    if (readBody instanceof Response) return readBody;
    const body = readBody.body;
    if (typeof body?.invite !== "string") return error("bad_invite", 400);
    const hash = await sha256(body.invite);
    const invite = this.sql
      .exec<{ id: string; expires: number; used: number; role: RoomRole; reusable: number }>(
        "SELECT id, expires, used, role, reusable FROM invites WHERE hash = ?", hash,
      )
      .toArray()[0];
    if (!invite || invite.used) return error("invite_used_or_unknown", 403);
    const reusable = invite.reusable === 1;
    if (invite.expires <= Date.now()) return error("invite_expired", 410);
    let caller: { user: string; person: Person } | Response;
    if (this.meta("guest_scope") === "project") {
      const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], this.env);
      if (!token) return error("unauthorized", 401);
      try {
        const began = Date.now();
        const person = await profile(this.env, token.user, token.issuer);
        if (!person || this.goneSince(token.user, askedOf(this.env, token.issuer), began)) return error("not_member", 403);
        caller = { user: token.user, person };
      } catch (e) {
        if (e instanceof ClerkUnavailable) return error("identity_unavailable", 503);
        throw e;
      }
    } else caller = await this.teamCaller(request);
    if (caller instanceof Response) return caller;
    const member = caller.user;
    if (member === this.meta("owner")) return error("is_host", 409);
    // Before the invite is spent, so it still works once they have one.
    if (this.nameNeeded(member, caller.person, body.asks_name)) return error("name_needed", 409);
    // Checked again: another redeem or a revoke may have landed while Clerk was being asked.
    // A reusable link stays valid until it runs out or the host revokes it; a single-use invite is spent here.
    const won = reusable
      ? this.sql.exec("SELECT 1 FROM invites WHERE id = ? AND expires > ?", invite.id, Date.now()).toArray().length
      : this.sql.exec("UPDATE invites SET used = 1 WHERE id = ? AND used = 0 AND expires > ?", invite.id, Date.now()).rowsWritten;
    if (!won) return error("invite_used_or_unknown", 403);
    if (!reusable) {
      // They ask for the room key anew under this invite, so what they asked under one before is void,
      // and doesn't count against the new ask.
      this.sql.exec(
        "DELETE FROM frames WHERE yjs = 0 AND json_extract(frame, '$.from') = ? AND json_extract(frame, '$.body') GLOB 'keyask.*'",
        member,
      );
    }
    return this.letIn(member, caller.person, invite, reusable ? "reusable" : "link");
  }

  /** Makes `member` a member at their invite's role, let in or waiting for the host's Admit.
   *  `by`: a single-use `link` waits for Admit, as whoever holds it could have used it. A `reusable`
   *  one lets in whoever opens it. An `address` is its owner's alone, so it lets them in too. */
  private async letIn(member: string, person: Person, invite: { id: string; role: RoomRole }, by: "link" | "reusable" | "address" | "domain", domain: string | null = null): Promise<Response> {
    // Removed by the host: a reusable link lets them back in, as it does anyone who opens it (they
    // hold its room key already: a removal doesn't change it); any other invite lets them wait
    // for the host's Admit. Either way the mark stays until the host's app takes them in, so the
    // host hears they're back even after missing this frame.
    const removed = this.isRemoved(member);
    const changed = this.remember(member, person);
    // A lookup with no name leaves the one the room has.
    if (!person.name) person = { ...person, name: personName(this.sql.exec<{ name: string }>("SELECT name FROM people WHERE id = ?", member).one().name) };
    this.sql.exec("DELETE FROM join_requests WHERE id = ?", member);
    const role = invite.role;
    const was = this.sql.exec<{ role: RoomRole; admitted: number; invite: string | null }>("SELECT role, admitted, invite FROM members WHERE id = ?", member).toArray()[0];
    // A member redeeming another invite takes the role the host gave that one, up or down. Going up
    // through a single-use link (meant for someone else, perhaps) waits for the host's Admit
    // again; going down keeps it.
    const had = this.access(member);
    const raised = by === "link" && !!was && power(role) > power(was.role);
    const hold = raised || (removed && by !== "reusable");
    const membership = randomHex(16);
    this.sql.exec(
      // `came` is how they first came in: another invite they open later doesn't change it.
      "INSERT INTO members (id, created, role, invite, domain, came, membership) VALUES (?1, ?2, ?3, ?4, ?6, ?7, ?8) ON CONFLICT (id) DO UPDATE SET role = ?3, invite = ?4, domain = ?6, membership = ?8, admitted = CASE WHEN ?5 THEN 0 ELSE admitted END",
      member, Date.now(), role, invite.id, hold ? 1 : 0, domain, domain ? `${by}:${domain}` : by, membership,
    );
    // With the row above, so a room that restarts before it is listed still gets to it.
    this.listLater(member);
    const admitted = !hold && (by !== "link" || was?.admitted === 1);
    // However they came in, once they are in, an invite still waiting for an address of theirs would
    // show the creator someone already here as invited. Someone still waiting for Admit keeps theirs,
    // which can still let them in, and a member already in keeps one that changes their role.
    const arrived = admitted && was?.admitted !== 1;
    const { name, email, photo } = person;
    const moved = !was || was.role !== role || admitted !== (was.admitted === 1);
    if (moved) {
      // Their open sockets take the new role at once, and are told it.
      for (const ws of this.sockets(member)) {
        const att = ws.deserializeAttachment() as Attachment;
        const told = att.admitted;
        att.access = role;
        if (hold && att.admitted) {
          att.admitted = false;
          // On the next Admit, replay only what they didn't get while admitted.
          if (!att.log) att.since = this.seq;
          else if (att.log === "live") att.since = this.log.head();
        }
        ws.serializeAttachment(att);
        if (told) this.hello(ws, att);
      }
      if (admitted) this.admit(member, !removed);
      this.callRole(member, had);
      this.noteRole(member, had);
    }
    if (changed) this.logName(member);
    // So the host can offer Admit, and show the role, without polling /members. It ages out of the
    // backlog like any frame, so a host back after longer than that reads /members once after its hello.
    // A new invite at the same role moves nothing, but GET /invites now lists them under it, so
    // the host gets a member frame naming that invite: a host that shows an invite history can
    // read the invites again on it. Only a move or a changed profile repeats their admission, as
    // before: the host acts on that.
    if (moved || changed || was?.invite !== invite.id) {
      this.forward({ v: 1, from: RELAY, type: "member", body: "", member, name: hostsName(name), email, role, invite: invite.id, by, ...this.joinedNameless(member, name), ...(photo && { photo }), ...(admitted && (moved || changed) && { admitted: true }), ...(removed && { returning: true }) });
      await this.schedule();
    }
    if (!await this.listFor(member)) return error("not_member", 403);
    if (arrived) await this.endInvitesOnceIn(member, person.addresses);
    return json({ member, name, email, role, admitted, membership }, 201);
  }

  /** A guest gives up waiting for Admit: they stop being a member, what they sent while waiting goes,
   *  and the host is told. An admitted member's leave changes nothing here while the project is on
   *  its host's Mac: the host removes them. Once it is on the server, it takes them out as the
   *  project's own `/leave` does; the Mac app calls this one either way.
   *  Clerk isn't asked, so leaving works while it is down. */
  private async leave(request: Request): Promise<Response> {
    const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], this.env);
    if (!token) return error("unauthorized", 401);
    const read = await jsonWithin<unknown>(request);
    if (read instanceof Response) return read;
    const member = token.user;
    const refused = this.leaveRefused(member, read.body);
    if (refused) return refused;
    if (this.meta("tasks_on_server") && member !== this.meta("owner") && this.access(member)) {
      const ended = this.takeOut(member, 4001, "unauthorized", "keep");
      this.forward({ v: 1, from: RELAY, type: "member", body: "", member, left: true });
      await this.unnote(ended ?? []);
      await this.schedule();
      return new Response(null, { status: 204 });
    }
    if (!this.sql.exec("DELETE FROM members WHERE id = ? AND admitted = 0", member).rowsWritten) return new Response(null, { status: 204 });
    this.sql.exec("DELETE FROM people WHERE id = ?", member);
    this.openLog()?.forget(member);
    // Not how they went before, as in `takeOut`.
    this.sql.exec("DELETE FROM frames WHERE json_extract(frame, '$.left') IS NULL AND (json_extract(frame, '$.from') = ?1 OR json_extract(frame, '$.member') = ?1)", member);
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() as Attachment).member === member) shut(ws, 4001, "unauthorized");
    }
    this.forward({ v: 1, from: RELAY, type: "member", body: "", member, left: true });
    await this.schedule();
    return new Response(null, { status: 204 });
  }

  /** The id of the join `member` is in by now, a new one each time they join, or undefined for one
   *  from before joins had ids. */
  private membershipOf(member: string): string | undefined {
    return this.sql.exec<{ membership: string | null }>("SELECT membership FROM members WHERE id = ?", member).toArray()[0]?.membership ?? undefined;
  }

  /** Why a leave isn't taken: it names a join (`membership`), and `member` has joined again since,
   *  perhaps in another browser. One that names none ends whichever there is. */
  private leaveRefused(member: string, body: unknown): Response | null {
    const named = (body as { membership?: unknown } | null)?.membership;
    if (named === undefined) return null;
    if (typeof named !== "string") return error("bad_membership", 400);
    const now = this.sql.exec<{ membership: string | null }>("SELECT membership FROM members WHERE id = ?", member).toArray()[0];
    // Empty names the legacy join with no id, rather than leaving an unknown newer join.
    const expected = named === "" ? null : named;
    return now && now.membership !== expected ? json({ error: "joined_again", membership: now.membership }, 409) : null;
  }

  /** The caller changed their own name or photo: ask Clerk now instead of when the cache runs out,
   *  so the host hears of it before anything the caller sends after this answers. */
  private async profileChanged(request: Request): Promise<Response> {
    const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], this.env);
    if (!token) return error("unauthorized", 401);
    try {
      return (await this.person(token.user, token.issuer, true)) ? new Response(null, { status: 204 }) : error("not_member", 403);
    } catch (e) {
      if (e instanceof ClerkUnavailable) return error("identity_unavailable", 503);
      throw e;
    }
  }

  /** The owner's push devices: register (or re-register) an APNs token, list them, remove one. */
  private async devices(request: Request, pathname: string): Promise<Response> {
    const method = request.method;
    if (pathname === "/devices" && method === "POST") {
      const readB = await jsonWithin<{ token?: unknown; name?: unknown; env?: unknown }>(request);
      if (readB instanceof Response) return readB;
      const b = readB.body;
      if (typeof b?.token !== "string" || !/^[0-9a-f]{64,200}$/.test(b.token)) return error("bad_token", 400);
      if (b.env !== "sandbox" && b.env !== "production") return error("bad_env", 400);
      if (typeof b.name !== "string") return error("bad_name", 400);
      const name = cleanName(b.name) || "iPhone";
      const id = this.sql
        .exec<{ id: string }>(
          `INSERT INTO devices (id, token, name, env, created, seen) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
           ON CONFLICT (token) DO UPDATE SET name = excluded.name, env = excluded.env, seen = excluded.seen RETURNING id`,
          randomHex(8), b.token, name, b.env, Date.now(),
        )
        .one().id;
      // The phone registers at every launch, so the least recently seen go first: a wiped phone never says goodbye.
      this.sql.exec(
        "DELETE FROM devices WHERE id NOT IN (SELECT id FROM devices ORDER BY seen DESC, rowid DESC LIMIT ?)",
        DEVICES_MAX,
      );
      return json({ id }, 201);
    }
    if (pathname === "/devices" && method === "GET") {
      const devices = this.sql.exec("SELECT id, name, env, created FROM devices ORDER BY created, rowid").toArray();
      return json({ devices });
    }
    const m = pathname.match(/^\/devices\/([0-9a-f]{16})$/);
    if (m && method === "DELETE") {
      const n = this.sql.exec("DELETE FROM devices WHERE id = ?", m[1]).rowsWritten;
      return n ? new Response(null, { status: 204 }) : error("no_device", 404);
    }
    return error("not_found", 404);
  }

  /** Closes a socket whose person isn't in the room: one the host removed is told so again (as a
   *  socket open at the removal was), so their Yoke can tell that from a sign-in to another account. */
  private refuse(ws: WebSocket, member: string): void {
    if (this.isRemoved(member)) shut(ws, 4003, "revoked");
    else shut(ws, 4001, "unauthorized");
  }

  /** Whether the host removed `member` and hasn't admitted them since. */
  private isRemoved(member: string): boolean {
    return this.sql.exec("SELECT 1 FROM removed WHERE id = ?", member).toArray().length > 0;
  }

  /** Lets `member` in. Only the host's Admit ends a removal: a removed person back through a
   *  reusable link keeps the mark (`endRemoval` false) until the host's app admits them too. */
  private admit(member: string, endRemoval = true): Response {
    const had = this.access(member);
    const n = this.sql.exec("UPDATE members SET admitted = 1 WHERE id = ?", member).rowsWritten;
    if (!n) return error("no_member", 404);
    if (endRemoval) this.sql.exec("DELETE FROM removed WHERE id = ?", member);
    for (const ws of this.sockets(member)) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.admitted) continue;
      att.admitted = true;
      ws.serializeAttachment(att);
      this.hello(ws, att);
      this.replay(ws, att);
      this.countInUse(true);
      this.greetCalls(ws, att);
    }
    this.callRole(member, had);
    this.noteRole(member, had);
    return new Response(null, { status: 204 });
  }

  private async accept(as: Pick<Attachment, "log" | "stream"> = {}): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const deadline = Date.now() + (Number(this.env.AUTH_TIMEOUT_MS) || AUTH_TIMEOUT_MS);
    server.serializeAttachment({ deadline, ...as } satisfies Attachment);
    await this.schedule();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Deletes what nobody can read any more: frames past the backlog window and long-expired invites.
   *  The addresses whose invites ran out, for `unnote`. */
  private prune(now: number): string[] {
    this.pageComments.expire(now);
    this.sql.exec("DELETE FROM frames WHERE ts < ?", now - BACKLOG_MS);
    this.sql.exec("DELETE FROM invites WHERE reusable = 0 AND expires < ?", now - INVITE_KEEP_MS);
    this.sql.exec("DELETE FROM join_requests WHERE created < ?", now - INVITE_KEEP_MS);
    return this.sql.exec<{ address: string }>("DELETE FROM address_invites WHERE created < ? RETURNING address", now - INVITE_KEEP_MS).toArray().map((r) => r.address);
  }

  /** When the oldest frame or expired invite becomes due for prune(), or Infinity if nothing will. */
  private cleanupDue(): number {
    const row = this.sql
      // Frames are stored in time order, so the lowest seq is the oldest; invites are found through their index.
      .exec<{ f: number | null; i: number | null; j: number | null; a: number | null }>(
        "SELECT (SELECT ts FROM frames ORDER BY seq LIMIT 1) f, (SELECT expires FROM invites WHERE reusable = 0 ORDER BY expires LIMIT 1) i, (SELECT min(created) FROM join_requests) j, (SELECT min(created) FROM address_invites) a",
      )
      .one();
    const due = Math.min(
      row.f === null ? Infinity : row.f + BACKLOG_MS,
      row.i === null ? Infinity : row.i + INVITE_KEEP_MS,
      row.j === null ? Infinity : row.j + INVITE_KEEP_MS,
      row.a === null ? Infinity : row.a + INVITE_KEEP_MS,
    );
    return due + CLEANUP_SLACK_MS;
  }

  private unlistedDue(): number {
    return this.sql.exec<{ due: number | null }>("SELECT min(due) AS due FROM unlisted").one().due ?? Infinity;
  }

  /** Wakes for the earliest of: an auth deadline, a token's expiry, a membership due to be asked again,
   *  a member to list, stored data to prune, the call's next step. */
  private async schedule() {
    const now = Date.now();
    let next = this.exists() ? Math.min(this.cleanupDue(), this.videos.due(), this.pageComments.due(), this.openLog()?.due() ?? Infinity, this.unlistedDue()) : Infinity;
    next = Math.min(next, this.calls.due());
    for (const ws of this.ctx.getWebSockets()) {
      // A socket already closing needs no wake-up, and its passed deadline would loop the alarm.
      if (ws.readyState !== WebSocket.OPEN) continue;
      const att = ws.deserializeAttachment() as Attachment;
      if (att.stream) continue;
      if (!att.member) next = Math.min(next, att.deadline);
      else if (att.exp) next = Math.min(next, att.exp, this.checkAgain(att.member, now));
    }
    next = Math.min(next, this.streams.due(now));
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }

  /** Closes sockets that never authenticated, whose token expired, or whose person left the org. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const ranOut = this.exists() ? this.prune(now) : [];
    this.openLog()?.expire(now);
    const recheck = new Map<string, string | undefined>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.closed || att.stream) continue;
      if (!att.member) {
        if (att.deadline <= now) shut(ws, 4001, "auth timeout");
      } else if (att.exp && att.exp <= now) {
        shut(ws, 4002, "token expired");
      // A socket that kept its issuer wins over one that didn't (undefined: not kept).
      } else if (att.exp && !recheck.get(att.member)) recheck.set(att.member, att.issuer);
    }
    const watching = this.streams.close(now);
    // Someone in the call may have no connection here, and would otherwise never be asked about again.
    for (const user of this.calls.holders()) {
      // A relay from before calls may have changed what they may do, and told the call nothing.
      const role = this.access(user);
      this.calls.role(user, role ? canOf(role) : null);
      if (!recheck.has(user)) recheck.set(user, this.sql.exec<{ issuer: string }>("SELECT issuer FROM people WHERE id = ?", user).toArray()[0]?.issuer || undefined);
    }
    // Beside the rest: neither a slow directory nor a slow call server holds the other up.
    const calls = this.calls.alarm().catch((e) => console.error(`calls: the alarm failed: ${e instanceof Error ? e.name : "error"}`));
    // After the sockets, so a slow directory never holds them up; before anything below can throw,
    // as a retried alarm finds the invites already gone.
    await this.unnote(ranOut);
    if (this.exists()) {
      await this.videos.sweep();
      for (const { id } of this.sql.exec<{ id: string }>("SELECT id FROM unlisted WHERE due <= ?", now).toArray()) await this.listFor(id);
    }
    for (const [user, issuer] of recheck) {
      // Told to try again unless they are out: they may be let in with another sign-in.
      let end: [number, string] = [4004, "not a member"];
      try {
        if (await this.person(user, issuer)) continue;
      } catch (e) {
        if (e instanceof NotItsWord) end = [4013, "identity unavailable"];
        // Clerk is unreachable: an authenticated socket stays open until Clerk answers again.
        else if (e instanceof ClerkUnavailable) continue;
        else throw e;
      }
      for (const ws of this.sockets(user)) shut(ws, ...end);
    }
    await this.streams.recheck(watching);
    await calls;
    await this.schedule();
  }

  /** When Clerk is next asked about someone with a socket open. */
  private checkAgain(user: string, now: number): number {
    const checked = this.sql.exec<{ c: number }>("SELECT checked AS c FROM people WHERE id = ?", user).toArray()[0]?.c ?? 0;
    return Math.max(checked + MEMBER_TTL_MS, now + RETRY_MS);
  }

  private sockets(member: string): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.OPEN && (ws.deserializeAttachment() as Attachment).member === member);
  }

  /** Tells the call when what `user` may do is no longer what it `was`. */
  private callRole(user: string, was: RoomRole | undefined) {
    const role = this.access(user);
    if (role !== was) this.calls.role(user, role ? canOf(role) : null);
  }

  /** Tells someone let in what the project's call is, where there can be one. */
  private greetCalls(ws: WebSocket, att: Attachment) {
    if (this.meta("kind") === "project" && !this.meta("shares_closed") && hearsCalls(att)) this.calls.greet((text) => post(ws, text));
  }

  private hello(ws: WebSocket, att: Attachment) {
    if (att.log) {
      post(ws, JSON.stringify({ type: "hello", member: att.member, host: this.meta("owner"), role: att.access ?? "owner", admitted: att.admitted }));
      return;
    }
    // `host` names the room's creator, so a guest can tell the host's frames from another guest's.
    post(ws, JSON.stringify({ v: 1, type: "hello", member: att.member, role: att.role, admitted: att.admitted, ...(att.access && { access: att.access }), ...(att.role === "host" && { libraryUnicast: true, channels: true, registry: this.meta("kind") === "project" }), ...(att.role !== "remote" && { dm: true }), host: this.meta("owner"), seq: this.seq }));
  }

  /** The host, or an invited person the host has admitted: who may be sent a direct message. */
  private admitted(member: string): boolean {
    return member === this.meta("owner") || this.sql.exec("SELECT 1 FROM members WHERE id = ? AND admitted = 1", member).toArray().length > 0;
  }

  private replay(ws: WebSocket, att: Attachment) {
    if (att.log) {
      if (att.admitted) this.catchUp(ws, att);
      return;
    }
    // A new member may join after all the chat has expired. Replay the current
    // sealed directory independently of the chat cursor, including after Admit.
    if (att.role === "guest" && att.admitted) {
      const latest = this.meta("registry");
      if (latest && deliverable(JSON.parse(latest), att)) post(ws, latest);
    }
    const rows = this.sql.exec<{ frame: string }>(
      "SELECT frame FROM frames WHERE seq > ? AND ts >= ? ORDER BY seq",
      att.since ?? 0,
      Date.now() - BACKLOG_MS,
    );
    for (const { frame } of rows) if (deliverable(JSON.parse(frame), att)) post(ws, frame);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Not readyState: a client's own close leaves the frames it sent before it still to be read.
    const att = ws.deserializeAttachment() as Attachment;
    if (att.closed) return;
    if (att.stream) return this.streams.message(ws, message);
    if (!att.member && pastSignIn(message)) return shut(ws, 1009, "sign in first");
    let msg: Record<string, unknown>;
    try {
      if (typeof message !== "string") throw new Error("binary");
      msg = JSON.parse(message);
      if (typeof msg !== "object" || msg === null) throw new Error("not an object");
    } catch {
      shut(ws, 1007, "frames are JSON text");
      return;
    }

    if (!att.member) {
      const token = msg.type === "auth" ? await verifyToken(msg.token, this.env) : null;
      const owner = token?.user === this.meta("owner");
      const row = () =>
        this.sql.exec<{ admitted: number; role: RoomRole }>("SELECT admitted, role FROM members WHERE id = ?", token!.user).toArray()[0];
      if (!token) return shut(ws, 4001, "unauthorized");
      if (!owner && !row()) return this.refuse(ws, token.user);
      // Checked here too, not only by refusing invites: a control room is its creator's alone.
      if (!owner && this.meta("kind") === "control") return shut(ws, 4001, "unauthorized");
      if (owner && msg.device !== undefined && msg.device !== "host" && msg.device !== "remote") {
        return shut(ws, 4001, "unknown device");
      }
      try {
        if (!(await this.person(token.user, token.issuer))) return shut(ws, 4004, "not a member");
      } catch (e) {
        if (e instanceof ClerkUnavailable) return shut(ws, 4013, "identity unavailable");
        throw e;
      }
      if ((ws.deserializeAttachment() as Attachment).closed) return;
      // Read again: a revoke or an admit may have landed while Clerk was being asked.
      const member = owner ? undefined : row();
      if (!owner && !member) return this.refuse(ws, token.user);
      const since = Number(msg.since);
      Object.assign(att, {
        member: token.user,
        role: owner ? (msg.device === "remote" ? "remote" : "host") : "guest",
        admitted: owner || member!.admitted === 1,
        ...(owner ? {} : { access: member!.role }),
        exp: token.exp,
        issuer: token.issuer,
        since: Number.isSafeInteger(since) && since > 0 ? since : 0,
      } satisfies Partial<Attachment>);
      ws.serializeAttachment(att);
      // A room the host's app reads, in a version that posts replies from a shared item's page:
      // one stored here reaches the chat. An older app would drop it.
      if (att.role === "host" && msg.shareReplies === true && !this.meta("host_app")) this.setMeta("host_app", "1");
      // The host's app has used this room, whatever its version: lists put it among their projects.
      if (att.role === "host" && !this.meta("host_seen")) this.setMeta("host_seen", "1");
      this.hello(ws, att);
      this.replay(ws, att);
      this.countInUse(true, att.admitted);
      this.greetCalls(ws, att);
      await this.schedule();
      if (!owner) await this.listFor(token.user);
      return;
    }

    if (att.log) {
      if (msg.type !== "attach") return this.reject(ws, "bad_type");
      if (!att.admitted) return this.reject(ws, "not_admitted");
      if (att.log === "behind") this.catchUp(ws, att);
      return;
    }

    const type = msg.type as FrameType;
    if (!FRAME_TYPES.includes(type)) return this.reject(ws, "bad_type");
    if (typeof msg.body !== "string" || msg.body.length > MAX_BODY) return this.reject(ws, "bad_body");
    if (type === SHARE_REPLY) return this.reject(ws, "relay_only");
    if (att.role === "guest" && !GUEST_TYPES.has(type)) return this.reject(ws, "host_only");
    if (type === "registry" && (att.role !== "host" || this.meta("kind") !== "project")) return this.reject(ws, "host_only");
    if (type === "beads" && this.meta("tasks_on_server")) return this.reject(ws, "tasks_on_server");
    const keyAsk = type === "send" && KEY_ASK.test(msg.body);
    // A Viewer may still ask for the room key, which a single-use invite's link doesn't carry, and send
    // `yjs`, to ask for a canvas; the host, which can read it, refuses any change.
    if (att.access === "viewer" && type === "send" && !keyAsk) return this.reject(ws, "viewer");
    if (att.role === "remote" && !REMOTE_TYPES.has(type)) return this.reject(ws, "host_only");
    if (att.role === "host" && type === "control") return this.reject(ws, "remote_only");
    const to = type === LIBRARY_REPLY || type === DM || type === EPOCH ? msg.to : undefined;
    if (type === LIBRARY_REPLY) {
      if (att.role !== "host") return this.reject(ws, "host_only");
      if (typeof to !== "string" || !to || !msg.body.startsWith(LIBRARY_PREFIX)) {
        return this.reject(ws, "bad_library_reply");
      }
    }
    if (type === EPOCH && (typeof to !== "string" || to === att.member || !this.admitted(to))) {
      return this.reject(ws, "bad_epoch");
    }
    if (type === DM && att.admitted && (typeof to !== "string" || to === att.member || !this.admitted(to))) {
      return this.reject(ws, "bad_dm");
    }
    if (att.role === "guest" && !att.admitted && type !== "send") return this.reject(ws, "not_admitted");
    if (att.role === "guest" && (!att.admitted || keyAsk)) {
      // Key asks and messages each have their own count: someone who wrote a lot today can still join
      // again, and the asks a waiting guest's reconnects send don't use up their messages. KEY_ASK sorts
      // the stored ones too, so every frame is in one count. One character past an ask's 97 is enough
      // to tell. Counting reads the whole day's backlog, so once they are at the cap the socket
      // remembers which frame has to leave first (by age, eviction or a new invite), and refuses
      // while that one row is still there.
      const kind = keyAsk ? "ask" : "other";
      const since = Date.now() - BACKLOG_MS;
      const pin = att.heldFull?.[kind];
      if (pin !== undefined && this.sql.exec("SELECT 1 FROM frames WHERE seq = ? AND ts >= ?", pin, since).toArray().length) {
        return this.reject(ws, "held_full");
      }
      const held = this.sql
        .exec<{ body: string; seq: number }>(
          "SELECT substr(json_extract(frame, '$.body'), 1, 98) AS body, seq FROM frames WHERE json_extract(frame, '$.from') = ? AND ts >= ?",
          att.member,
          since,
        )
        .toArray()
        .filter((f) => KEY_ASK.test(f.body) === keyAsk)
        .map((f) => f.seq)
        .sort((a, b) => a - b);
      if (held.length >= HELD_MAX) {
        att.heldFull = { ...att.heldFull, [kind]: held[held.length - HELD_MAX] };
        ws.serializeAttachment(att);
        return this.reject(ws, "held_full");
      } else if (pin !== undefined) {
        delete att.heldFull![kind];
        ws.serializeAttachment(att);
      }
    }

    // `from` comes from the authenticated socket, never from the frame (D14).
    const device = att.role === "guest" ? undefined : att.role;
    // Forward as ordinary, unstored presence so older guests can still read their own replies.
    const frame: Frame = { v: 1, from: att.member!, ...(device && { device }), type: type === LIBRARY_REPLY ? "presence" : type, body: msg.body, ...(typeof to === "string" && { to }) };
    this.forward(frame, ws);
    if (att.admitted) this.countInUse();
    // A host's `notify` is the one thing that wakes the owner's phone (the relay only lets the host send
    // it); only a control room can hold devices.
    if (type === "notify") this.ctx.waitUntil(this.push(frame.seq!));
  }

  /** Alerts every registered device to the `notify` frame at `seq`, and forgets the ones APNs says are gone. */
  private async push(seq: number) {
    try {
      const devices = this.sql.exec<Device>("SELECT id, token, env FROM devices").toArray();
      for (const id of await pushAll(this.env, devices, this.meta("room")!, seq)) {
        this.sql.exec("DELETE FROM devices WHERE id = ?", id);
      }
    } catch (e) {
      // A bad APNS_KEY, say. The frame is already stored; only the alert is lost.
      console.error(`apns: push failed: ${e instanceof Error ? e.name : "error"}`);
    }
  }

  /** Stores the frame (unless it is presence or an epoch announcement) and passes it to every socket that may see it. */
  private forward(frame: Frame, sender?: WebSocket) {
    if (frame.type === "registry") this.setMeta("registry", JSON.stringify(frame));
    else if (frame.type !== "presence" && frame.type !== EPOCH) frame.seq = this.store(frame);
    const { to: _to, ...wire } = frame;
    const text = JSON.stringify(wire);
    for (const other of this.ctx.getWebSockets()) {
      if (other !== sender && deliverable(frame, other.deserializeAttachment() as Attachment)) post(other, text);
    }
  }

  private reject(ws: WebSocket, code: string) {
    post(ws, JSON.stringify({ v: 1, type: "error", error: code }));
  }

  private store(frame: Frame): number {
    const seq = this.seq + 1;
    frame.seq = seq;
    const now = Date.now();
    const yjs = backlogClass(frame.type);
    const data = JSON.stringify(frame);
    const sender = senderOf(frame);
    const cap = frame.type === "beads" && this.meta("kind") === "control" ? BOARDS_BACKLOG_MAX : CLASS_CAPS[yjs];
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM frames WHERE ts < ?", now - BACKLOG_MS);
      const { n } = this.sql.exec<{ n: number }>("SELECT n FROM frame_counts WHERE yjs = ?", yjs).one();
      if (n < cap) {
        this.sql.exec("INSERT INTO frames (seq, ts, frame, yjs, sender) VALUES (?, ?, ?, ?, ?)", seq, now, data, yjs, sender);
      } else {
        if (n > cap) this.sql.exec("DELETE FROM frames WHERE seq IN (SELECT seq FROM frames WHERE yjs = ? ORDER BY seq LIMIT ?)", yjs, n - cap);
        // Replace the oldest frame of whoever holds the most of this class, the sender counting this
        // one too, so a member sending many gives up their own before anyone else's.
        const own = this.sql.exec<{ n: number }>("SELECT n FROM sender_counts WHERE yjs = ? AND sender = ?", yjs, sender).toArray()[0]?.n ?? 0;
        const top = this.sql.exec<{ sender: string; n: number }>("SELECT sender, n FROM sender_counts WHERE yjs = ? ORDER BY n DESC LIMIT 1", yjs).toArray()[0];
        const victim = !top || own + 1 >= top.n ? sender : top.sender;
        this.sql.exec(
          "UPDATE frames SET seq = ?1, ts = ?2, frame = ?3, sender = ?4 WHERE seq = coalesce((SELECT seq FROM frames WHERE yjs = ?5 AND sender = ?6 ORDER BY seq LIMIT 1), (SELECT seq FROM frames WHERE yjs = ?5 ORDER BY seq LIMIT 1))",
          seq, now, data, sender, yjs, victim,
        );
      }
      this.setMeta("seq", String(seq));
    });
    this.seq = seq;
    return seq;
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const { member, admitted, closed, wasIn } = ws.deserializeAttachment() as Attachment;
    try {
      ws.close(code === 1005 ? 1000 : code, "bye");
    } catch {
      // Already closed.
    }
    if (member || closed) this.countInUse(true, !!(admitted || wasIn));
  }

  /** Counts a project's room as in use this hour, with how many people are connected: at the hour's
   *  first frame or change over HTTP, and each time someone comes or goes (`changed`). Someone not `letIn` doesn't
   *  make a room count, but may be why its number is due again. Nothing waits for it. */
  private countInUse(changed = false, letIn = true) {
    if (!countsHours(this.env)) return;
    const hour = String(Math.floor(Date.now() / 3_600_000));
    if (!changed && this.countedHour === hour) return;
    if (!this.exists() || this.meta("kind") !== "project") return;
    // Kept, as a room forgets the field above each time it hibernates.
    const counted = this.meta("counted_hour") === hour;
    if (counted) this.countedHour = hour;
    if (counted && !changed) return;
    const people = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (ws.readyState === WebSocket.OPEN && att.member && att.admitted) people.add(att.member);
    }
    if (!counted && !letIn) return;
    if (!counted) this.setMeta("counted_hour", hour);
    this.ctx.waitUntil(countRoom(this.env, this.ctx.id.toString(), people.size));
  }
}

/** A live stream's socket, as the room is asked for it. */
const STREAM_WS = /^\/project\/streams\/[0-9a-f]{32}\/ws$/;

/** A socket accepted only to be closed: a browser can't read why an upgrade was refused. */
function refusedSocket(code: number, reason: string): Response {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

/** Whether a socket is told about the project's call: everyone let in, on a Mac or in a browser. */
const hearsCalls = (to: Attachment) => !!to.member && !!to.admitted && to.role !== "remote";

/** Closes a socket from the relay's side. Its identity goes with it, so a client that withholds its
 *  close reply can neither send nor receive in the meantime. */
function shut(ws: WebSocket, code: number, reason: string) {
  const { admitted, wasIn } = ws.deserializeAttachment() as Attachment;
  ws.serializeAttachment({ deadline: 0, closed: true, ...((admitted || wasIn) && { wasIn: true }) } satisfies Attachment);
  ws.close(code, reason);
}

function post(ws: WebSocket, text: string) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(text);
  } catch {
    // Closed between the check and the send; it catches up from the backlog when it reconnects.
  }
}

/**
 * Whether a socket should receive a frame: never one from its own device, never unauthenticated or
 * un-admitted. `send`, `member`, `control` and guests' Library parts reach the host only. A frame
 * with `to` (a Library reply, a direct message, an epoch announcement) reaches that member's Mac alone, never the phone.
 * `ask` and `notify` reach the host's own phone and no guest. The host and its phone are one
 * member, told apart by device.
 */
export function deliverable(frame: Frame, to: Attachment): boolean {
  if (!to.member || to.log) return false;
  if (to.member === frame.from && (frame.device ?? "guest") === to.role) return false;
  if (frame.type === "registry") return to.role === "guest" && !!to.admitted;
  if (frame.type === DM) return to.role !== "remote" && !!to.admitted && to.member === frame.to;
  if (frame.to !== undefined) return to.role === "guest" && !!to.admitted && to.member === frame.to;
  if (to.role === "host") return true;
  if (frame.device === undefined && frame.type === "presence" && frame.body.startsWith(LIBRARY_PREFIX)) return false;
  if (to.role === "remote") return frame.type !== "send" && frame.type !== "member" && frame.type !== "control" && frame.type !== SHARE_REPLY;
  return !!to.admitted && !OWNER_TYPES.has(frame.type);
}

