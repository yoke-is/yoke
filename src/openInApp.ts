// "Open in Grok" and "Open in Codex": the desktop app with a message in its composer, or, when
// its link can't carry the text, the app alone and the text on the clipboard.

export type DesktopApp = "grok" | "codex";

/** The app's name as the user sees it in /Applications. */
export const APP_NAME: Record<DesktopApp, string> = { grok: "Grok Bot", codex: "Codex" };

export interface OpenDeps {
  call: <T>(cmd: string, args: Record<string, unknown>) => Promise<T>;
  copy: (text: string) => Promise<void>;
  toast: (text: string) => void;
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

/** Open `app`, with `text` ready to send when there is some. Says what happened in a toast. */
export async function openInApp(app: DesktopApp, text: string | null, deps: OpenDeps): Promise<void> {
  const name = APP_NAME[app];
  const body = text?.trim() || null;
  let prefilled: boolean;
  try {
    ({ prefilled } = await deps.call<{ prefilled: boolean }>("open_in_app", body ? { app, text: body } : { app }));
  } catch (e) {
    return deps.toast(errText(e));
  }
  if (prefilled || !body) return;
  try {
    await deps.copy(body);
    deps.toast(`Opened ${name}. The message is on your clipboard: paste it there.`);
  } catch {
    deps.toast(`Opened ${name}, but Yoke couldn't copy the message. Copy it from the chat.`);
  }
}
