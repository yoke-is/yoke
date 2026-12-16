import { createWebAuth, type WebAuthConfig, type WebAuthEnv } from './auth';
import { BrowserStore } from './store';
import { createGuestBridge, installBridge } from './tauri';
import { takeFragment, type GuestEnv } from './guest';
export async function createWebClient(config: WebAuthConfig, authEnv: WebAuthEnv, transport: Omit<GuestEnv, 'token' | 'stale'>, trusted: string[], confirm: (message: string) => Promise<boolean>, store?: BrowserStore) {
  const storage = store ?? await BrowserStore.open();
  const auth = createWebAuth(config, authEnv);
  const sub = () => authEnv.session.getItem('yoke.sub') ?? '';
  let stale = false;
  const bridge = createGuestBridge(storage, { ...transport, token: force => auth.getAccessToken(force), stale: () => { stale = true; void auth.answer('auth_sign_out'); } }, sub, config.relay, trusted);
  auth.storageHooks(async person => { if (!stale) await storage.signOut(person); stale = false; bridge.drop(); }, async person => !await storage.valid(person));
  auth.onSignedOut(() => bridge.drop());
  if (sub()) { await bridge.check(); await bridge.recoverPending(); }
  async function adopt(person: { user_id: string; name: string; email: string }) {
    let expected: string | undefined;
    for (;;) {
      const outcome = await storage.signIn({ sub: person.user_id, name: person.name || person.email || 'another person', signedIn: true }, expected);
      if (!outcome.confirm) {
        if (outcome.previous) authEnv.channel?.postMessage({ type: 'signed-out', sub: outcome.previous });
        await bridge.recoverPending();
        return person;
      }
      if (!await confirm(`This browser has ${outcome.old!.name}'s projects. Signing in as ${person.name} removes them from this browser. ${outcome.unsent} unsent messages will be lost. Single-use links can't be reopened.`)) {
        stale = true; await auth.answer('auth_sign_out');
        throw { kind: 'auth', message: `Choose Use a different account on the sign-in page to sign in as ${outcome.old!.name}, or use another browser profile.` };
      }
      expected = outcome.confirm;
    }
  }
  let joinLink: string | null = typeof location === 'undefined' ? null : takeFragment(location, history);
  const invoke = async <T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> => {
    if (cmd === 'take_join_link') { const link = joinLink; joinLink = null; return link as T; }
    if (cmd === 'auth_sign_out' || cmd === 'web_forget') {
      const snapshot = await storage.snapshot();
      if (!await confirm(`${snapshot.unsent} unsent messages will be lost. ${cmd === 'web_forget' ? "Forget this browser's projects and keys? Single-use links can't be reopened." : "Project keys stay in this browser. Use Forget this browser's projects on a shared computer."}`)) return undefined as T;
      if (cmd === 'web_forget' && snapshot.record) {
        await storage.signOut(snapshot.record.sub, true); bridge.drop();
        authEnv.channel?.postMessage({ type: 'signed-out', sub: snapshot.record.sub });
      }
      return await auth.answer('auth_sign_out') as T;
    }
    if (cmd.startsWith('auth_')) return await auth.answer(cmd, args) as T;
    return bridge.invoke<T>(cmd, args);
  };
  installBridge({ invoke, listen: bridge.listen });
  return { ...bridge, invoke, auth, store: storage, finishSignIn: async (url: URL) => { bridge.drop(); return adopt(await auth.finishSignIn(url)); } };
}
