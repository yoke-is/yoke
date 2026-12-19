import type { SecretLinkVisibility, SecretShareLink } from "../src/components/secretShare";

const links = new Map<string, SecretShareLink>();
const rooms = new Map<string, string>();
const randomHex = () => crypto.randomUUID().replaceAll("-", "");

function visibilityOf(value: unknown): SecretLinkVisibility {
  if (value === "anyone" || value === "members") return value;
  throw new Error("mock: invalid item visibility");
}

export function itemShareMock(command: string, raw: unknown): SecretShareLink | null | void {
  const args = raw as { id: string; target: { kind: string; id: string }; visibility?: unknown; hide?: unknown };
  const hide = args.hide !== false;
  const { id, target } = args;
  if (!id || !target?.id || !["message", "task", "epic"].includes(target.kind))
    throw new Error("mock: invalid share target");
  const key = JSON.stringify([id, target.kind, target.id]);
  const current = links.get(key);
  switch (command) {
    case "item_share_get":
      return current ?? null;
    case "item_share_create": {
      if (current) return current;
      const room = rooms.get(id) ?? randomHex();
      rooms.set(id, room);
      const linkKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
      const link = { url: `https://yoke.is/s/${room}/${randomHex()}#k=${linkKey}`, visibility: visibilityOf(args.visibility), hide };
      links.set(key, link);
      return link;
    }
    case "item_share_visibility": {
      if (!current) throw new Error("mock: no shared link");
      const visibility = visibilityOf(args.visibility);
      // As the Mac does: a message's link sealed again for anyone is a new link.
      const again = target.kind === "message" && visibility === "anyone" && (current.visibility !== visibility || current.hide !== hide);
      const url = again ? current.url.replace(/\/[0-9a-f]{32}#/, `/${randomHex()}#`) : current.url;
      const link = { ...current, url, visibility, hide };
      links.set(key, link);
      return link;
    }
    case "item_share_revoke":
      links.delete(key);
      return;
    default:
      throw new Error(`mock: unknown item share command ${command}`);
  }
}
