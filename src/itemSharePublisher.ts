import { call, showNotice, state } from "./app";
import { writeClipboard } from "./components/copyButton";
import { openSecretShare, type SecretShareLink } from "./components/secretShare";
import { roleIn } from "./role";
import { signedIn, signedInPerson, signInAgain } from "./signin";

type SelectedItem = {
  project: string;
  kind: "message" | "task" | "epic";
  id: string;
  title: string;
  text: string;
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
  open({ project, kind, id, title, text }: SelectedItem, opener: HTMLButtonElement): Promise<boolean> {
    if (!canShare(project) || !opener.isConnected) return Promise.resolve(false);
    const opening = ++latestOpen;
    const selectionIsCurrent = () => latestOpen === opening && canShare(project);
    const openingIsCurrent = () => selectionIsCurrent() && opener.isConnected;
    const item = { id: project, target: { kind, id } };
    // Signing in first takes too long for the click to still count, so that path opens without copying.
    const clip = signedInPerson() ? copyWhenMade() : null;

    async function load(retry: boolean) {
      let opened = false;
      try {
        opened = await show(retry);
      } finally {
        if (!opened) clip?.give(null);
      }
    }

    async function show(retry: boolean): Promise<boolean> {
      // `retry` is true on the click's own attempt, which may still sign in again. The attempt after that
      // sign-in comes too late for the click's clipboard write, which has ended by then.
      const fromClick = retry;
      const account = signedInPerson()?.user_id;
      if (!account || !openingIsCurrent()) return false;
      const sameAccount = () => signedInPerson()?.user_id === account;
      try {
        const link = await call<SecretShareLink | null>("item_share_get", item);
        if (!sameAccount() || !openingIsCurrent()) return false;

        const change = <T>(command: string, signal: AbortSignal, extra: Record<string, unknown> = {}) => {
          signal.throwIfAborted();
          if (!selectionIsCurrent() || !sameAccount()) throw new Error("The shared item is no longer selected.");
          // Once invoked, the Mac owns the operation and keeps its result even if the dialog closes.
          return call<T>(command, { ...item, ...extra });
        };
        openSecretShare({ title, textBlock: text, headers: headersIn(text), link: link ?? undefined }, {
          createLink: (visibility, signal) => change<SecretShareLink>("item_share_create", signal, { title, text, visibility }),
          setVisibility: (_link, visibility, signal) => change<SecretShareLink>("item_share_visibility", signal, { visibility }),
          revokeLink: (_link, signal) => change<void>("item_share_revoke", signal),
        }, { create: true, ...(fromClick && clip ? { made: clip.give, copied: clip.copied } : {}) });
        return true;
      } catch (e) {
        if (!sameAccount() || !openingIsCurrent()) return false;
        if (retry && signInAgain(e, "share this item", () => void load(false), true)) return false;
        showNotice("Couldn't read this item's shared link. Try again.");
        return false;
      }
    }

    signedIn("share this item", () => void load(true), true);
    return clip?.copied ?? Promise.resolve(false);
  },
};
