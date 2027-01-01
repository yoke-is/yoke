import { createWebAuth, type WebAuthConfig, type WebAuthEnv } from './auth';
import { BrowserStore } from './store';
import { createGuestBridge, installBridge } from './tauri';
import { parseLink, takeFragment, type GuestEnv } from './guest';
import { forgetTold } from '../toldKey';
import { spelled } from '../spelledName';

const JOIN_AFTER_SIGN_IN = 'yoke.web.pendingInvite';
const LINK_AFTER_SIGN_IN = 'yoke.web.pendingLink';

const take = (session: WebAuthEnv['session'], key: string) => {
  const link = session.getItem(key);
  session.removeItem(key);
  return link;
};
/** The invite the person opened, or pressed Join on, before signing in. */
export const takeSignInInvite = (session: WebAuthEnv['session']) => take(session, JOIN_AFTER_SIGN_IN);
/** The invite that was in the box when they signed in without pressing Join. */
export const takeSignInLink = (session: WebAuthEnv['session']) => take(session, LINK_AFTER_SIGN_IN);
/** Puts back what a sign-in was carrying: `join` as it was for that sign-in. */
export const keepSignInLink = (session: WebAuthEnv['session'], link: string, join: boolean) => session.setItem(join ? JOIN_AFTER_SIGN_IN : LINK_AFTER_SIGN_IN, link);
export const dropSignInLinks = (session: WebAuthEnv['session']) => { takeSignInInvite(session); takeSignInLink(session); };

export async function createWebClient(config: WebAuthConfig, authEnv: WebAuthEnv, transport: Omit<GuestEnv, 'token' | 'stale'>, trusted: string[], confirm: (message: string) => Promise<boolean>, store?: BrowserStore, initialInvite?: string | null) {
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
      if (!await confirm(`This browser has ${spelled(outcome.old!.name)}'s projects. Signing in as ${spelled(person.name)} removes them from this browser. ${outcome.unsent} unsent messages will be lost. Single-use links can't be reopened.`)) {
        stale = true; await auth.answer('auth_sign_out');
        throw { kind: 'auth', declined: true, message: `Choose Use a different account on the sign-in page to log in as ${spelled(outcome.old!.name)}, or use another browser profile.` };
      }
      expected = outcome.confirm;
    }
  }
  let joinLink = initialInvite === undefined && typeof location !== 'undefined' ? takeFragment(location, history) : initialInvite ?? null;
  let selectedInvite: { link: string; join: boolean; invited: string } | null = null;
  const invoke = async <T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> => {
    if (cmd === 'take_join_link') { const link = joinLink; joinLink = null; return link as T; }
    // An invite link being opened comes before the project last open here.
    if (cmd === 'app_mode' && joinLink) return bridge.invoke<T>(cmd, { ...args, stay: true });
    if (cmd === 'web_prepare_invite') {
      selectedInvite = null;
      const link = String(args.link).trim();
      const { projectName = '' } = parseLink(link, config.relay, trusted, true);
      // A name cut in the middle of a character has half of one left, which no address can hold.
      selectedInvite = { link, join: args.join !== false, invited: projectName.replace(/\p{Cs}/gu, '') };
      return undefined as T;
    }
    if (cmd === 'guest_join') {
      const joined = await bridge.invoke<T>(cmd, args);
      selectedInvite = null;
      return joined;
    }
    if (cmd === 'auth_sign_in') {
      dropSignInLinks(authEnv.session);
      if (selectedInvite) keepSignInLink(authEnv.session, selectedInvite.link, selectedInvite.join);
      // The sign-in page says it goes on to join, so it hears only of an invite that does.
      try { return await auth.answer(cmd, selectedInvite?.join ? { ...args, invited: selectedInvite.invited } : args) as T; }
      catch (error) { dropSignInLinks(authEnv.session); throw error; }
    }
    if (cmd === 'auth_cancel_sign_in') {
      selectedInvite = null;
      dropSignInLinks(authEnv.session);
    }
    if (cmd === 'auth_sign_out' || cmd === 'web_forget') {
      const forget = cmd === 'web_forget';
      const signedIn = sub();
      let snapshot = await storage.snapshot();
      const owner = snapshot.record?.sub ?? '';
      if (owner && signedIn !== owner && (signedIn || !forget)) return undefined as T;
      const detail = forget
        ? "Forget this browser's projects and keys? Single-use links can't be reopened."
        : "Project keys stay in this browser. Use Forget this browser's projects on a shared computer.";
      for (;;) {
        const loss = `${snapshot.unsent} unsent ${snapshot.unsent === 1 ? 'message' : 'messages'} will be lost.`;
        if (!await confirm(`${loss} ${detail}`)) return undefined as T;
        const ended = await auth.signOut((person, clear) => {
          if ((person ?? '') !== signedIn) return Promise.resolve(false);
          return storage.signOut(owner, forget, snapshot.fingerprint, () => {
            // Consent still matches the stored rooms and outbox in this transaction.
            clear();
            if (forget) forgetTold();
            selectedInvite = null;
            joinLink = null;
            dropSignInLinks(authEnv.session);
          });
        });
        if (ended) {
          if (forget && !signedIn && owner) {
            bridge.drop();
            authEnv.channel?.postMessage({ type: 'signed-out', sub: owner });
          }
          return (forget ? true : undefined) as T;
        }
        snapshot = await storage.snapshot();
        if ((snapshot.record?.sub ?? '') !== owner || sub() !== signedIn) return undefined as T;
      }
    }
    if (cmd === 'auth_person') {
      const person = await auth.answer(cmd, args);
      // Already signed in, so no sign-in will carry the link; a much later one must not.
      if (person && selectedInvite && !selectedInvite.join) selectedInvite = null;
      return person as T;
    }
    if (cmd.startsWith('auth_')) return await auth.answer(cmd, args) as T;
    return bridge.invoke<T>(cmd, args);
  };
  installBridge({ invoke, listen: bridge.listen });
  return {
    ...bridge, invoke, auth, store: storage,
    restoreInvite: (link: string | null) => { joinLink = link; },
    finishSignIn: async (url: URL) => { bridge.drop(); return adopt(await auth.finishSignIn(url)); },
  };
}
