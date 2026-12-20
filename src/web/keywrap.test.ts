import { describe, expect, it } from 'vitest';
import ask from '../../test-fixtures/key-ask.json';
import wrapped from '../../test-fixtures/key-wrap.json';
import { askBody, isKeywrap, newSecret, unwrap } from './keywrap';
import { decode, encode, parseKey } from './seal';

const { secret, token, room, member, key, body } = wrapped;
const relabel = (f: (w: Record<string, string>) => void) => {
  const w = JSON.parse(new TextDecoder().decode(decode(body.slice('keywrap.k1.'.length))!));
  f(w);
  return `keywrap.k1.${encode(new TextEncoder().encode(JSON.stringify(w)))}`;
};
const flip = (s: string) => { const b = decode(s)!; b[0] ^= 1; return encode(b); };

describe('key handover, as the Mac app does it', () => {
  it('asks in exactly the shape the Mac app and the relay expect', () => {
    expect(askBody(ask.secret, ask.token, ask.room, ask.member)).toBe(ask.body);
    expect(ask.body).toMatch(/^keyask\.k1\.[\w-]{43}\.[\w-]{43}$/);
    expect(askBody(ask.secret, 'short', ask.room, ask.member)).toBeNull();
    expect(askBody('short', ask.token, ask.room, ask.member)).toBeNull();
  });

  it('opens the room key the Mac app wrapped', () => {
    expect(unwrap(secret, token, body, room, member)).toBe(key);
    expect(isKeywrap(body) && isKeywrap(ask.body) && !isKeywrap('e1.v2.abc')).toBe(true);
  });

  it("doesn't open a wrap for another member, room, secret or token, or one changed on the way", () => {
    expect(unwrap(secret, token, body, room, 'someone')).toBeNull();
    expect(unwrap(secret, token, body, 'f'.repeat(32), member)).toBeNull();
    expect(unwrap(newSecret(), token, body, room, member)).toBeNull();
    expect(unwrap(secret, encode(new Uint8Array(32)), body, room, member)).toBeNull();
    for (const bad of [
      relabel(w => { w.to = 'someone'; }),
      relabel(w => { w.ct = flip(w.ct); }),
      relabel(w => { w.epk = flip(w.epk); }),
      relabel(w => { w.epk = encode(new Uint8Array(32)); }),
      relabel(w => { delete w.ct; }),
    ]) expect(unwrap(secret, token, bad, room, member)).toBeNull();
  });

  it('refuses anything that is not a wrap', () => {
    for (const bad of ['', 'e1.v2.abc', 'keywrap.k1.!!', 'keyask.k1.abc', `keywrap.k1.${'A'.repeat(512)}`, `keywrap.k1.${encode(new TextEncoder().encode('[]'))}`]) {
      expect(unwrap(secret, token, bad, room, member)).toBeNull();
    }
  });

  it('makes a fresh 32-byte secret each time', () => {
    const a = newSecret(), b = newSecret();
    expect(parseKey(a)).not.toBeNull(); expect(a).not.toBe(b);
    expect(askBody(a, token, room, member)).not.toBe(askBody(b, token, room, member));
  });
});
