// What the Mac app's banner and dock badge are in the browser: a browser notification, once the
// person allowed them, and the unread count in the tab's title and on an installed app's icon.

/** What the window asks for with `notify`: the same banner the Mac shows. */
export interface WebBanner {
  thread: string;
  title: string;
  body: string;
  message?: string | null;
}

interface Shown {
  onclick: ((ev: Event) => unknown) | null;
  close(): void;
}

export interface NotifyEnv {
  Notification?: { readonly permission: string; requestPermission(): Promise<string>; new (title: string, options?: NotificationOptions): Shown };
  focus(): void;
}

const browserNotify = (): NotifyEnv => ({
  Notification: typeof Notification === "undefined" ? undefined : (Notification as unknown as NotifyEnv["Notification"]),
  focus: () => window.focus(),
});

/** Shows `b` as a browser notification when the person allowed them; a click brings the tab
 *  forward and opens the thread and message, as a click on the Mac's banner does. One per thread:
 *  a newer one replaces the last. Says whether it was shown. */
export function showBanner(b: WebBanner, open: (payload: { thread: string; message?: string | null }) => void, env: NotifyEnv = browserNotify()): boolean {
  const N = env.Notification;
  if (!N || N.permission !== "granted") return false;
  try {
    // A newer mention in the thread replaces the last notification and still alerts.
    const shown = new N(b.title, { body: b.body, tag: `yoke-${b.thread}`, renotify: true } as NotificationOptions);
    shown.onclick = () => {
      env.focus();
      shown.close();
      open({ thread: b.thread, message: b.message ?? null });
    };
    return true;
  } catch {
    // Some browsers (Chrome on Android) take notifications only from a service worker.
    return false;
  }
}

/** Whether to offer Turn on notifications: the browser has them and hasn't been asked yet. A
 *  person who blocked them changes that in the browser's own settings. */
export function mayAskForNotifications(env: NotifyEnv = browserNotify()): boolean {
  return env.Notification?.permission === "default";
}

/** Asks the browser to allow notifications; it shows its own prompt, and only from a click. A
 *  browser that refuses to ask counts as a no. */
export async function askForNotifications(env: NotifyEnv = browserNotify()): Promise<string> {
  if (!env.Notification) return "denied";
  try {
    return await env.Notification.requestPermission();
  } catch {
    return "denied";
  }
}

type BadgeNav = { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };

/** The tab's title without its count. */
let tabTitle = "Yoke";
let tabCount = 0;
const titleTab = (doc: { title: string }) => { doc.title = tabCount > 0 ? `(${tabCount}) ${tabTitle}` : tabTitle; };

/** The window's title in the browser, for `set_title`. The count stays before it. */
export function showTitle(title: unknown, doc: { title: string } = document) {
  tabTitle = String(title);
  titleTab(doc);
}

/** The Mac's dock badge in the browser, for the window's `set_badge`: the count in the tab's
 *  title, as "(3) Yoke", and on the app's icon where the browser shows one (an installed web app). */
export function showCount(count: unknown, doc: { title: string } = document, nav: BadgeNav = navigator as BadgeNav) {
  const n = Number(count);
  tabCount = n > 0 ? n : 0;
  titleTab(doc);
  const done = n > 0 ? nav.setAppBadge?.(n) : nav.clearAppBadge?.();
  void done?.catch(() => {});
}
