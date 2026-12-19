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
    const shown = new N(b.title, { body: b.body, tag: `yoke-${b.thread}` });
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

/** Asks the browser to allow notifications; it shows its own prompt, and only from a click. */
export async function askForNotifications(env: NotifyEnv = browserNotify()): Promise<string> {
  return env.Notification ? await env.Notification.requestPermission() : "denied";
}

const COUNTED = /^\(\d+\) /;

/** The tab's title with `count` unread in front, as "(3) Yoke", or without a count for none. */
export function countedTitle(title: string, count: number | null | undefined): string {
  const plain = title.replace(COUNTED, "");
  return count ? `(${count}) ${plain}` : plain;
}

interface BadgeEnv {
  doc: { title: string };
  nav: { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
}

/** The Mac's dock badge in the browser: the count in the tab's title, and on the app's icon where
 *  the browser shows one (an installed web app). */
export function showCount(count: number | null | undefined, env: BadgeEnv = { doc: document, nav: navigator as BadgeEnv["nav"] }) {
  env.doc.title = countedTitle(env.doc.title, count);
  const done = count ? env.nav.setAppBadge?.(count) : env.nav.clearAppBadge?.();
  void done?.catch(() => {});
}
