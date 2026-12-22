import { startsOnArrival, staySignedOut } from "./arrival";
import { browserEnv, type WebAuthConfig } from "./auth";
import { createWebClient, takeSignInInvite, takeSignInLink } from "./client";
import { parseSharedItem, sharedItemFragment, SHARED_ITEM_AFTER_SIGN_IN, takeStartupLinks } from "./sharedItemLink";
import { installBridge } from "./tauri";
import { showCount } from "./attention";
import "./shell.css";

const callbackPath = "/oauth/callback";
const callback = location.pathname === callbackPath ? new URL(location.href) : null;
const { invite: initialInvite, sharedItem: initialSharedItem } = takeStartupLinks(location, history);
const path = location.pathname;
if (callback) history.replaceState(null, "", "/");

function notice(message: string, role = "alert") {
  const p = document.createElement("p");
  p.className = "web-start-notice";
  p.setAttribute("role", role);
  p.textContent = message;
  document.getElementById("app")!.before(p);
}

function browserFile(args: Record<string, unknown>) {
  const name = String(args.name);
  const body = typeof args.png === "string"
    ? Uint8Array.from(atob(args.png), c => c.charCodeAt(0))
    : String(args.scene ?? "");
  const type = typeof args.png === "string" ? "image/png" : "application/json";
  const object = URL.createObjectURL(new Blob([body], { type }));
  const a = document.createElement("a");
  a.href = object;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(object), 1000);
  return name;
}

async function bootWeb() {
  // Taken before anything that can fail or be left waiting, so an abandoned sign-in leaves nothing
  // for whoever uses this tab next.
  const invite = takeSignInInvite(sessionStorage);
  const link = takeSignInLink(sessionStorage);
  const response = await fetch("/web-config.json", { redirect: "error" });
  if (!response.ok) throw new Error("Web configuration unavailable");
  const { issuer, clientId, relay, trustedRelays } = await response.json() as Omit<WebAuthConfig, "redirect"> & { trustedRelays: string[] };
  const env = browserEnv();
  const transport = {
    fetch: env.fetch,
    socket: (url: string) => new WebSocket(url),
    now: () => Date.now(),
    persist: async () => navigator.storage?.persist?.(),
    changed: () => {},
  };
  const client = await createWebClient({ issuer, clientId, relay, redirect: location.origin + callbackPath }, env, transport, trustedRelays, async message => window.confirm(message), undefined, callback ? null : initialInvite);
  let sharedItem = initialSharedItem;
  const takePendingSharedItem = () => {
    const pending = env.session.getItem(SHARED_ITEM_AFTER_SIGN_IN);
    env.session.removeItem(SHARED_ITEM_AFTER_SIGN_IN);
    return parseSharedItem(pending);
  };
  const arrival = { path, sharedItem: !!initialSharedItem, cookie: document.cookie, issuer, host: location.hostname, session: env.session, local: () => localStorage };
  let finishing = false, declined = false;
  client.auth.onSignedOut((_sub, here) => {
    staySignedOut({ ...arrival, cookie: document.cookie }, here);
    takePendingSharedItem();
    // Declining an account switch ends the sign-in below before anything is on screen. Loading the
    // page again would only lose the invite.
    if (finishing && here) declined = true;
    else location.replace("/");
  });

  // Only Back from the sign-in page is the same person returning to the link they had.
  const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  const returned = !callback && !initialInvite && !initialSharedItem && entry?.type === "back_forward" ? invite ?? link : null;
  if (returned) client.restoreInvite(returned);
  else if (startsOnArrival(arrival)) {
    notice("Signing you in…", "status");
    return client.auth.beginSignIn();
  }

  let resumeJoin: string | null = null;
  if (callback) {
    const item = takePendingSharedItem();
    finishing = true;
    try {
      await client.finishSignIn(callback);
      if (declined) return location.replace("/");
      resumeJoin = invite;
      sharedItem = invite || link ? null : item;
      client.restoreInvite(link);
    } catch (error) {
      const e = error as { declined?: boolean; message: string };
      notice(`Sign-in didn't finish. ${e.declined ? e.message : "Try signing in again."}`);
      client.restoreInvite(invite ?? link);
    } finally {
      finishing = false;
    }
  }

  installBridge({ listen: client.listen, async invoke<T>(cmd: string, args: Record<string, unknown> = {}) {
    switch (cmd) {
      case "web_shared_item": {
        const item = sharedItem;
        if (args.signedIn) sharedItem = null;
        return item as T;
      }
      case "auth_sign_in": {
        takePendingSharedItem();
        if (sharedItem) env.session.setItem(SHARED_ITEM_AFTER_SIGN_IN, sharedItemFragment(sharedItem));
        try { return await client.invoke<T>(cmd, args); }
        catch (error) { takePendingSharedItem(); throw error; }
      }
      case "auth_cancel_sign_in": {
        sharedItem = null;
        takePendingSharedItem();
        return client.invoke<T>(cmd, args);
      }
      case "app_mode": return client.invoke<T>(cmd, { ...args, ...((resumeJoin || sharedItem) && { stay: true }) });
      case "web_resume_join": {
        const resume = resumeJoin;
        resumeJoin = null;
        return resume as T;
      }
      case "open_url": {
        const url = new URL(String(args.url));
        if (url.protocol !== "https:" && url.protocol !== "http:") throw { kind: "invalid", message: "Use an HTTPS or HTTP link." };
        window.open(url.href, "_blank", "noopener,noreferrer");
        return undefined as T;
      }
      case "canvas_export": return browserFile(args) as T;
      case "auth_save_export": return browserFile({ name: `${args.name}.json`, scene: args.text }) as T;
      case "set_badge": {
        showCount(args.count);
        return undefined as T;
      }
      // The tab stays "Yoke": a browser keeps its tabs' titles in its history, past a sign-out.
      case "set_title": return undefined as T;
      case "web_forget": {
        const signedIn = !!env.session.getItem("yoke.sub");
        const forgotten = await client.invoke<boolean>(cmd, args);
        if (forgotten && !signedIn) {
          staySignedOut(arrival, false);
          location.replace("/");
        }
        return forgotten as T;
      }
      default: return client.invoke<T>(cmd, args);
    }
  } });
  await import("../main");
}

void bootWeb().catch(() => notice("Yoke couldn't start in this browser. Reload to try again."));
