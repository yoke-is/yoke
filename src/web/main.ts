import { opensInvite, startsOnArrival, staySignedOut } from "./arrival";
import { browserEnv, type WebAuthConfig } from "./auth";
import { createWebClient, dropSignInLinks, keepSignInLink, takeSignInInvite, takeSignInLink } from "./client";
import { keepSharedItem, takeKeptSharedItem, takeStartupLinks } from "./sharedItemLink";
import { installBridge } from "./tauri";
import { showCount } from "./attention";
import { pictureFiles } from "./pictureFiles";
import { startTheme } from "../theme";
import { bootLive } from "./live";
import { takeKeptLiveLink, takeLiveLink } from "./stream";
import { fitAboveKeyboard } from "./keyboard";
import "./shell.css";

startTheme();
fitAboveKeyboard();

// Before anything reads the fragment as an invite: this one holds a live stream's token.
const liveLink = takeLiveLink(location, history);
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
  return p;
}

function browserFile(args: Record<string, unknown>) {
  return typeof args.png === "string"
    ? saveFile(String(args.name), Uint8Array.from(atob(args.png), c => c.charCodeAt(0)), "image/png")
    : saveFile(String(args.name), String(args.scene ?? ""), String(args.type ?? "application/json"));
}

function saveFile(name: string, body: BlobPart, type: string) {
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
  const item = takeKeptSharedItem(sessionStorage);
  const keptLive = takeKeptLiveLink(sessionStorage);
  const response = await fetch("/web-config.json", { redirect: "error" });
  if (!response.ok) throw new Error("Web configuration unavailable");
  const { issuer, clientId, relay, trustedRelays } = await response.json() as Omit<WebAuthConfig, "redirect"> & { trustedRelays: string[] };
  const env = browserEnv();
  const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  // Back from the sign-in page, the address has the stream but no longer its token.
  const cameBack = liveLink && !liveLink.token && entry?.type === "back_forward" && keptLive?.room === liveLink.room && keptLive.stream === liveLink.stream;
  const live = callback ? keptLive : cameBack ? keptLive : liveLink;
  if (live) {
    history.replaceState(null, "", `/live/${live.room}/${live.stream}`);
    return bootLive(live, { issuer, clientId, relay, trustedRelays, redirect: location.origin + callbackPath }, env, callback);
  }
  const transport = {
    fetch: env.fetch,
    socket: (url: string) => new WebSocket(url),
    now: () => Date.now(),
    persist: async () => navigator.storage?.persist?.(),
    changed: () => {},
  };
  const client = await createWebClient({ issuer, clientId, relay, redirect: location.origin + callbackPath }, env, transport, trustedRelays, async message => window.confirm(message), undefined, callback ? null : initialInvite);
  let sharedItem = initialSharedItem;
  const arrival = { path, cookie: document.cookie, issuer, host: location.hostname, session: env.session, local: () => localStorage };
  let finishing = false, declined = false;
  client.auth.onSignedOut((_sub, here) => {
    staySignedOut({ ...arrival, cookie: document.cookie }, here);
    takeKeptSharedItem(env.session);
    // Declining an account switch ends the sign-in below before anything is on screen. Loading the
    // page again would only lose the invite.
    if (finishing && here) declined = true;
    else location.replace("/");
  });

  // Only Back from the sign-in page is the same person returning to the link they had.
  const back = !callback && !initialInvite && !initialSharedItem && entry?.type === "back_forward";
  const returned = back ? invite ?? link : null;
  // After Back, the sign-in page is one step ahead and still says what it joins. The link goes back
  // in the tab only as this page is left, so going Forward and on finishes that same sign-in.
  let ahead: { link: string; join: boolean } | null = returned ? { link: returned, join: !!invite } : null;
  addEventListener("pagehide", () => { if (ahead) keepSignInLink(env.session, ahead.link, ahead.join); });
  addEventListener("pageshow", e => { if (e.persisted && ahead) dropSignInLinks(env.session); });
  if (back && !returned) sharedItem = item;
  if (returned) client.restoreInvite(returned);
  else if (startsOnArrival({ ...arrival, sharedItem: !!sharedItem })) {
    notice("Signing you in…", "status");
    return client.auth.beginSignIn();
  }

  let resumeJoin: string | null = null;
  if (initialInvite && !callback) {
    const opening = notice("Opening your invite…", "status");
    const step = await opensInvite((cmd, args) => client.invoke(cmd, args), initialInvite);
    opening.remove();
    if (step === "sign-in") {
      const leaving = notice("You're invited to a project. Opening sign-in…", "status");
      // The page is left here. Back can bring it as it was, and then the link waits in the Join form.
      const back = new Promise<void>(shown => addEventListener("pageshow", e => { if (e.persisted) shown(); }));
      await Promise.race([client.invoke("auth_sign_in"), back]);
      // The join waits for a press again: no other sign-in from this page carries it.
      await client.invoke("auth_cancel_sign_in");
      ahead = { link: initialInvite, join: true };
      leaving.remove();
    } else {
      client.restoreInvite(null);
      resumeJoin = initialInvite;
    }
  }
  if (callback) {
    finishing = true;
    const signing = notice("Signing you in…", "status");
    try {
      await client.finishSignIn(callback);
      if (declined) return location.replace("/");
      resumeJoin = invite;
      sharedItem = invite || link ? null : item;
      client.restoreInvite(link);
    } catch (error) {
      const e = error as { declined?: boolean; stray?: boolean; kind?: string; message: string };
      const says = e.declined || e.kind === "unreachable" || e.kind === "failed";
      notice(`Sign-in didn't finish. ${says ? e.message : "Try signing in again."}`);
      client.restoreInvite(invite ?? link);
      // Held by this page alone, for the same person's next try. A callback this tab never asked
      // for isn't theirs.
      if (!invite && !link && !e.stray) sharedItem = item;
    } finally {
      signing.remove();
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
        ahead = null;
        takeKeptSharedItem(env.session);
        if (sharedItem) keepSharedItem(env.session, sharedItem);
        try { return await client.invoke<T>(cmd, args); }
        catch (error) { takeKeptSharedItem(env.session); throw error; }
      }
      case "auth_cancel_sign_in": {
        sharedItem = null;
        takeKeptSharedItem(env.session);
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
      case "picture_download": return pictureFiles(args.pictures as { name: string; data: string }[]).map(f => saveFile(f.name, f.bytes, f.type)) as T;
      case "calendar_open": return browserFile({ name: "event.ics", scene: args.text, type: "text/calendar" }) as T;
      case "auth_save_export": return browserFile({ name: `${args.name}.json`, scene: args.text }) as T;
      case "set_badge": {
        showCount(args.count);
        return undefined as T;
      }
      case "web_forget": {
        ahead = null;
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
