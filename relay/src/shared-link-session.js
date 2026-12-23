// What the shared item page and the shared video page both start with: base64url, and the reader's
// session, which the sign-in tab renews. `sharedItemPage.ts` puts it ahead of each page's script, without the
// `export`s here and the `import` there, which only the tests that load a script as a module use.

export function decodeBase64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

export function encodeBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The channel to the sign-in tab that brought the session. While that tab stays open it hands over
 *  a fresh session token when asked, since each one lasts only about a minute. */
let refresher = null;

/** Takes fresh tokens from `channel`'s sign-in tab from here on, until it says it closed. */
export function renewFrom(channel) {
  refresher?.close();
  refresher = channel;
  channel.addEventListener('message', event => {
    if (event.data?.gone === true && refresher === channel) {
      refresher = null;
      channel.close();
    }
  });
}

/** A session token's claims, read without checking them (the relay does), or null. */
export function claims(token) {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return null;
  }
}

/** Whether a session token's own expiry is more than `seconds` away. A token that isn't a readable JWT
 *  is taken as it is: the relay's answer says whether it still holds. */
export function lastsAnother(token, seconds) {
  const exp = claims(token)?.exp;
  return typeof exp !== 'number' || exp * 1000 > Date.now() + seconds * 1000;
}

/** A fresh session token from the sign-in tab, or null when it is closed or doesn't answer in time. */
export function freshSession(wait = 5000) {
  const channel = refresher;
  if (!channel) return Promise.resolve(null);
  const ask = encodeBase64Url(crypto.getRandomValues(new Uint8Array(12)));
  return new Promise(resolve => {
    const finish = token => {
      clearTimeout(timer);
      channel.removeEventListener('message', heard);
      resolve(token);
    };
    const heard = event => {
      if (event.data?.gone === true) finish(null);
      else if (event.data?.ask === ask) finish(typeof event.data.fresh === 'string' && event.data.fresh ? event.data.fresh : null);
    };
    // No answer: the tab went without saying so, and later posts don't wait on it again. A tab only
    // slow to answer is dropped too; its member then signs in again, as before it was kept open.
    const timer = setTimeout(() => {
      if (refresher === channel) {
        refresher = null;
        channel.close();
      }
      finish(null);
    }, wait);
    channel.addEventListener('message', heard);
    channel.postMessage({ ask });
  });
}
