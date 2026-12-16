// "Open in Grok" and "Open in Codex": the desktop app with a message in its composer, or, when
// its link can't carry the text, the app alone and the text on the clipboard.

export type DesktopApp = "grok" | "codex";

/** The app's name as the user sees it in /Applications. */
export const APP_NAME: Record<DesktopApp, string> = { grok: "Grok Bot", codex: "Codex" };

export interface OpenDeps {
  call: <T>(cmd: string, args: Record<string, unknown>) => Promise<T>;
  copy: (text: Promise<string>) => Promise<void>;
  toast: (text: string) => void;
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

type Draft = string | Promise<string> | null;

async function launch(app: DesktopApp, text: Draft, deps: OpenDeps): Promise<string | null> {
  let body: string | null;
  try {
    body = (await text)?.trim() || null;
  } catch {
    deps.toast("Couldn't load this message's images, so it wasn't drafted. Try again.");
    return null;
  }
  try {
    const { prefilled } = await deps.call<{ prefilled: boolean }>("open_in_app", body ? { app, text: body } : { app });
    return prefilled ? null : body;
  } catch (e) {
    deps.toast(errText(e));
    return null;
  }
}

/** Open the app with a draft, falling back to the clipboard if the app can't prefill it. */
export async function openInApp(app: DesktopApp, text: Draft, deps: OpenDeps): Promise<void> {
  const opening = launch(app, text, deps);
  if (text === null) {
    await opening;
    return;
  }

  // Start the clipboard write in the click. Reject its data if launch didn't need a copy.
  const pendingText = opening.then((body) => {
    if (body === null) throw new Error("No clipboard fallback needed");
    return body;
  });
  // The clipboard API can also throw before it reads the pending text.
  void pendingText.catch(() => {});
  let copied = false;
  try {
    await deps.copy(pendingText);
    copied = true;
  } catch { /* Report only if launch needed the clipboard. */ }
  if (!(await opening)) return;
  const name = APP_NAME[app];
  deps.toast(copied
    ? `Opened ${name}. The message is on your clipboard: paste it there.`
    : `Opened ${name}, but Yoke couldn't copy the message. Copy it from the chat.`);
}
