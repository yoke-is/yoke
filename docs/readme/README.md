# Pictures in the main README

**App screenshots** (`chat`, `board`, `deploy`, `multiplayer`): the real UI in the browser mock, with an invented team and product. Retake them after a visible UI change (needs `cwebp`), then open each one:

```sh
python3 scripts/check-ui.py --timeout 240 -- node dev/readmeShots.mjs
```

**Drawings:** AI-generated graphite scenes of invented people, also on yoke.is. Image generators draw extra or missing arms, hands and fingers, so before one ships, look at it full size: trace every visible hand along its arm to a shoulder, count arms, hands and fingers, and check faces. Generate a flawed one again rather than cropping or painting over the flaw, and record the check here. Checked 2026-12-15, all clean:

| File | Hands | SHA-256 |
| --- | --- | --- |
| `pulling-together.webp` | 1 person and 1 robot; both hands of each on the bar | `ee309d0e96d4d424969fe15cdeb3c6cd78e24a1ca7e35b2c8705ab48b187313f` |
| `teams.webp` | 3 people. Left: one holds a stylus, the other is hidden. Middle: one on his chin, the other is hidden. Right: one on her cheek, one on the table | `807b40880ca118c4fc147c394aabbcd9f6382f8e794efa8b4191a2e1cb6d5e18` |
| `swarm.webp` | 1 person; one on her chin, one by the laptop | `7ffeec38cb18d5fcc305b2b98d07dfb9bafe83761ec9eb0b9a66cfc2b41fba46` |

`yoke-logo-dark.svg` is the app's logo with light strokes, for GitHub's dark theme.
