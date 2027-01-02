import { threadLinkStopped } from "./threadLinkState";
import { agentName } from "./agentLogic";
import { agents } from "./agents";
import { call, showNotice, state } from "./app";
import { writeClipboard } from "./components/copyButton";
import { rereadMadeBefore } from "./components/madeBeforeHide";
import { openSecretShare, type SecretShareItem, type SecretShareLink } from "./components/secretShare";
import { stillShown } from "./dom";
import { shareMentionTable, type ShareMention } from "./itemShareMentionsLogic";
import { peopleMentions } from "./people";
import { roleIn } from "./role";
import { threadLinked } from "./threadLogic";
import { signedIn, signedInPerson, signInAgain } from "./signin";

type SelectedItem = {
  project: string;
  kind: "message" | "task" | "epic";
  id: string;
  title: string;
  text: string;
  author?: string;
  lines?: string[]; named?: string;
};

function canShare(project: string): boolean {
  return roleIn(project) === "host" && state.mode.kind === "view" &&
    state.selected === project && state.projects.some(p => p.id === project);
}

function headersIn(text: string): string {
  const headers: string[] = [];
  let fence = "";
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      if (line.trim().startsWith(fence)) fence = "";
    } else {
      fence = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
      if (!fence && /^[ \t]{0,3}#{1,6}[ \t]+\S/.test(line)) headers.push(line.trim());
    }
  }
  return headers.join("\n");
}

/** The names the project answers to now, for the link's page to draw its @-mentions as pills, and
 *  the full names of its people other than this Mac's, for a message's card to hide. */
export function mentionTable(project: string): { who: ShareMention[]; names: string[] } {
  const p = state.projects.find((x) => x.id === project);
  if (!p) return { who: [], names: [] };
  const status = state.status.get(project);
  const roster = status && typeof status === "object" && "agents" in status ? status.agents : [];
  const named = roster.map((a) => ({ names: [a.name, agentName(p, a, agents.aliases[project])], backend: a.backend }));
  const mentions = peopleMentions(p, named.flatMap((a) => a.names));
  const people = mentions.map((m) => ({ handle: m.handle, photo: m.person.photo }));
  const names = mentions.filter((m) => !m.person.self).map((m) => m.person.name);
  return { who: shareMentionTable(named, people), names };
}

let latestOpen = 0;

/** Starts a clipboard write inside the click, while the browser still counts it as the person's. It
 *  takes the link's address once the link is read or made; null ends it without copying. */
function copyWhenMade(): { give: (url: string | null) => void; copied: Promise<boolean> } {
  let give!: (url: string | null) => void;
  const url = new Promise<string | null>((resolve) => { give = resolve; });
  const copied = writeClipboard(url.then((u) => u ?? Promise.reject(new Error("No link to copy."))))
    .then(() => true, () => false);
  return { give, copied };
}

export const itemSharePublisher = {
  canShare,
  open({ project, kind, id, title, text, author, lines = [], named }: SelectedItem, opener: HTMLButtonElement, again = false): Promise<boolean> {
    if (!canShare(project) || !opener.isConnected) return Promise.resolve(false);
    const opening = ++latestOpen;
    const selectionIsCurrent = () => latestOpen === opening && canShare(project);
    // The chat can redraw while the link is read, which replaces a message's button.
    const openingIsCurrent = () => selectionIsCurrent() && stillShown(opener);
    const item = { id: project, target: { kind, id } };
    const root = kind === "message" ? threadLinked(id) : null;
    async function held(): Promise<SecretShareItem["private"]> {
      if (root === null) return undefined;
      const all = new Set(await call<string[]>("item_share_private", { id: project, root }));
      const found = { name: named !== undefined && all.has(named), messages: lines.filter((line) => all.has(line)).length };
      return found.name || found.messages ? found : undefined;
    }
    // Signing in first takes too long for the click to still count, so that path opens without copying
    // or making a link.
    // Made again from the notice, the new link isn't copied: the press wasn't on this item.
    const signedInAtPress = signedInPerson() !== null;
    const clip = signedInAtPress && !again ? copyWhenMade() : null;

    // The click's own attempt may sign in again once; the attempt after that comes too late for the
    // click's clipboard write, which has ended by then.
    async function load(fromClick: boolean) {
      let opened = false;
      try {
        opened = await show(fromClick);
      } finally {
        if (!opened) clip?.give(null);
      }
    }

    async function show(fromClick: boolean): Promise<boolean> {
      const account = signedInPerson()?.user_id;
      if (!account || !openingIsCurrent()) return false;
      const sameAccount = () => signedInPerson()?.user_id === account;
      try {
        const [link, membersApart, kept] = await Promise.all([
          call<SecretShareLink | null>("item_share_get", item),
          // Only the wording depends on it: an unanswered check leaves the usual words.
          call<boolean>("item_share_members_apart", { id: project }).catch(() => false),
          held().catch(() => "unread" as const),
        ]);
        if (!sameAccount() || !openingIsCurrent()) return false;

        const change = <T>(command: string, signal: AbortSignal, extra: Record<string, unknown> = {}) => {
          signal.throwIfAborted();
          if (!selectionIsCurrent() || !sameAccount()) throw new Error("The shared item is no longer selected.");
          // Once invoked, the Mac owns the operation and keeps its result even if the dialog closes.
          // The notice of links made before Hide sensitive data reads what the Mac holds after it.
          return call<T>(command, { ...item, ...extra }).finally(() => void rereadMadeBefore());
        };
        const copies = kind === "message" ? { textBlock: text, headers: headersIn(text) } : {};
        // What the Mac seals the item from: a message's own words and sender, and the names the project
        // answers to, so Hide sensitive data shows the host and agents and hides the project's people.
        const words = () => {
          const { who, names } = mentionTable(project);
          return { title, text, who, people: names, ...(kind === "message" ? { author: author ?? "" } : {}) };
        };
        // The host reads what is private first: no link is made, or made again, until they press.
        const wait = kept && (!link || again);
        if (wait) clip?.give(null);
        openSecretShare({ title, ...copies, ...(root !== null ? { thread: true, stopped: threadLinkStopped(project, id) } : {}), ...(kept ? { private: kept } : {}), link: link ?? undefined, membersApart }, {
          addressLink: (visibility, hide, signal) =>
            change<SecretShareLink>("item_share_create", signal, { ...words(), visibility, hide, address: true }),
          createLink: (visibility, hide, signal) =>
            change<SecretShareLink>("item_share_create", signal, { ...words(), visibility, hide }),
          // A message's link may be made again from its words, sealed for its new audience.
          setVisibility: (_link, visibility, hide, signal) =>
            change<SecretShareLink>("item_share_visibility", signal, { ...words(), visibility, hide }),
          revokeLink: (_link, signal) => change<void>("item_share_revoke", signal),
        // Only the click's own attempt makes a link, or makes one again. After a sign-in the person may
        // have moved on, so the dialog waits for them to press Create link or Make link again.
        }, { from: opener, ...(wait || !fromClick || !signedInAtPress ? {} : clip ? { create: true, made: clip.give, copied: clip.copied } : { again }) });
        return true;
      } catch (e) {
        if (!sameAccount() || !openingIsCurrent()) return false;
        if (fromClick && signInAgain(e, "share this item", () => void load(false))) return false;
        showNotice("Couldn't read this item's shared link. Try again.");
        return false;
      }
    }

    signedIn("share this item", () => void load(true));
    return clip?.copied ?? Promise.resolve(false);
  },
};
