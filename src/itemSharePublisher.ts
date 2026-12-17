import { call, showNotice, state } from "./app";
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

export const itemSharePublisher = {
  canShare,
  open({ project, kind, id, title, text }: SelectedItem, opener: HTMLButtonElement): void {
    if (!canShare(project) || !opener.isConnected) return;
    const opening = ++latestOpen;
    const selectionIsCurrent = () => latestOpen === opening && canShare(project);
    const openingIsCurrent = () => selectionIsCurrent() && opener.isConnected;
    const item = { id: project, target: { kind, id } };

    async function load(retry: boolean) {
      const account = signedInPerson()?.user_id;
      if (!account || !openingIsCurrent()) return;
      const sameAccount = () => signedInPerson()?.user_id === account;
      try {
        const link = await call<SecretShareLink | null>("item_share_get", item);
        if (!sameAccount() || !openingIsCurrent()) return;

        const change = <T>(command: string, signal: AbortSignal, extra: Record<string, unknown> = {}) => {
          signal.throwIfAborted();
          if (!selectionIsCurrent() || !sameAccount()) throw new Error("The shared item is no longer selected.");
          // Once invoked, the Mac owns the operation and keeps its result even if the dialog closes.
          return call<T>(command, { ...item, ...extra });
        };
        const copies = kind === "message" ? { textBlock: text, headers: headersIn(text) } : {};
        openSecretShare({ title, ...copies, link: link ?? undefined }, {
          createLink: (visibility, signal) => change<SecretShareLink>("item_share_create", signal, { title, text, visibility }),
          setVisibility: (_link, visibility, signal) => change<SecretShareLink>("item_share_visibility", signal, { visibility }),
          revokeLink: (_link, signal) => change<void>("item_share_revoke", signal),
        });
      } catch (e) {
        if (!sameAccount() || !openingIsCurrent()) return;
        if (retry && signInAgain(e, "share this item", () => void load(false), true)) return;
        showNotice("Couldn't read this item's shared link. Try again.");
      }
    }

    signedIn("share this item", () => void load(true), true);
  },
};
