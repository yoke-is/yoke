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
  if (!id || !target?.id || !["message", "task", "epic", "audit"].includes(target.kind))
    throw new Error("mock: invalid share target");
  const key = JSON.stringify([id, target.kind, target.id]);
  const current = links.get(key);
  switch (command) {
    case "item_share_get":
      return current ?? null;
    case "item_share_create": {
      // The address first, then the item, as the Mac does.
      const address = (raw as { address?: boolean }).address === true;
      if (current) {
        const { sending, ...sent } = current;
        if (sending && !address) links.set(key, sent);
        return links.get(key)!;
      }
      const room = rooms.get(id) ?? randomHex();
      rooms.set(id, room);
      const linkKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
      const link = { url: `https://yoke.is/s/${room}/${randomHex()}#k=${linkKey}`, visibility: visibilityOf(args.visibility), hide, ...(address ? { sending: true } : {}) };
      links.set(key, link);
      return link;
    }
    case "item_share_visibility": {
      if (!current) throw new Error("mock: no shared link");
      const visibility = visibilityOf(args.visibility);
      // As the Mac does: a message's or an audit link sealed again for anyone is a new link.
      const again = ["message", "audit"].includes(target.kind) && visibility === "anyone" && (current.visibility !== visibility || current.hide !== hide);
      const url = again ? current.url.replace(/\/[0-9a-f]{32}#/, `/${randomHex()}#`) : current.url;
      const link: SecretShareLink = { ...current, url, visibility, hide, made_before: current.made_before && !again && visibility === "anyone" };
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

/** The mock's links made before Hide sensitive data, as the Mac lists them; with a project, a
 *  message link and a task link of it are seeded once, as an older Mac left them. */
let seeded = false;
export function madeBeforeMock(project: string | null) {
  if (project && !seeded) {
    seeded = true;
    const room = rooms.get(project) ?? randomHex();
    rooms.set(project, room);
    for (const [kind, id] of [["message", "01MADEBEFORE0000000000HIDE"], ["task", "yoke-mb1"]])
      links.set(JSON.stringify([project, kind, id]), { url: `https://yoke.is/s/${room}/${randomHex()}#k=older`, visibility: "anyone", hide: false, made_before: true });
  }
  return [...links].filter(([, l]) => l.made_before && l.visibility === "anyone").map(([key]) => {
    const [id, kind, target] = JSON.parse(key) as [string, string, string];
    return { project: id, target: { kind, id: target } };
  });
}
